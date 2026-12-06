import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { DeclInfo, FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, Block, UsingDecl, walkAst } from "../parser/ast";
import {
    membersOfClass,
    nodeAt,
    resolveName,
    resolverFor,
    typeOfExpression,
} from "./resolve";
import { toRange } from "./diagnostics";

/**
 * Checks that only need declarations and scopes, not types: duplicate names,
 * and writes to `const` declarations.
 */
export function declarationDiagnostics(
    project: ProjectIndex,
    file: FileDeclarations,
): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const ctx = resolverFor(project, file);

    const report = (node: { start: number; end: number }, message: string): void => {
        diagnostics.push({
            severity: DiagnosticSeverity.Error,
            range: toRange(file.index, node.start, node.end),
            message,
            source: "vox",
        });
    };

    const warn = (node: { start: number; end: number }, message: string): void => {
        diagnostics.push({
            severity: DiagnosticSeverity.Warning,
            range: toRange(file.index, node.start, node.end),
            message,
            source: "vox",
        });
    };

    const duplicate = (
        seen: Map<string, { start: number; end: number }>,
        key: string,
        node: { start: number; end: number },
        describe: string,
    ): void => {
        if (seen.has(key)) {
            report(node, `duplicate ${describe}`);
            return;
        }
        seen.set(key, node);
    };

    // --- files and namespaces ------------------------------------------------
    const topLevel = new Map<string, { start: number; end: number }>();
    const topLevelTypes = new Map<string, { start: number; end: number }>();

    // --- walk ---------------------------------------------------------------
    walkAst(file.program, (node) => {
        if (node.kind === "function" || node.kind === "constructor") {
            const params = new Map<string, { start: number; end: number }>();
            for (const param of node.params) {
                duplicate(
                    params,
                    param.name,
                    { start: param.nameToken.start, end: param.nameToken.end },
                    `parameter '${param.name}'`,
                );
            }
            return;
        }

        if (node.kind === "variable") {
            // Locals are checked per block; top-level ones here.
            if (node.parent?.kind === "program") {
                for (const declarator of node.declarators) {
                    duplicate(
                        topLevel,
                        declarator.name,
                        { start: declarator.nameToken.start, end: declarator.nameToken.end },
                        `declaration of '${declarator.name}'`,
                    );
                }
            }
            return;
        }

        if (node.kind === "class") {
            // `Append class X` / `CanAppend class X` extend an existing class.
            if (!node.isAppend && !node.isCanAppend) {
                duplicate(
                    topLevelTypes,
                    node.name,
                    { start: node.nameToken.start, end: node.nameToken.end },
                    `type '${node.name}'`,
                );
            } else if (!topLevelTypes.has(node.name)) {
                topLevelTypes.set(node.name, { start: node.nameToken.start, end: node.nameToken.end });
            }
            checkClassMembers(node, report);
            return;
        }

        if (node.kind === "enum") {
            duplicate(
                topLevelTypes,
                node.name,
                { start: node.nameToken.start, end: node.nameToken.end },
                `type '${node.name}'`,
            );
            const members = new Map<string, { start: number; end: number }>();
            for (const member of node.members) {
                duplicate(
                    members,
                    member.name,
                    { start: member.nameToken.start, end: member.nameToken.end },
                    `enum member '${member.name}'`,
                );
            }
            return;
        }

        if (node.kind === "block") {
            checkBlockLocals(node as Block, report);
        }
    });

    // Writes to `const` targets are handled in const-checks.ts.

    // --- duplicate declarations, writes to const -----------------------------
    walkAst(file.program, (node) => {
        if (node.kind === "break" || node.kind === "continue") {
            const context = jumpContext(node);
            if (!context.insideLoop) {
                report(
                    node,
                    context.insideSwitch && node.kind === "break"
                        ? "'break' is not allowed inside a Vox switch; each case is independent"
                        : `'${node.kind}' outside of a loop or switch`,
                );
            }
            return;
        }
        if (node.kind !== "block") return;
        checkUnreachable(node as Block, report);
    });

    // --- duplicate imports ---------------------------------------------------
    const imports = new Map<string, { start: number; end: number }>();
    for (const using of file.using) {
        const key = usingImportKey(using);
        if (!key) continue;
        if (imports.has(key)) {
            warn(
                { start: using.start, end: using.end },
                `duplicate import '${key}'`,
            );
            continue;
        }
        imports.set(key, { start: using.start, end: using.end });
    }

    return diagnostics;
}

type Report = (node: { start: number; end: number }, message: string) => void;

/** Duplicate fields and methods with an identical signature inside one class. */
function checkClassMembers(
    node: Extract<AstNode, { kind: "class" }>,
    report: Report,
): void {
    const fields = new Map<string, { start: number; end: number }>();
    const methods = new Map<string, { start: number; end: number }>();

    for (const member of node.members) {
        if (member.kind === "field") {
            for (const declarator of member.declarators) {
                if (fields.has(declarator.name)) {
                    report(
                        { start: declarator.nameToken.start, end: declarator.nameToken.end },
                        `duplicate field '${declarator.name}'`,
                    );
                    continue;
                }
                fields.set(declarator.name, {
                    start: declarator.nameToken.start,
                    end: declarator.nameToken.end,
                });
            }
            continue;
        }
        if (member.kind === "function" || member.kind === "constructor") {
            const key = signatureKey(member);
            if (methods.has(key)) {
                report(
                    { start: member.nameToken.start, end: member.nameToken.end },
                    `duplicate method '${member.name}' with the same parameters`,
                );
                continue;
            }
            methods.set(key, { start: member.nameToken.start, end: member.nameToken.end });
        }
    }
}

/**
 * Where a `break`/`continue` would land. Vox lowers `switch` to an if/else
 * chain, so a `break` with no loop around it is a compile error (the compiler
 * only notices in the generated C++), and a switch alone is not enough.
 */
function jumpContext(node: AstNode): { insideLoop: boolean; insideSwitch: boolean } {
    let insideSwitch = false;
    for (let current = node.parent; current; current = current.parent) {
        if (current.kind === "while" || current.kind === "for" || current.kind === "foreach") {
            return { insideLoop: true, insideSwitch };
        }
        if (current.kind === "switch") insideSwitch = true;
        if (current.kind === "function" || current.kind === "constructor" || current.kind === "lambda") break;
    }
    return { insideLoop: false, insideSwitch };
}

/** Statements after a `return`/`break`/`continue` in the same block never run. */
function checkUnreachable(block: Block, report: Report): void {
    for (let index = 0; index < block.statements.length - 1; index++) {
        const statement = block.statements[index];
        // `raise` is not terminating here: Vox code routinely writes a `return`
        // after it to satisfy the compiler's return check.
        if (
            statement.kind !== "return" &&
            statement.kind !== "break" &&
            statement.kind !== "continue"
        ) {
            continue;
        }
        const next = block.statements[index + 1];
        report(next, "unreachable statement");
    }
}

/** Canonical key of an import, ignoring how the glob was spelled. */
function usingImportKey(using: UsingDecl): string {
    const segments = using.path.filter((segment) => segment !== "*");
    const base = segments.join(".");
    if (!base) return "";
    return using.alias ? `${base} as ${using.alias}` : base;
}

/** Locals declared twice in the same block. */
function checkBlockLocals(block: Block, report: Report): void {    const locals = new Map<string, { start: number; end: number }>();
    for (const statement of block.statements) {
        if (statement.kind !== "variable") continue;
        for (const declarator of statement.declarators) {
            if (locals.has(declarator.name)) {
                report(
                    { start: declarator.nameToken.start, end: declarator.nameToken.end },
                    `duplicate local '${declarator.name}'`,
                );
                continue;
            }
            locals.set(declarator.name, {
                start: declarator.nameToken.start,
                end: declarator.nameToken.end,
            });
        }
    }
}

/** `foo(int, string)` — the identity used to tell overloads apart. */
function signatureKey(node: Extract<AstNode, { kind: "function" | "constructor" }>): string {
    const params = node.params.map((param) => param.type.name).join(",");
    return `${node.name}(${params})`;
}
