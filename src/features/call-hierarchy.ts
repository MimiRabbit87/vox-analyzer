import {
    CallHierarchyIncomingCall,
    CallHierarchyItem,
    CallHierarchyOutgoingCall,
    Range,
    SymbolKind,
} from "vscode-languageserver";
import { DeclInfo, FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { AstNode, Expression, walkAst } from "../parser/ast";
import { callCandidates, resolverFor, resolveAt, uriForPath } from "../analysis/resolve";
import { toRange } from "../analysis/diagnostics";

/** What a `CallHierarchyItem` carries so it can be resolved again later. */
export interface CallHierarchyData {
    filePath: string;
    nameStart: number;
}

const CALLABLE_KINDS = new Set(["function", "method", "constructor"]);

/**
 * Call hierarchy: which functions call the one under the cursor, and which
 * functions it calls in turn.
 */
export function prepareCallHierarchy(
    project: ProjectIndex,
    file: FileDeclarations,
    offset: number,
): CallHierarchyItem[] {
    const ctx = resolverFor(project, file);
    const { symbol } = resolveAt(ctx, offset);
    const decl = symbol?.decl;
    if (!decl || !CALLABLE_KINDS.has(decl.kind)) return [];
    return [itemFor(project, decl)];
}

/** Every place that calls `item`, grouped by the calling function. */
export function incomingCalls(
    project: ProjectIndex,
    file: FileDeclarations,
    item: CallHierarchyItem,
): CallHierarchyIncomingCall[] {
    const target = declFromItem(project, item);
    if (!target) return [];
    const key = declKey(target);

    const groups = new Map<string, { decl: DeclInfo; ranges: Range[] }>();
    for (const source of candidateFiles(project, file)) {
        const ctx = resolverFor(project, source);
        walkAst(source.program, (node) => {
            const call = callTargetOf(source, node);
            if (!call) return;
            const resolved = callCandidates(ctx, call.callee, call.offset);
            if (!resolved.some((candidate) => declKey(candidate) === key)) return;
            const owner = enclosingCallable(source, node);
            if (!owner) return;
            const group = groups.get(declKey(owner)) ?? { decl: owner, ranges: [] };
            group.ranges.push(toRange(source.index, node.start, node.end));
            groups.set(declKey(owner), group);
        });
    }

    return [...groups.values()]
        .map((group) => ({
            from: itemFor(project, group.decl),
            fromRanges: mergeRanges(group.ranges),
        }))
        .sort((a, b) => a.from.name.localeCompare(b.from.name));
}

/** Every function `item` calls, grouped by the callee. */
export function outgoingCalls(
    project: ProjectIndex,
    file: FileDeclarations,
    item: CallHierarchyItem,
): CallHierarchyOutgoingCall[] {
    const target = declFromItem(project, item);
    if (!target) return [];
    const source =
        target.filePath.toLowerCase() === file.path.toLowerCase()
            ? file
            : project.getFile(target.filePath);
    if (!source) return [];

    const node = callableNodeAt(source, target.nameStart);
    if (!node) return [];

    const ctx = resolverFor(project, source);
    const groups = new Map<string, { decl: DeclInfo; ranges: Range[] }>();
    walkAst(node, (child) => {
        const call = callTargetOf(source, child);
        if (!call) return;
        const candidate = callCandidates(ctx, call.callee, call.offset).find((resolved) =>
            CALLABLE_KINDS.has(resolved.kind),
        );
        if (!candidate) return;
        const group = groups.get(declKey(candidate)) ?? { decl: candidate, ranges: [] };
        group.ranges.push(toRange(source.index, child.start, child.end));
        groups.set(declKey(candidate), group);
    });

    return [...groups.values()]
        .map((group) => ({
            to: itemFor(project, group.decl),
            fromRanges: mergeRanges(group.ranges),
        }))
        .sort((a, b) => a.to.name.localeCompare(b.to.name));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function declKey(decl: DeclInfo): string {
    return `${decl.filePath.toLowerCase()}#${decl.nameStart}`;
}

function itemFor(project: ProjectIndex, decl: DeclInfo): CallHierarchyItem {
    const data: CallHierarchyData = { filePath: decl.filePath, nameStart: decl.nameStart };
    const file = project.getFile(decl.filePath);
    const range: Range = file ? toRange(file.index, decl.start, decl.end) : emptyRange();
    const selectionRange: Range = file
        ? toRange(file.index, decl.nameStart, decl.nameEnd)
        : emptyRange();
    return {
        name: decl.name,
        kind: SymbolKind.Function,
        detail: decl.detail,
        uri: decl.uri || uriForPath(decl.filePath),
        range,
        selectionRange,
        data,
    };
}

function emptyRange(): Range {
    return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
}

function declFromItem(project: ProjectIndex, item: CallHierarchyItem): DeclInfo | undefined {
    const data = item.data as CallHierarchyData | undefined;
    if (!data?.filePath) return undefined;
    const file = project.getFile(data.filePath);
    return file?.byNameOffset.get(data.nameStart);
}

/** Files worth scanning for call sites: the workspace plus the current file. */
function candidateFiles(project: ProjectIndex, file: FileDeclarations): FileDeclarations[] {
    const files = new Map<string, FileDeclarations>();
    files.set(file.path.toLowerCase(), file);
    for (const other of project.workspaceFiles()) {
        files.set(other.path.toLowerCase(), other);
    }
    return [...files.values()];
}

/** The callee of a `call` node or of the constructor behind a `new` node. */
function callTargetOf(
    file: FileDeclarations,
    node: AstNode,
): { callee: Expression; offset: number } | undefined {
    if (node.kind === "call") {
        return { callee: node.callee, offset: node.callee.end };
    }
    if (node.kind === "new") {
        const classInfo = file.classes.get(node.type.name.replace(/\?+$/, ""));
        const constructor = classInfo?.members.get("_init_")?.[0];
        if (!constructor) return undefined;
        return {
            callee: {
                kind: "identifier",
                name: constructor.name,
                nameToken: node.type.segmentTokens[0],
                start: node.type.start,
                end: node.type.end,
            } as Expression,
            offset: node.type.start,
        };
    }
    return undefined;
}

/** The function or constructor that contains `node`. */
function enclosingCallable(file: FileDeclarations, node: AstNode): DeclInfo | undefined {
    let current: AstNode | undefined = node.parent;
    while (current) {
        if (current.kind === "function" || current.kind === "constructor") {
            const declaration = file.byNameOffset.get(current.nameToken.start);
            if (declaration) return declaration;
        }
        current = current.parent;
    }
    return undefined;
}

/** The AST node of the callable whose name token starts at `nameStart`. */
function callableNodeAt(file: FileDeclarations, nameStart: number): AstNode | undefined {
    let found: AstNode | undefined;
    walkAst(file.program, (node) => {
        if (found) return;
        if (node.kind !== "function" && node.kind !== "constructor") return;
        if (node.nameToken.start === nameStart) found = node;
    });
    return found;
}

/** Marks on one line are merged so the editor draws one marker per line. */
function mergeRanges(ranges: Range[]): Range[] {
    const sorted = [...ranges].sort(
        (a, b) => a.start.line - b.start.line || a.start.character - b.start.character,
    );
    const merged: Range[] = [];
    for (const range of sorted) {
        const last = merged[merged.length - 1];
        if (
            last &&
            last.end.line === range.start.line &&
            last.end.character >= range.start.character
        ) {
            if (
                range.end.line > last.end.line ||
                (range.end.line === last.end.line && range.end.character > last.end.character)
            ) {
                last.end = range.end;
            }
            continue;
        }
        merged.push({ start: range.start, end: range.end });
    }
    return merged;
}
