import { DocumentHighlight, DocumentHighlightKind, Location, TextEdit, WorkspaceEdit } from "vscode-languageserver";
import { DeclInfo, FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { nodeAt, resolveAt, resolverFor } from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";
import { KEYWORDS, TokenKind } from "../lexer/token";
import * as path from "node:path";

function symbolKey(decl: DeclInfo): string {
    return `${decl.uri}#${decl.nameStart}`;
}

/** True when the declaration is local to a function (not a file member). */
export function isLocalDeclaration(file: FileDeclarations, decl: DeclInfo): boolean {
    if (decl.filePath !== file.path) return false;
    return !file.byNameOffset.has(decl.nameStart);
}

/** Occurrence cap for `references`; highlighting a huge file stays responsive. */
const MAX_OCCURRENCES = 2000;
/** Occurrence cap for rename: above this the edit is refused, never truncated. */
const MAX_RENAME_OCCURRENCES = 100_000;

function occurrencesInFile(
    project: ProjectIndex,
    file: FileDeclarations,
    name: string,
    targetKey: string,
    limit: number = MAX_OCCURRENCES,
): { occurrences: { token: { start: number; end: number }; kind: DocumentHighlightKind }[]; truncated: boolean } {
    const occurrences: { token: { start: number; end: number }; kind: DocumentHighlightKind }[] = [];
    if (!file.text.includes(name)) return { occurrences, truncated: false };
    const ctx = resolverFor(project, file);

    for (const token of file.tokens) {
        if (token.kind !== TokenKind.Identifier || token.value !== name) continue;
        if (occurrences.length >= limit) return { occurrences, truncated: true };
        const { symbol } = resolveAt(ctx, token.start);
        const decl = symbol?.decl ?? symbol?.classInfo?.decl;
        if (!decl || symbolKey(decl) !== targetKey) continue;
        occurrences.push({
            token: { start: token.start, end: token.end },
            kind: isWriteOccurrence(file, token) ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
        });
    }
    return { occurrences, truncated: false };
}

function isWriteOccurrence(file: FileDeclarations, token: { start: number; end: number }): boolean {
    let node = nodeAt(file, token.start);
    while (node) {
        if (node.kind === "assignment" && node.target.end === token.end) return true;
        if (node.kind === "postfix" && node.operand.end === token.end) return true;
        if (node.kind === "declarator" && node.nameToken.end === token.end) return true;
        if (
            (node.kind === "param" || node.kind === "foreachVariable") &&
            node.nameToken.start === token.start
        ) {
            return false;
        }
        node = node.parent;
    }
    return false;
}

export function highlightsAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): DocumentHighlight[] {
    const ctx = resolverFor(project, file);
    const { token, symbol } = resolveAt(ctx, offset);
    if (!token || token.kind !== TokenKind.Identifier) return [];
    const decl = symbol?.decl ?? symbol?.classInfo?.decl;
    if (!decl) return [];
    const key = symbolKey(decl);
    return occurrencesInFile(project, file, decl.name, key).occurrences.map((occurrence) => ({
        range: toRange(file.index, occurrence.token.start, occurrence.token.end),
        kind: occurrence.kind,
    }));
}

export interface SymbolScope {
    decl: DeclInfo;
    files: FileDeclarations[];
    /** False when the declaration lives outside the workspace (e.g. the stdlib). */
    renameable: boolean;
}

/** Decides which files can contain references to the symbol under `offset`. */
export function symbolScopeAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): SymbolScope | undefined {
    const ctx = resolverFor(project, file);
    const { symbol } = resolveAt(ctx, offset);
    if (!symbol || symbol.kind === "module") return undefined;
    const decl = symbol.decl ?? symbol.classInfo?.decl;
    if (!decl) return undefined;

    const local = isLocalDeclaration(file, decl);
    if (local) {
        return { decl, files: [file], renameable: true };
    }

    const files = new Map<string, FileDeclarations>();
    files.set(file.path, file);
    for (const workspaceFile of project.workspaceFiles()) {
        files.set(workspaceFile.path, workspaceFile);
    }
    const insideWorkspace = isRenameable(project, file, decl);
    return { decl, files: [...files.values()], renameable: insideWorkspace };
}

/**
 * A symbol may only be renamed when every use site can be found. A declaration
 * outside the workspace (compiler `Lib`, `extraSearchDirs`) has uses the index
 * never scans, so renaming it would edit the references it knows and leave the
 * rest behind.
 */
function isRenameable(project: ProjectIndex, file: FileDeclarations, decl: DeclInfo): boolean {
    if (project.stdlibRoot && isInside(decl.filePath, project.stdlibRoot)) return false;
    const root = project.options.workspaceRoot;
    if (!root) return decl.filePath === file.path;
    return decl.filePath === file.path || isInside(root, decl.filePath);
}

export function referencesAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
    includeDeclaration: boolean,
): Location[] {
    const scope = symbolScopeAt(project, file, offset);
    if (!scope) return [];
    const key = symbolKey(scope.decl);
    const result: Location[] = [];
    for (const candidate of scope.files) {
        for (const occurrence of occurrencesInFile(project, candidate, scope.decl.name, key).occurrences) {
            if (
                !includeDeclaration &&
                candidate.path === scope.decl.filePath &&
                occurrence.token.start === scope.decl.nameStart
            ) {
                continue;
            }
            result.push({
                uri: candidate.uri,
                range: toRange(candidate.index, occurrence.token.start, occurrence.token.end),
            });
        }
    }
    return result;
}

export function prepareRenameAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): { range: ReturnType<typeof toRange>; placeholder: string } | null {
    const ctx = resolverFor(project, file);
    const { token, symbol } = resolveAt(ctx, offset);
    if (!token || token.kind !== TokenKind.Identifier) return null;
    if (!symbol || symbol.kind === "module") return null;
    const decl = symbol.decl ?? symbol.classInfo?.decl;
    if (!decl) return null;
    const scope = symbolScopeAt(project, file, offset);
    if (!scope?.renameable) return null;
    return {
        range: toRange(file.index, token.start, token.end),
        placeholder: decl.name,
    };
}

export function renameAt(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
    newName: string,
): WorkspaceEdit | null {
    if (!isValidIdentifier(newName)) return null;
    // `self` / `super` resolve to the enclosing class, so a rename started on
    // one of them must not quietly rename the type.
    const { token } = resolveAt(resolverFor(project, file), offset);
    if (!token || token.kind !== TokenKind.Identifier) return null;
    const scope = symbolScopeAt(project, file, offset);
    if (!scope || !scope.renameable) return null;

    const key = symbolKey(scope.decl);
    const changes: Record<string, TextEdit[]> = {};
    for (const candidate of scope.files) {
        const found = occurrencesInFile(project, candidate, scope.decl.name, key, MAX_RENAME_OCCURRENCES);
        // A partial rename silently rewrites only half of the file, so refuse
        // the request instead of capping it.
        if (found.truncated) return null;
        for (const occurrence of found.occurrences) {
            const edits = changes[candidate.uri] ?? [];
            edits.push({
                range: toRange(candidate.index, occurrence.token.start, occurrence.token.end),
                newText: newName,
            });
            changes[candidate.uri] = edits;
        }
    }
    return { changes };
}

export function isValidIdentifier(name: string): boolean {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
    if (KEYWORDS.has(name)) return false;
    if (name === "self" || name === "super" || name === "other") return false;
    return true;
}

function isInside(filePath: string, root: string): boolean {
    const relative = path.relative(root, filePath);
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}
