import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { DeclInfo, FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, walkAst } from "../parser/ast";
import { enclosingClass, membersOfClass, nodeAt, resolveName, resolverFor, typeOfExpression } from "./resolve";
import { toRange } from "./diagnostics";

/** Container methods that mutate the receiver. */
const MUTATING_METHODS = new Set(["add", "append", "push", "insert", "remove", "erase", "clear", "sort"]);

const CONST_METHOD_HINT = " — mark the method as 'const' if it does not modify self";

/**
 * `const` correctness, following the rules the compiler enforces in 2.1.0:
 *
 * - a `const` variable cannot be written, not even through `x.field = ...`
 *   or `x[0] = ...`;
 * - a `const` method cannot assign to `self`'s fields or call non-`const`
 *   methods on `self`;
 * - a `const` object may only call `const` methods;
 * - containers may not be mutated through a `const` value;
 * - constructors cannot be declared `const`.
 */
export function constDiagnostics(project: ProjectIndex, file: FileDeclarations): Diagnostic[] {
    const ctx = resolverFor(project, file);
    const diagnostics: Diagnostic[] = [];

    const report = (node: { start: number; end: number }, message: string): void => {
        diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: toRange(file.index, node.start, node.end),
            message,
            source: "vox",
        });
    };

    /** The declaration a name refers to, when it is a local, parameter or field. */
    const constNames = new Set<string>();
    walkAst(file.program, (node) => {
        if (node.kind === "variable" && node.isConst) {
            for (const declarator of node.declarators) constNames.add(declarator.name);
        } else if (node.kind === "field" && node.isConst) {
            for (const declarator of node.declarators) constNames.add(declarator.name);
        } else if (node.kind === "param" && node.isConst) {
            constNames.add(node.name);
        }
    });

    const constDeclaration = (node: AstNode): DeclInfo | undefined => {
        if (node.kind !== "identifier") return undefined;
        // Cheap prefilter: only names that some `const` declares need a lookup.
        if (!constNames.has(node.name)) return undefined;
        const resolved = resolveName(ctx, node.name, node.start, nodeAt(file, node.start));
        return resolved?.decl?.isConst ? resolved.decl : undefined;
    };

    walkAst(file.program, (node) => {
        if (node.kind === "constructor" && node.isConst) {
            report(node.nameToken, "constructor cannot be declared const");
            return;
        }

        if (node.kind === "assignment") {
            checkWrite(node.target);
            return;
        }

        if (node.kind === "call" && node.callee.kind === "memberAccess") {
            checkCall(node.callee.object, node.callee.member, node.callee.memberToken);
        }
    });

    /** `x = ...`, `x.field = ...`, `x[0] = ...` against `const` targets. */
    function checkWrite(target: AstNode): void {
        const decl = constDeclaration(target);
        if (decl) {
            report(target, `cannot assign to const variable '${decl.name}'`);
            return;
        }
        if (target.kind === "index") {
            const owner = constDeclaration(target.object);
            if (owner) report(target, `cannot assign to const variable '${owner.name}'`);
            return;
        }
        if (target.kind !== "memberAccess") return;

        // `self.field = ...` inside a `const` method.
        if (target.object.kind === "self") {
            const method = constMethod(target);
            const classInfo = method ? enclosingClass(file, target) : undefined;
            const field = classInfo
                ? membersOfClass(ctx, classInfo, target.member).find((member) => member.kind === "field")
                : undefined;
            if (field) {
                report(target, `cannot assign to '${target.member}' inside a const method`);
                return;
            }
        }

        // Writing through a const variable: `b.x = ...`.
        const owner = constDeclaration(target.object);
        if (owner) {
            report(target, `cannot assign to const variable '${owner.name}'`);
            return;
        }

        // A field declared `const`, whether reached through `self` or an object.
        if (!constNames.has(target.member)) return;
        const objectType = typeOfExpression(ctx, target.object, target.start);
        const classInfo = objectType.classInfo;
        if (!classInfo) return;
        const field = membersOfClass(ctx, classInfo, target.member).find((member) => member.kind === "field");
        if (!field?.isConst) return;
        report(target, `cannot assign to const field '${classInfo.name}.${target.member}'`);
    }

    function checkCall(object: AstNode, member: string, memberToken: { start: number; end: number }): void {
        // `self.method()` inside a `const` method.
        if (object.kind === "self") {
            const method = constMethod(object);
            if (!method) return;
            const classInfo = enclosingClass(file, object);
            if (!classInfo) return;
            const target = membersOfClass(ctx, classInfo, member).find((candidate) => candidate.kind === "method");
            if (!target || target.isStatic || target.isConst) return;
            report(
                memberToken,
                `cannot call non-const method '${member}' on a const ${classInfo.name}${CONST_METHOD_HINT}`,
            );
            return;
        }

        if (object.kind !== "identifier") return;
        const decl = constDeclaration(object);
        if (!decl) return;

        const typeName = decl.typeName ?? "";
        if (isContainer(typeName)) {
            if (MUTATING_METHODS.has(member)) {
                report(memberToken, `cannot call mutating method '${member}' on a const value`);
            }
            return;
        }

        const classInfo = typeOfExpression(ctx, object, object.start).classInfo;
        if (!classInfo) return;
        const target = membersOfClass(ctx, classInfo, member).find((candidate) => candidate.kind === "method");
        if (!target || target.isStatic || target.isConst) return;
        report(
            memberToken,
            `cannot call non-const method '${member}' on a const ${classInfo.name}${CONST_METHOD_HINT}`,
        );
    }

    return diagnostics;
}

/** The enclosing function when it is a method marked `const`. */
function constMethod(node: AstNode): { name: string } | undefined {
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "lambda") return undefined;
        if (current.kind === "constructor") return undefined;
        if (current.kind !== "function") continue;
        if (!current.isConst) return undefined;
        return current.parent?.kind === "class" ? current : undefined;
    }
    return undefined;
}

/** `List<T>`, `Dict<K, V>`, arrays and their `Final` variants. */
function isContainer(typeName: string): boolean {
    return (
        typeName.startsWith("List<") ||
        typeName.startsWith("FinalList<") ||
        typeName.startsWith("Dict<") ||
        typeName.startsWith("FinalDict<") ||
        typeName.endsWith("[]")
    );
}
