import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, walkAst } from "../parser/ast";
import { enclosingClass, findClass, membersOfClass, resolveName, resolverFor } from "./resolve";
import { toRange } from "./diagnostics";

/** Member kinds that belong to an instance rather than to the class itself. */
const INSTANCE_KINDS = new Set(["field", "method"]);

/**
 * Checks that follow the compiler's static/instance rules:
 *
 * - `self` exists only inside a class, and only in instance methods.
 * - Static methods see static members only; instance members are out of scope.
 * - An instance member cannot be reached through the class name.
 * - `super` needs a base class.
 * - `main` is a reserved entry point.
 *
 * Every rule here was confirmed against `vox.exe`: the compiler either rejects
 * the program in its front end or the generated C++ fails to compile, so
 * accepting these constructs in the editor would only hide real errors.
 */
export function memberDiagnostics(project: ProjectIndex, file: FileDeclarations): Diagnostic[] {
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

    walkAst(file.program, (node) => {
        if (node.kind === "self") {
            const classInfo = enclosingClass(file, node);
            if (!classInfo) {
                report(node, "'self' can only be used inside a class method");
                return;
            }
            const fn = staticOwner(node);
            if (fn) report(node, `'self' is not available in static method '${fn.name}'`);
            return;
        }

        if (node.kind === "super") {
            const classInfo = enclosingClass(file, node);
            if (!classInfo || classInfo.bases.length === 0) {
                report(node, "'super' can only be used inside a class with a base class");
            }
            return;
        }

        // `other` is the second instance an `Append class` block receives.
        if (node.kind === "other") {
            if (!insideAppendClass(node)) {
                report(node, "'other' can only be used inside an 'Append class' block");
            }
            return;
        }

        // A base member reached through `super` still needs an instance.
        if (node.kind === "memberAccess" && node.object.kind === "super") {
            const fn = staticOwner(node);
            if (!fn) return;
            const classInfo = enclosingClass(file, node);
            const base = classInfo?.bases[0];
            const baseClass = base ? findClass(ctx, base) : undefined;
            if (!baseClass) return;
            const members = membersOfClass(ctx, baseClass, node.member);
            if (members.length === 0 || members.some((member) => member.isStatic)) return;
            if (!members.every((member) => INSTANCE_KINDS.has(member.kind))) return;
            report(
                node.memberToken,
                `instance member '${node.member}' cannot be used in static method '${fn.name}'`,
            );
            return;
        }

        // `ClassName.member` where `member` belongs to instances.
        if (node.kind === "memberAccess" && node.object.kind === "identifier") {
            const object = node.object;
            const resolved = resolveName(ctx, object.name, object.start, object);
            const kind = resolved?.decl?.kind;
            if (kind !== "class" && kind !== "struct" && kind !== "interface") return;
            const classInfo = findClass(ctx, resolved!.decl!.name) ?? resolved!.classInfo;
            if (!classInfo) return;
            const members = membersOfClass(ctx, classInfo, node.member);
            if (members.length === 0 || members.some((member) => member.isStatic)) return;
            if (!members.every((member) => INSTANCE_KINDS.has(member.kind))) return;
            report(
                node.memberToken,
                `instance member '${node.member}' cannot be accessed through the class name '${classInfo.name}'`,
            );
            return;
        }

        // An instance member mentioned unqualified inside a static method.
        if (node.kind === "identifier") {
            if (node.parent?.kind === "memberAccess" && node.parent.memberToken.start === node.nameToken.start) {
                return;
            }
            const fn = staticOwner(node);
            if (!fn) return;
            const classInfo = enclosingClass(file, node);
            if (!classInfo) return;
            if (!membersOfClass(ctx, classInfo, node.name).some((member) => INSTANCE_KINDS.has(member.kind))) {
                return;
            }
            // The compiler only sees static members here, so a same-named
            // top-level function would be the one it resolves to.
            if (alsoVisibleAtTopLevel(ctx, node.name)) return;
            const resolved = resolveName(ctx, node.name, node.start, node.parent);
            const decl = resolved?.decl;
            if (!decl || !INSTANCE_KINDS.has(decl.kind) || decl.isStatic) return;
            report(node, `instance member '${node.name}' cannot be used in static method '${fn.name}'`);
            return;
        }

        if (node.kind === "function" && node.parent?.kind === "program" && node.name === "main") {
            report(
                node.nameToken,
                "'main' is a reserved entry point in Vox; top-level statements are executed automatically",
            );
        }
    });

    return diagnostics;
}

/** True when the innermost enclosing class is an `Append class` block. */
function insideAppendClass(node: AstNode): boolean {
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "class") return current.isAppend;
    }
    return false;
}

/** The enclosing function when it is a static method of a class. */
function staticOwner(node: AstNode): { name: string; isStatic: boolean } | undefined {
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "lambda") return undefined;
        if (current.kind !== "function" && current.kind !== "constructor") continue;
        if (current.kind === "constructor") return undefined;
        if (!current.isStatic) return undefined;
        if (current.parent?.kind !== "class") return undefined;
        return { name: current.name, isStatic: true };
    }
    return undefined;
}

/** Names the compiler would find at top level when a class member is out of scope. */
function alsoVisibleAtTopLevel(ctx: ReturnType<typeof resolverFor>, name: string): boolean {
    if (ctx.file.topLevel.has(name)) return true;
    if (ctx.file.classes.has(name) || ctx.file.enums.has(name)) return true;
    for (const module of ctx.imports.flatModules) {
        const imported = module.file;
        if (!imported) continue;
        if (imported.topLevel.has(name) || imported.classes.has(name) || imported.enums.has(name)) return true;
    }
    return false;
}
