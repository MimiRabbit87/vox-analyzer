import { FoldingRange, FoldingRangeKind, SelectionRange } from "vscode-languageserver";
import { LineIndex } from "../lexer/line-index";
import { CommentToken } from "../lexer/token";
import { AstNode, Program, walkAst } from "../parser/ast";
import { nodeAtOffset } from "../parser/ast";

function nodeRange(index: LineIndex, node: AstNode) {
    const start = index.positionAt(node.start);
    const end = index.positionAt(node.end);
    return {
        start: { line: start.line, character: start.character },
        end: { line: end.line, character: end.character },
    };
}

/** Foldable regions: braces blocks, type bodies, switch cases and long comments. */
export function foldingRanges(
    program: Program,
    comments: readonly CommentToken[],
    index: LineIndex,
): FoldingRange[] {
    const ranges: FoldingRange[] = [];
    const seen = new Set<string>();

    const add = (start: number, end: number, kind?: FoldingRangeKind) => {
        const from = index.positionAt(start);
        const to = index.positionAt(end);
        if (to.line <= from.line) return;
        const key = `${from.line}:${to.line}`;
        if (seen.has(key)) return;
        seen.add(key);
        ranges.push({
            startLine: from.line,
            endLine: to.line,
            kind,
        });
    };

    walkAst(program, (node) => {
        switch (node.kind) {
            case "block":
            case "class":
            case "enum":
            case "namespace":
            case "extern":
            case "switch":
                add(node.start, node.end);
                break;
            default:
                break;
        }
    });

    for (const comment of comments) {
        if (comment.unterminated) continue;
        const from = index.positionAt(comment.start);
        const to = index.positionAt(comment.end);
        if (to.line > from.line) {
            add(comment.start, comment.end, FoldingRangeKind.Comment);
        }
    }

    return ranges.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
}

/** Nested selection ranges for "expand selection". */
export function selectionRangeAt(
    program: Program,
    index: LineIndex,
    offset: number,
): SelectionRange | undefined {
    let node = nodeAtOffset(program, offset) ?? program;
    const chain: AstNode[] = [];
    while (node) {
        chain.push(node);
        node = node.parent as AstNode;
    }
    if (chain.length === 0) return undefined;

    let result: SelectionRange | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
        const range = nodeRange(index, chain[i]);
        result = { range, parent: result };
    }
    return result;
}
