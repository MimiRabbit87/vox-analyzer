import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, walkAst } from "../parser/ast";
import { toRange } from "./diagnostics";

/**
 * Unused local variables. Names starting with `_` count as intentionally
 * unused, and the compiler install is never annotated.
 *
 * The check is name based on purpose: resolving every identifier would cost
 * seconds on a large file, and a name that appears in the same function is a
 * good enough sign that the variable is used. The trade-off is a missed
 * diagnostic when a shadowing declaration uses the name, never a false one.
 */
export function unusedDiagnostics(
    project: ProjectIndex,
    file: FileDeclarations,
): Diagnostic[] {
    if (isVendorFile(project, file.path)) return [];

    // Identifier occurrences per name, so each declaration is O(1) to check.
    const occurrences = new Map<string, number[]>();
    walkAst(file.program, (node) => {
        if (node.kind !== "identifier") return;
        const list = occurrences.get(node.name);
        if (list) list.push(node.start);
        else occurrences.set(node.name, [node.start]);
    });

    const diagnostics: Diagnostic[] = [];
    walkAst(file.program, (node) => {
        if (node.kind !== "variable") return;
        // Class fields and top-level variables are not locals.
        if (node.parent?.kind === "class" || node.parent?.kind === "program") return;
        const owner = enclosingCallable(node);
        if (!owner) return;
        for (const declarator of node.declarators) {
            if (declarator.name.startsWith("_")) continue;
            const start = declarator.nameToken.start;
            const used = (occurrences.get(declarator.name) ?? []).some(
                (offset) => offset !== start && offset > owner.start && offset < owner.end,
            );
            if (used) continue;
            diagnostics.push({
                severity: DiagnosticSeverity.Warning,
                range: toRange(file.index, start, declarator.nameToken.end),
                message: `local '${declarator.name}' is never used`,
                source: "vox",
            });
        }
    });

    diagnostics.push(...privateFields(file));

    return diagnostics;
}

/** Private fields that nothing in the file reads or writes are dead weight. */
function privateFields(file: FileDeclarations): Diagnostic[] {
    const uses = new Map<string, number[]>();
    walkAst(file.program, (node) => {
        if (node.kind !== "memberAccess") return;
        const list = uses.get(node.member);
        if (list) list.push(node.memberToken.start);
        else uses.set(node.member, [node.memberToken.start]);
    });

    const diagnostics: Diagnostic[] = [];
    walkAst(file.program, (node) => {
        if (node.kind !== "field") return;
        if (node.access !== "private") return;
        // A `CanAppend` class may be extended from another module (with
        // `friend`), where the field would be used invisibly.
        if (node.parent?.kind === "class" && node.parent.isCanAppend) return;
        for (const declarator of node.declarators) {
            if (declarator.name.startsWith("_")) continue;
            if ((uses.get(declarator.name) ?? []).some((offset) => offset !== declarator.nameToken.start)) continue;
            diagnostics.push({
                severity: DiagnosticSeverity.Warning,
                range: toRange(file.index, declarator.nameToken.start, declarator.nameToken.end),
                message: `private field '${declarator.name}' is never used`,
                source: "vox",
            });
        }
    });
    return diagnostics;
}

function enclosingCallable(node: AstNode): AstNode | undefined {
    let current: AstNode | undefined = node.parent;
    while (current) {
        if (current.kind === "function" || current.kind === "constructor") return current;
        current = current.parent;
    }
    return undefined;
}

function isVendorFile(project: ProjectIndex, filePath: string): boolean {
    const inside = (root: string | undefined): boolean => {
        if (!root) return false;
        const lowerRoot = root.toLowerCase();
        const lowerPath = filePath.toLowerCase();
        return lowerPath.startsWith(lowerRoot) && lowerPath.length > lowerRoot.length;
    };
    return inside(project.stdlibRoot) || inside(project.compilerRoot);
}
