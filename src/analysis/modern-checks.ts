import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, ClassDecl, walkAst } from "../parser/ast";
import { toRange } from "./diagnostics";
import { ResolverContext, resolveAt, resolverFor } from "./resolve";

/** Protocol methods that the compiler requires to be public (2.2.0). */
const MAGIC_METHODS = new Set([
    "_init_",
    "_new_",
    "_del_",
    "_string_",
    "_bool_",
    "_int_",
    "_char_",
    "_float_",
    "_double_",
    "_hash_",
    "_list_",
    "_finalList_",
    "_dict_",
    "_finalDict_",
    "_index_",
    "_call_",
    "_neg_",
    "_not_",
    "_eq_",
    "_ne_",
    "_lt_",
    "_le_",
    "_gt_",
    "_ge_",
    "_add_",
    "_sub_",
    "_mul_",
    "_div_",
    "_mod_",
    "_startWith_",
    "_endWith_",
]);

interface AccessRestriction {
    name: string;
    read: boolean;
    write: boolean;
}

function isWriteOccurrence(node: AstNode): boolean {
    const parent = node.parent;
    if (!parent) return false;
    if (parent.kind === "assignment" && parent.target === node) return true;
    if (parent.kind === "postfix" && parent.operand === node) return true;
    return false;
}

/** The innermost enclosing function/method name, or undefined at top level. */
function enclosingFunctionName(node: AstNode): string | undefined {
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "function" || current.kind === "constructor") return current.name;
    }
    return undefined;
}

/** The `CanAppend` class declaration with the given name, if reachable. */
function findHostClass(ctx: ResolverContext, name: string): ClassDecl | undefined {
    const files = [ctx.file, ...ctx.imports.modules.map((module) => module.file)];
    for (const candidate of files) {
        if (!candidate) continue;
        let found: ClassDecl | undefined;
        walkAst(candidate.program, (node) => {
            if (found || node.kind !== "class") return;
            if (node.name === name && node.isCanAppend) found = node;
        });
        if (found) return found;
    }
    return undefined;
}

/** `friend` permission for `member`; wildcard entries override specific ones (2.4.0). */
function friendPermission(host: ClassDecl, member: string): { read: boolean; write: boolean } {
    const friends = host.friends ?? [];
    const wildcard = friends.find((entry) => entry.name === "*");
    const specific = friends.find((entry) => entry.name === member);
    const entry = wildcard ?? specific;
    return entry ? { read: entry.read, write: entry.write } : { read: true, write: true };
}

/**
 * Diagnostics for Vox 2.2.0–2.4.1 language rules:
 * magic-method visibility, `await` context, read/write accessors, friend permissions.
 */
export function modernDiagnostics(project: ProjectIndex, file: FileDeclarations): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const ctx = resolverFor(project, file);
    const report = (start: number, end: number, message: string): void => {
        diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: toRange(file.index, start, end),
            message,
            source: "vox",
        });
    };

    // Collect variables/fields restricted by read/write accessors.
    const restrictions = new Map<number, AccessRestriction>();
    walkAst(file.program, (node) => {
        if (node.kind !== "variable" && node.kind !== "field") return;
        for (const declarator of node.declarators) {
            const accessors = declarator.accessors;
            if (!accessors || accessors.length === 0) continue;
            restrictions.set(declarator.nameToken.start, {
                name: declarator.name,
                read: accessors.some((accessor) => accessor.accessor === "read"),
                write: accessors.some((accessor) => accessor.accessor === "write"),
            });
        }
    });
    const restrictedNames = new Set([...restrictions.values()].map((entry) => entry.name));

    walkAst(file.program, (node) => {
        // 2.2.0: protocol methods must be public.
        if (node.kind === "class") {
            for (const member of node.members) {
                if (
                    (member.kind === "function" || member.kind === "constructor") &&
                    MAGIC_METHODS.has(member.name) &&
                    member.access === "private"
                ) {
                    report(
                        member.nameToken.start,
                        member.nameToken.end,
                        `magic method '${member.name}' must be public`,
                    );
                }
            }
            return;
        }

        // 2.2.0: `await` is only valid inside an async function (a lambda resets it).
        if (node.kind === "unary" && node.operator === "await") {
            let allowed = false;
            for (let current = node.parent; current; current = current.parent) {
                if (current.kind === "lambda") break;
                if (current.kind === "function" || current.kind === "constructor") {
                    allowed = current.isAsync;
                    break;
                }
            }
            if (!allowed) {
                report(
                    node.start,
                    node.start + 5,
                    "'await' can only be used inside an 'async' function.\n" +
                        "  (hint: use '.get()' to block, or '.then()' to register a callback)",
                );
            }
            return;
        }

        // 2.4.0 friend permissions: `other.member` inside an Append class method.
        if (node.kind === "memberAccess" && node.object.kind === "other") {
            let appendClass: ClassDecl | undefined;
            for (let current = node.parent; current; current = current.parent) {
                if (current.kind === "class" && current.isAppend) {
                    appendClass = current;
                    break;
                }
            }
            if (!appendClass) return;
            const host = findHostClass(ctx, appendClass.name);
            if (!host) return;
            const permission = friendPermission(host, node.member);
            const write = isWriteOccurrence(node);
            const method = enclosingFunctionName(node) ?? "<unknown>";
            if (write && !permission.write) {
                report(
                    node.memberToken.start,
                    node.memberToken.end,
                    `friend '${node.member}' is read-only: cannot assign to '${node.member}' inside Append method '${method}'`,
                );
            } else if (!write && !permission.read) {
                report(
                    node.memberToken.start,
                    node.memberToken.end,
                    `friend '${node.member}' is write-only: cannot read '${node.member}' inside Append method '${method}'`,
                );
            }
            return;
        }

        // 2.4.0 read/write accessors on variables and fields.
        if (node.kind !== "identifier" && node.kind !== "memberAccess") return;
        let tokenStart: number;
        let tokenEnd: number;
        let name: string | undefined;
        if (node.kind === "identifier") {
            if (!restrictedNames.has(node.name)) return;
            tokenStart = node.start;
            tokenEnd = node.end;
            name = node.name;
        } else {
            if (!restrictedNames.has(node.member)) return;
            if (node.memberToken.start === node.start) {
                // `memberAccess` over a module/class name has no variable token.
            }
            tokenStart = node.memberToken.start;
            tokenEnd = node.memberToken.end;
            name = node.member;
        }
        if (name === undefined) return;
        const resolved = resolveAt(ctx, tokenStart);
        const decl = resolved.symbol?.decl ?? resolved.symbol?.classInfo?.decl;
        if (!decl) return;
        const restriction = restrictions.get(decl.nameStart);
        if (!restriction) return;
        const write = isWriteOccurrence(node);
        if (write && !restriction.write) {
            report(tokenStart, tokenEnd, `variable '${restriction.name}' is read-only: cannot assign to it`);
        } else if (!write && !restriction.read) {
            report(tokenStart, tokenEnd, `variable '${restriction.name}' is write-only: cannot read it`);
        }
    });

    return diagnostics;
}
