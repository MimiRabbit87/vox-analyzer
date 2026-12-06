import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { ClassInfo, DeclInfo, FileDeclarations, typeRefToString } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, walkAst } from "../parser/ast";
import {
    allMembers,
    enclosingClass,
    findClass,
    membersOfClass,
    resolverFor,
    typeOfExpression,
} from "./resolve";
import { toRange } from "./diagnostics";

/**
 * Checks that need the class hierarchy: `override` declarations and access
 * modifiers on member access.
 */
export function inheritanceDiagnostics(
    project: ProjectIndex,
    file: FileDeclarations,
): Diagnostic[] {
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
        // `override` must name a method that a base class actually declares.
        if (node.kind === "function" || node.kind === "constructor") {
            if (!node.isOverride) return;
            const owner = enclosingClass(file, node);
            if (!owner || owner.bases.length === 0) {
                report(
                    { start: node.nameToken.start, end: node.nameToken.end },
                    `'${node.name}' is marked override but no base class declares it`,
                );
                return;
            }
            const baseMethods = baseMembers(ctx, owner).filter(
                (member) => member.name === node.name && member.kind !== "field",
            );
            if (baseMethods.length === 0) {
                report(
                    { start: node.nameToken.start, end: node.nameToken.end },
                    `'${node.name}' is marked override but no base class declares it`,
                );
                return;
            }
            const signature = describeParams(node.params.map((param) => param.type.name));
            const matching = baseMethods.filter(
                (method) => describeParams((method.params ?? []).map((param) => param.typeName)) === signature,
            );
            if (matching.length === 0) {
                report(
                    { start: node.nameToken.start, end: node.nameToken.end },
                    `override of '${node.name}' does not match the base signature ${signature}`,
                );
                return;
            }
            // The return type has to agree with the base method as well.
            const returns = node.returnType ? typeRefToString(node.returnType) : "void";
            const baseReturn = matching[0].returnType;
            if (baseReturn && baseReturn !== returns && stripNullable(baseReturn) !== stripNullable(returns)) {
                report(
                    { start: node.nameToken.start, end: node.nameToken.end },
                    `override of '${node.name}' returns '${returns}' but the base returns '${baseReturn}'`,
                );
            }
            return;
        }

        // A concrete class has to implement every abstract contract it inherits.
        if (node.kind === "class") {
            const info = file.classes.get(node.name);
            if (!info || node.isAbstract || info.kind === "interface") return;
            for (const abstract of abstractContracts(ctx, info)) {
                if (hasImplementation(ctx, info, abstract)) continue;
                report(
                    { start: node.nameToken.start, end: node.nameToken.end },
                    `Class '${node.name}' must implement abstract method '${abstract.ownerClass}.${abstract.name}${describeParams((abstract.params ?? []).map((param) => param.typeName))}'`,
                );
            }
            return;
        }

        // `private` / `protected` members are only reachable from allowed code.
        if (node.kind !== "memberAccess") return;
        const objectType = typeOfExpression(ctx, node.object, node.start);
        const ownerClass = objectType.classInfo;
        if (!ownerClass) return;
        const member = membersOfClass(ctx, ownerClass, node.member)[0];
        if (!member?.access) return;
        if (member.access !== "private" && member.access !== "protected") return;

        const here = enclosingClass(file, node);
        const memberRange = { start: node.memberToken.start, end: node.memberToken.end };
        if (!here) {
            report(
                memberRange,
                `'${node.member}' is ${member.access} in '${ownerClass.name}' and is not accessible here`,
            );
            return;
        }
        if (here.name === ownerClass.name) return;
        if (member.access === "protected" && derivesFrom(ctx, here, ownerClass.name)) return;
        report(
            memberRange,
            `'${node.member}' is ${member.access} in '${ownerClass.name}' and is not accessible from '${here.name}'`,
        );
    });

    return diagnostics;
}

/** Abstract members declared in any base class, transitively. */
function abstractContracts(ctx: ReturnType<typeof resolverFor>, owner: ClassInfo): DeclInfo[] {
    const result: DeclInfo[] = [];
    const seen = new Set<string>();
    const visit = (classInfo: ClassInfo): void => {
        for (const base of classInfo.bases) {
            if (seen.has(base)) continue;
            seen.add(base);
            const baseClass = findClass(ctx, base);
            if (!baseClass) continue;
            for (const member of allMembers(ctx, baseClass)) {
                if (member.isAbstract && member.kind !== "constructor") result.push(member);
            }
            visit(baseClass);
        }
    };
    visit(owner);
    return result;
}

/** True when the class declares a concrete member with the contract's signature. */
function hasImplementation(
    ctx: ReturnType<typeof resolverFor>,
    owner: ClassInfo,
    contract: DeclInfo,
): boolean {
    const signature = describeParams((contract.params ?? []).map((param) => param.typeName));
    for (const member of owner.members.get(contract.name) ?? []) {
        if (member.isAbstract || member.kind === "constructor") continue;
        if (describeParams((member.params ?? []).map((param) => param.typeName)) === signature) return true;
    }
    return false;
}

/** Members declared in any base class, transitively. */
function baseMembers(ctx: ReturnType<typeof resolverFor>, owner: ClassInfo): DeclInfo[] {
    const result: DeclInfo[] = [];
    const seen = new Set<string>();
    const visit = (classInfo: ClassInfo): void => {
        for (const base of classInfo.bases) {
            if (seen.has(base)) continue;
            seen.add(base);
            const baseClass = findClass(ctx, base);
            if (!baseClass) continue;
            result.push(...allMembers(ctx, baseClass));
            visit(baseClass);
        }
    };
    visit(owner);
    return result;
}

/** True when `classInfo` (or one of its bases) derives from `baseName`. */
function derivesFrom(
    ctx: ReturnType<typeof resolverFor>,
    classInfo: ClassInfo,
    baseName: string,
): boolean {
    const seen = new Set<string>();
    const visit = (current: ClassInfo): boolean => {
        for (const base of current.bases) {
            if (base === baseName) return true;
            if (seen.has(base)) continue;
            seen.add(base);
            const parent = findClass(ctx, base);
            if (parent && visit(parent)) return true;
        }
        return false;
    };
    return visit(classInfo);
}

/** `(int,string)` — parameter types, used to compare overrides. */
function describeParams(types: readonly string[]): string {
    return `(${types.join(",")})`;
}

/** `Foo?` and `Foo` are close enough for an override return type. */
function stripNullable(typeName: string): string {
    return typeName.replace(/\?+$/, "");
}

/** Kept for callers that only need "is this node inside a class". */
export function owningClass(file: FileDeclarations, node: AstNode): ClassInfo | undefined {
    return enclosingClass(file, node);
}
