import { TextEdit } from "vscode-languageserver";
import { analyzeFile, FileDeclarations } from "../index/declarations";
import { CommentToken, Token, TokenKind } from "../lexer/token";
import { AstNode, Block, Statement, walkAst } from "../parser/ast";
import { lex } from "../lexer/lexer";
import { parse } from "../parser/parser";

/** Formatting settings; filled in by `formatDocument` for the current request. */
export interface FormatOptions {
    /** Hard line-width limit. Default 120. */
    maxWidth?: number;
    /** Statements at or below this width always stay on one line. Default 80. */
    forceOneLine?: number;
    /** Indentation unit. Default four spaces. */
    indent?: string;
}

let indentUnit = "    ";
let maxWidth = 120;
let forceOneLine = 80;

function applyOptions(options: FormatOptions | undefined): void {
    indentUnit = options?.indent ?? "    ";
    maxWidth = Math.max(40, options?.maxWidth ?? 120);
    forceOneLine = Math.min(options?.forceOneLine ?? 80, maxWidth);
}


interface LineInfo {
    raw: string;
    /** Tokens and comments that start on this line (single-line only). */
    pieces: (Token | CommentToken)[];
    /** Line belongs to a multi-line string/comment: keep it byte-for-byte. */
    protected: boolean;
}

/**
 * Reformat the whole document: spacing, indentation and blank lines.
 *
 * One pass can leave a block whose braces had to move with stale indentation,
 * so the pipeline is repeated on its own output until it is a fixed point.
 */
export function formatDocument(file: FileDeclarations, options?: FormatOptions): TextEdit[] {
    applyOptions(options);
    // Formatting is only safe for source that parses: an error-recovery AST
    // can describe tokens in ways the author never wrote.
    if (file.errors.length > 0) return [];
    const text = formatText(file);
    if (text === file.text) return [];
    return [
        {
            range: {
                start: { line: 0, character: 0 },
                end: file.index.positionAt(file.text.length),
            },
            newText: text,
        },
    ];
}

/** Formatted text of the whole document, without building an edit. */
export function formatText(file: FileDeclarations): string {
    if (file.errors.length > 0) return file.text;
    // Formatting works on "\n" internally; the file's own line ending is put
    // back afterwards so a CRLF checkout does not become a whole-file diff.
    const lineEnding = file.text.includes("\r\n") ? "\r\n" : "\n";
    let text = formatOnce(file);
    for (let pass = 0; pass < MAX_FORMAT_PASSES && text !== file.text; pass++) {
        const nextFile = analyzeFile(file.path, text);
        // Never emit output that the parser considers broken, even if a
        // formatting pass itself introduced the error.
        if (nextFile.errors.length > 0) return file.text;
        const next = formatOnce(nextFile);
        if (next === text) break;
        text = next;
    }
    if (analyzeFile(file.path, text).errors.length > 0) return file.text;
    return lineEnding === "\n" ? text : text.replace(/\n/g, lineEnding);
}

/** Nodes that make up a formatting unit when only part of the file is selected. */
const RANGE_UNITS = new Set<string>([
    "expressionStatement",
    "return",
    "raise",
    "break",
    "continue",
    "variable",
    "if",
    "for",
    "foreach",
    "while",
    "doWhile",
    "switch",
    "try",
    "with",
    "function",
    "constructor",
    "class",
    "enum",
    "namespace",
    "signal",
    "field",
]);

/**
 * Format the statements that intersect the selected lines. The selection is
 * formatted on its own at its original indentation, so formatting a few lines
 * of a file behaves exactly like formatting the whole file would for those
 * lines.
 */
export function formatRange(
    file: FileDeclarations,
    range: { start: { line: number; character: number }; end: { line: number; character: number } },
    options?: FormatOptions,
): TextEdit[] {
    applyOptions(options);
    if (file.errors.length > 0) return [];
    const index = file.index;
    const lineCount = index.lineCount;
    const first = Math.max(0, Math.min(range.start.line, lineCount - 1));
    let last = Math.max(first, Math.min(range.end.line, lineCount - 1));
    if (last > first && range.end.character === 0) last -= 1;

    const fromOffset = index.lineStarts[first];
    const toOffset = last + 1 < lineCount ? index.lineStarts[last + 1] - 1 : file.text.length;
    const units: { start: number; end: number }[] = [];
    walkAst(file.program, (node) => {
        if (!RANGE_UNITS.has(node.kind)) return;
        units.push({ start: node.start, end: node.end });
    });
    const innermost = (offset: number): { start: number; end: number } | undefined => {
        let best: { start: number; end: number } | undefined;
        for (const unit of units) {
            if (offset < unit.start || offset > unit.end) continue;
            if (!best || unit.end - unit.start < best.end - best.start) best = unit;
        }
        return best;
    };

    let start = fromOffset;
    let end = toOffset;
    for (let line = first; line <= last; line++) {
        const content = index.lineText(line);
        const offset = index.lineStarts[line] + (content.length - content.trimStart().length);
        const unit = innermost(offset);
        if (!unit) continue;
        start = Math.min(start, unit.start);
        end = Math.max(end, unit.end);
    }

    // Expand to whole lines so the snippet can be formatted on its own.
    start = index.lineStarts[index.positionAt(start).line];
    const endLine = index.positionAt(end).line;
    end = endLine + 1 < lineCount ? index.lineStarts[endLine + 1] : file.text.length;
    // `end` may land on the `\n` of a CRLF pair, leaving its `\r` in the slice.
    if (end > start && file.text[end - 1] === "\r") end += 1;

    const original = file.text.slice(start, end);
    if (original.trim().length === 0) return [];
    const lineEnding = original.includes("\r\n") ? "\r\n" : "\n";
    const originalText = lineEnding === "\n" ? original : original.replace(/\r\n/g, "\n");
    const baseIndent = /^[ \t]*/.exec(originalText)?.[0] ?? "";
    const dedented = originalText
        .split("\n")
        .map((line, position) => (position === 0 ? line.slice(baseIndent.length) : line.startsWith(baseIndent) ? line.slice(baseIndent.length) : line))
        .join("\n");

    const snippet = analyzeFile(file.path, dedented);
    // A selection that is not syntactically self-contained cannot be
    // formatted safely on its own.
    if (snippet.errors.length > 0) return [];
    const formatted = formatText(snippet);
    const reindentedText = formatted
        .split("\n")
        .map((line) => (line.length > 0 ? baseIndent + line : line))
        .join("\n");
    const reindented = lineEnding === "\n" ? reindentedText : reindentedText.replace(/\n/g, lineEnding);
    if (reindented === original) return [];
    return [
        {
            range: {
                start: index.positionAt(start),
                end: index.positionAt(end),
            },
            newText: reindented,
        },
    ];
}

const MAX_FORMAT_PASSES = 4;

function formatOnce(file: FileDeclarations): string {
    const index = file.index;
    const lineCount = index.lineCount;
    const lines: LineInfo[] = Array.from({ length: lineCount }, (_, line) => ({
        raw: index.lineText(line),
        pieces: [],
        protected: false,
    }));

    const protectLines = (start: number, end: number): void => {
        const from = index.positionAt(start).line;
        const to = index.positionAt(end).line;
        for (let line = from; line <= to; line++) lines[line].protected = true;
    };

    for (const token of file.tokens) {
        if (token.kind === TokenKind.EndOfFile) continue;
        if (token.text.includes("\n")) {
            protectLines(token.start, token.end);
            continue;
        }
        lines[index.positionAt(token.start).line].pieces.push(token);
    }
    for (const comment of file.comments) {
        if (comment.text.includes("\n")) {
            protectLines(comment.start, comment.end);
            continue;
        }
        lines[index.positionAt(comment.start).line].pieces.push(comment);
    }
    for (const line of lines) line.pieces.sort((a, b) => a.start - b.start);

    const { blankBefore, blankAfter, noBlank } = declarationBlankLines(file);
    const continuationIndent = continuationLines(file);
    const caseBodyLines = caseBodyIndentLines(file);
    const output: string[] = [];
    let depth = 0;
    let pendingBlank = false;

    const pushBlank = (): void => {
        if (output.length === 0) return;
        if (output[output.length - 1] === "") return;
        // A blank line directly after `{` is noise, not separation.
        if (output[output.length - 1].trimEnd().endsWith("{")) return;
        output.push("");
    };

    for (let line = 0; line < lineCount; line++) {
        const info = lines[line];
        const tokens = info.pieces;

        let opens = 0;
        let closes = 0;
        for (const token of tokens) {
            if (token.kind === TokenKind.LBrace) opens++;
            else if (token.kind === TokenKind.RBrace) closes++;
        }

        if (blankBefore.has(line)) pendingBlank = true;

        if (info.protected) {
            if (pendingBlank) {
                pushBlank();
                pendingBlank = false;
            }
            output.push(info.raw);
            depth = Math.max(0, depth + opens - closes);
            continue;
        }

        if (info.raw.trim().length === 0) {
            if (noBlank.has(line)) {
                depth = Math.max(0, depth + opens - closes);
                continue;
            }
            pendingBlank = output.length > 0;
            depth = Math.max(0, depth + opens - closes);
            continue;
        }

        if (pendingBlank) {
            pushBlank();
            pendingBlank = false;
        }

        // Nor is a blank line directly before `}`.
        const startsWithRBrace = tokens.length > 0 && tokens[0].kind === TokenKind.RBrace;
        if (startsWithRBrace) {
            while (output.length > 0 && output[output.length - 1] === "") output.pop();
        }

        const startsWithClose = tokens.length > 0 && tokens[0].kind === TokenKind.RBrace;
        const indentDepth = Math.max(0, depth - (startsWithClose ? 1 : 0));
        let indent = indentUnit.repeat(indentDepth);
        // `case 1:` bodies are not a braced block, so their lines are one level
        // deeper than the label.
        if (caseBodyLines.has(line) && !startsWithClose) indent += indentUnit;
        // The author's own continuation lines keep their indentation (argument
        // lists in particular are a layout choice, not a formatting mistake).
        const preserved = continuationIndent.get(line);
        if (preserved !== undefined && preserved.length > indent.length) indent = preserved;
        output.push(...wrapLine(renderLine(tokens, file.text), indent));

        depth = Math.max(0, depth + opens - closes);
        if (blankAfter.has(line)) pendingBlank = true;
    }

    while (output.length > 0 && output[output.length - 1] === "") output.pop();
    return wrapLongLines(
        reflowStatements(
            splitStatements(joinDeclarationHeaders(normalizeBlocks(output.join("\n") + "\n"))),
        ),
    );
}

// ---------------------------------------------------------------------------
// Spacing
// ---------------------------------------------------------------------------

const CONTROL_KEYWORDS = new Set<TokenKind>([
    TokenKind.KwIf,
    TokenKind.KwElse,
    TokenKind.KwFor,
    TokenKind.KwForeach,
    TokenKind.KwWhile,
    TokenKind.KwDo,
    TokenKind.KwSwitch,
    TokenKind.KwCase,
    TokenKind.KwDefault,
    TokenKind.KwTry,
    TokenKind.KwCatch,
    TokenKind.KwFinally,
    TokenKind.KwWith,
    TokenKind.KwReturn,
    TokenKind.KwRaise,
    TokenKind.KwNew,
    TokenKind.KwIs,
    TokenKind.KwIn,
]);

function isWord(token: Token | CommentToken | undefined): boolean {
    if (!token) return false;
    switch (token.kind) {
        case TokenKind.Identifier:
        case TokenKind.Number:
        case TokenKind.Float:
        case TokenKind.String:
        case TokenKind.Char:
        case TokenKind.InterpolatedString:
        case TokenKind.KwTrue:
        case TokenKind.KwFalse:
        case TokenKind.KwNull:
        case TokenKind.KwSelf:
        case TokenKind.KwSuper:
        case TokenKind.KwOther:
            return true;
        default:
            return token.kind !== TokenKind.Comment && isKeyword(token.kind);
    }
}

const KEYWORD_KINDS = new Set<TokenKind>([
    TokenKind.KwInt,
    TokenKind.KwInt8,
    TokenKind.KwInt16,
    TokenKind.KwInt32,
    TokenKind.KwInt64,
    TokenKind.KwUInt8,
    TokenKind.KwUInt16,
    TokenKind.KwUInt32,
    TokenKind.KwUInt64,
    TokenKind.KwByte,
    TokenKind.KwFloat,
    TokenKind.KwDouble,
    TokenKind.KwString,
    TokenKind.KwBool,
    TokenKind.KwChar,
    TokenKind.KwVoid,
    TokenKind.KwAny,
    TokenKind.KwConst,
    TokenKind.KwRef,
    TokenKind.KwRaise,
    TokenKind.KwModify,
    TokenKind.KwStruct,
    TokenKind.KwTemplate,
    TokenKind.KwTypename,
    TokenKind.KwClass,
    TokenKind.KwNew,
    TokenKind.KwSelf,
    TokenKind.KwSuper,
    TokenKind.KwStatic,
    TokenKind.KwOverride,
    TokenKind.KwAbstract,
    TokenKind.KwWeak,
    TokenKind.KwPublic,
    TokenKind.KwPrivate,
    TokenKind.KwProtected,
    TokenKind.KwInterface,
    TokenKind.KwEnum,
    TokenKind.KwFor,
    TokenKind.KwIf,
    TokenKind.KwElse,
    TokenKind.KwWhile,
    TokenKind.KwDo,
    TokenKind.KwForeach,
    TokenKind.KwIn,
    TokenKind.KwIs,
    TokenKind.KwTypeof,
    TokenKind.KwNamespace,
    TokenKind.KwExtern,
    TokenKind.KwList,
    TokenKind.KwDict,
    TokenKind.KwFinalList,
    TokenKind.KwFinalDict,
    TokenKind.KwTry,
    TokenKind.KwCatch,
    TokenKind.KwFinally,
    TokenKind.KwBreak,
    TokenKind.KwContinue,
    TokenKind.KwSwitch,
    TokenKind.KwCase,
    TokenKind.KwDefault,
    TokenKind.KwWith,
    TokenKind.KwSignal,
    TokenKind.KwCanAppend,
    TokenKind.KwAppend,
    TokenKind.KwOther,
    TokenKind.KwFriend,
    TokenKind.Using,
    TokenKind.KwReturn,
    TokenKind.KwFrom,
    TokenKind.KwDelete,
    TokenKind.KwAsync,
    TokenKind.KwAwait,
    TokenKind.KwTuple,
]);

function isKeyword(kind: TokenKind): boolean {
    return KEYWORD_KINDS.has(kind);
}

/**
 * True for the `*` of a rest parameter (`void log(*string texts)`): it follows
 * `(` or a comma and is followed by the parameter's type.
 */
function isRestMarker(tokens: (Token | CommentToken)[], index: number): boolean {
    const before = tokens[index - 1];
    const after = tokens[index + 1];
    if (!before || !after) return false;
    if (!kindIs(before, TokenKind.LParen) && !kindIs(before, TokenKind.Comma)) return false;
    return isWord(after) || kindIs(after, TokenKind.KwRef) || kindIs(after, TokenKind.KwConst);
}

const ASSIGNMENT = new Set<TokenKind>([
    TokenKind.Equal,
    TokenKind.PlusEqual,
    TokenKind.SubEqual,
    TokenKind.MulEqual,
    TokenKind.DivEqual,
    TokenKind.ModEqual,
]);

const BINARY = new Set<TokenKind>([
    TokenKind.EqualEqual,
    TokenKind.NotEqual,
    TokenKind.LessEqual,
    TokenKind.GreaterEqual,
    TokenKind.AmpAmp,
    TokenKind.PipePipe,
    TokenKind.Amp,
    TokenKind.Pipe,
    TokenKind.Caret,
    TokenKind.Shl,
    TokenKind.Shr,
    TokenKind.NullCoalescing,
]);

const ARITHMETIC = new Set<TokenKind>([
    TokenKind.Plus,
    TokenKind.Sub,
    TokenKind.Mul,
    TokenKind.Div,
    TokenKind.Mod,
]);

function isUnary(tokens: (Token | CommentToken)[], index: number): boolean {
    const token = tokens[index];
    if (!token) return false;
    if (token.kind === TokenKind.Bang || token.kind === TokenKind.Tilde) return true;
    if (token.kind !== TokenKind.Plus && token.kind !== TokenKind.Sub) return false;
    const previous = tokens[index - 1];
    if (!previous) return true;
    return (
        ASSIGNMENT.has(previous.kind) ||
        BINARY.has(previous.kind) ||
        ARITHMETIC.has(previous.kind) ||
        previous.kind === TokenKind.LParen ||
        previous.kind === TokenKind.LBracket ||
        previous.kind === TokenKind.LBrace ||
        previous.kind === TokenKind.Comma ||
        previous.kind === TokenKind.Semicolon ||
        previous.kind === TokenKind.Colon ||
        previous.kind === TokenKind.Question ||
        previous.kind === TokenKind.Arrow ||
        previous.kind === TokenKind.ArrowRight ||
        previous.kind === TokenKind.KwReturn ||
        previous.kind === TokenKind.KwRaise
    );
}

function kindIs(token: Token | CommentToken, kind: TokenKind): boolean {
    return token.kind === kind;
}

/** Built-in generic types, which are capitalised like user types anyway. */
const GENERIC_TYPES = new Set(["List", "Dict", "FinalList", "FinalDict", "tuple", "Task"]);

/**
 * True when the `<`/`>` around `tokens[index]` belong to a generic argument
 * list (written `List<int>`) rather than a comparison (`a < b`). Only the gaps
 * that were split across lines are affected, so Vox's capitalised type names
 * are enough to tell them apart.
 */
function isTypeArgumentEdge(tokens: (Token | CommentToken)[], index: number): boolean {
    const previous = tokens[index - 1];
    const current = tokens[index];
    if (!previous || !current) return false;

    if (kindIs(current, TokenKind.Greater)) {
        let depth = 0;
        for (let scan = index - 1; scan >= 0; scan--) {
            if (kindIs(tokens[scan], TokenKind.Greater)) {
                depth++;
            } else if (kindIs(tokens[scan], TokenKind.Less)) {
                if (depth === 0) return isGenericBase(tokens[scan - 1]);
                depth--;
            }
        }
        return false;
    }
    if (kindIs(previous, TokenKind.Less)) return isGenericBase(tokens[index - 2]);
    if (kindIs(current, TokenKind.Less)) return isGenericBase(previous);
    return false;
}

function isGenericBase(token: Token | CommentToken | undefined): boolean {
    if (!token) return false;
    // `List`/`Dict`/... are lexed as keywords, user types as identifiers.
    if (GENERIC_TYPES.has(token.text)) return true;
    if (kindIs(token, TokenKind.KwTemplate)) return true;
    return kindIs(token, TokenKind.Identifier) && /^[A-Z]/.test(token.text);
}

function needsSpaceBeforeGroup(kind: TokenKind): boolean {
    return (
        ASSIGNMENT.has(kind) ||
        BINARY.has(kind) ||
        ARITHMETIC.has(kind) ||
        kind === TokenKind.Comma ||
        kind === TokenKind.Colon ||
        kind === TokenKind.Question ||
        kind === TokenKind.Arrow ||
        kind === TokenKind.ArrowRight ||
        kind === TokenKind.KwReturn
    );
}

function spaceBetween(
    tokens: (Token | CommentToken)[],
    index: number,
    sourceText: string,
): string {
    const previous = tokens[index - 1];
    const current = tokens[index];
    if (!previous || !current) return "";
    const prevKind: TokenKind = previous.kind as TokenKind;
    const curKind: TokenKind = current.kind as TokenKind;

    if (kindIs(current, TokenKind.Comment)) return " ";
    if (kindIs(previous, TokenKind.Comment)) return " ";

    // Delimiters that glue to the left.
    if (
        kindIs(current, TokenKind.Comma) ||
        kindIs(current, TokenKind.Semicolon) ||
        kindIs(current, TokenKind.RParen) ||
        kindIs(current, TokenKind.RBracket) ||
        kindIs(current, TokenKind.Dot) ||
        kindIs(current, TokenKind.Colon)
    ) {
        return "";
    }
    if (kindIs(previous, TokenKind.Dot) || kindIs(previous, TokenKind.At)) return "";
    if (kindIs(previous, TokenKind.LParen) || kindIs(previous, TokenKind.LBracket)) return "";
    if (kindIs(previous, TokenKind.KwTemplate) && kindIs(current, TokenKind.Less)) return " ";
    if (
        kindIs(current, TokenKind.Less) ||
        kindIs(current, TokenKind.Greater) ||
        kindIs(previous, TokenKind.Less) ||
        kindIs(previous, TokenKind.Greater) ||
        kindIs(current, TokenKind.Question) ||
        kindIs(previous, TokenKind.Question)
    ) {
        const gap = sourceText.slice(previous.end, current.start);
        const genericEdge = isTypeArgumentEdge(tokens, index);
        // No padding just inside generic/template brackets, and no space
        // between a type name and its `<` (`List < int >` -> `List<int>`).
        // `template <...>` keeps its space via the case above.
        if (
            genericEdge &&
            (kindIs(previous, TokenKind.Less) ||
                kindIs(current, TokenKind.Greater) ||
                kindIs(current, TokenKind.Less))
        ) {
            return "";
        }
        // `<` and `>` are shared by generics and comparisons, so a single space
        // (or no space) is kept as the author wrote it. Anything else — a line
        // break flattened into spaces, or stray runs of whitespace — is
        // normalised: tight for a generic argument list, one space otherwise.
        if (gap === "" || gap === " ") return gap;
        return genericEdge ? "" : " ";
    }
    if (kindIs(current, TokenKind.LBracket)) {
        return needsSpaceBeforeGroup(prevKind) ? " " : "";
    }
    if (kindIs(current, TokenKind.LParen)) {
        if (CONTROL_KEYWORDS.has(prevKind)) return " ";
        if (
            kindIs(previous, TokenKind.KwReturn) ||
            kindIs(previous, TokenKind.KwRaise) ||
            kindIs(previous, TokenKind.KwTypeof) ||
            needsSpaceBeforeGroup(prevKind)
        ) {
            return " ";
        }
        return "";
    }
    if (kindIs(previous, TokenKind.RParen) && kindIs(current, TokenKind.LParen)) return "";

    if (kindIs(current, TokenKind.LBrace)) {
        if (kindIs(previous, TokenKind.LParen) || kindIs(previous, TokenKind.LBracket)) return "";
        return " ";
    }
    if (kindIs(previous, TokenKind.LBrace)) {
        return kindIs(current, TokenKind.RBrace) ? "" : " ";
    }
    if (kindIs(current, TokenKind.RBrace)) {
        return kindIs(previous, TokenKind.LBrace) ? "" : " ";
    }
    if (kindIs(previous, TokenKind.RBrace)) {
        if (
            kindIs(current, TokenKind.Semicolon) ||
            kindIs(current, TokenKind.Comma) ||
            kindIs(current, TokenKind.RParen) ||
            kindIs(current, TokenKind.Dot) ||
            kindIs(current, TokenKind.RBracket)
        ) {
            return "";
        }
        return " ";
    }

    if (kindIs(previous, TokenKind.Comma) || kindIs(previous, TokenKind.Semicolon)) return " ";
    if (kindIs(previous, TokenKind.Colon)) return " ";

    // `*string texts` — the rest marker in a parameter list glues to its type.
    if (kindIs(previous, TokenKind.Mul) && isRestMarker(tokens, index - 1)) return "";

    if (ASSIGNMENT.has(curKind) || ASSIGNMENT.has(prevKind)) return " ";
    if (BINARY.has(curKind) || BINARY.has(prevKind)) return " ";
    if (kindIs(current, TokenKind.Arrow) || kindIs(current, TokenKind.ArrowRight)) return " ";
    if (kindIs(previous, TokenKind.Arrow) || kindIs(previous, TokenKind.ArrowRight)) return " ";

    if (ARITHMETIC.has(curKind)) {
        if (isUnary(tokens, index)) {
            return kindIs(previous, TokenKind.LParen) || kindIs(previous, TokenKind.LBracket) ? "" : " ";
        }
        return " ";
    }
    if (ARITHMETIC.has(prevKind)) {
        // An operator that starts a line is the continuation of a wrapped
        // expression, so it is binary and keeps its space.
        if (index - 1 === 0) return " ";
        return isUnary(tokens, index - 1) ? "" : " ";
    }

    if (
        kindIs(current, TokenKind.PlusPlus) ||
        kindIs(current, TokenKind.SubSub) ||
        kindIs(previous, TokenKind.PlusPlus) ||
        kindIs(previous, TokenKind.SubSub)
    ) {
        return "";
    }
    if (kindIs(previous, TokenKind.Bang) || kindIs(previous, TokenKind.Tilde)) return "";
    if (kindIs(current, TokenKind.Bang) || kindIs(current, TokenKind.Tilde)) {
        return isWord(previous) || kindIs(previous, TokenKind.RParen) ? " " : "";
    }


    if (isWord(previous) && isWord(current)) return " ";
    if (isWord(previous) || isWord(current)) return " ";
    return "";
}

function renderLine(tokens: (Token | CommentToken)[], sourceText: string): { text: string; breaks: number[] } {
    if (tokens.length === 0) return { text: "", breaks: [] };
    let text = tokens[0].text;
    const breaks: number[] = [];
    for (let index = 1; index < tokens.length; index++) {
        const current = tokens[index];
        const separator = spaceBetween(tokens, index, sourceText);
        if (kindIs(current, TokenKind.Dot)) breaks.push(text.length);
        if (
            BINARY.has(current.kind) ||
            ARITHMETIC.has(current.kind) ||
            kindIs(current, TokenKind.Question)
        ) {
            breaks.push(text.length);
        }
        text += separator + current.text;
        if (kindIs(current, TokenKind.Comma)) breaks.push(text.length);
    }
    return { text, breaks };
}

/** Split one logical line at recorded break points so no line exceeds maxWidth. */
function wrapLine(rendered: { text: string; breaks: number[] }, indent: string): string[] {
    const width = maxWidth - indent.length;
    // Never break an inline block: that would leave a closing brace trailing a
    // content line, e.g. `self.hp = hp; }`.
    if (rendered.text.includes("{") && rendered.text.includes("}")) {
        return [indent + rendered.text];
    }
    if (rendered.text.length <= width || rendered.breaks.length === 0) {
        return [indent + rendered.text];
    }
    const lines: string[] = [];
    let start = 0;
    while (rendered.text.length - start > width) {
        const candidates = rendered.breaks.filter((position) => position > start);
        if (candidates.length === 0) break;
        const within = candidates.filter((position) => position - start <= width);
        let pick = within.length > 0 ? within[within.length - 1] : candidates[0];
        if (pick <= start) break;
        lines.push(rendered.text.slice(start, pick).trim());
        start = pick;
    }
    lines.push(rendered.text.slice(start).trim());
    // Continuations keep the line's own indentation: indentation is derived
    // from brace depth on the next format run, so a hanging indent would be
    // rewritten back and the formatter would not be idempotent.
    return lines.map((line) => indent + line);
}

// ---------------------------------------------------------------------------
// Blank lines around declarations
// ---------------------------------------------------------------------------

function declarationBlankLines(file: FileDeclarations): {
    blankBefore: Set<number>;
    blankAfter: Set<number>;
    noBlank: Set<number>;
} {
    const blankBefore = new Set<number>();
    const blankAfter = new Set<number>();
    const noBlank = new Set<number>();
    const lineOf = (offset: number): number => file.index.positionAt(offset).line;

    const isBlockDeclaration = (node: AstNode): boolean =>
        node.kind === "class" ||
        node.kind === "enum" ||
        node.kind === "namespace" ||
        node.kind === "function" ||
        node.kind === "constructor";

    // The parser consumes a `template <...>` prefix before the declaration's
    // own start, so the blank line belongs before the template line rather
    // than between it and `class`.
    const headerLine = (node: AstNode): number =>
        lineOf(templateHeaderStart(file, node.start) ?? node.start);

    // A template header belongs to the declaration below it: even a blank line
    // the author wrote between the two is removed.
    const suppressTemplateGap = (declaration: AstNode): void => {
        const start = templateHeaderStart(file, declaration.start);
        if (start === undefined) return;
        const from = lineOf(start);
        const to = lineOf(declaration.start);
        for (let line = from + 1; line < to; line++) noBlank.add(line);
    };

    for (const statement of file.program.body) {
        if (!isBlockDeclaration(statement)) continue;
        suppressTemplateGap(statement);
        blankBefore.add(headerLine(statement));
        blankAfter.add(lineOf(statement.end));
    }

    walkAst(file.program, (node) => {
        if (node.kind !== "class") return;
        const members = node.members;
        members.forEach((member, position) => {
            suppressTemplateGap(member);
            const isFunction = member.kind === "function" || member.kind === "constructor";
            if (!isFunction) return;
            if (position > 0) {
                blankBefore.add(headerLine(member));
            }
            if (position < members.length - 1) {
                blankAfter.add(lineOf(member.end));
            }
        });
    });

    return { blankBefore, blankAfter, noBlank };
}

/**
 * Offset of the `template` keyword when a template header immediately precedes
 * `declarationStart`, or undefined when it does not.
 */
function templateHeaderStart(file: FileDeclarations, declarationStart: number): number | undefined {
    const tokens = file.tokens;
    let low = 0;
    let high = tokens.length - 1;
    let close = -1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (tokens[mid].end <= declarationStart) {
            close = mid;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    if (close < 0) return undefined;
    const closing = tokens[close];
    if (closing.kind !== TokenKind.Greater && closing.kind !== TokenKind.Shr) return undefined;
    // Only whitespace may separate the `>` from the declaration it applies to.
    if (file.text.slice(closing.end, declarationStart).trim().length > 0) return undefined;

    let depth = 0;
    for (let index = close; index >= 0; index--) {
        const kind = tokens[index].kind;
        if (kind === TokenKind.Greater) {
            depth++;
        } else if (kind === TokenKind.Shr) {
            depth += 2;
        } else if (kind === TokenKind.Less) {
            depth--;
            if (depth <= 0) {
                const template = tokens[index - 1];
                return template && template.kind === TokenKind.KwTemplate
                    ? template.start
                    : undefined;
            }
        }
    }
    return undefined;
}

/**
 * Lines that belong to a `case`/`default` body. Vox writes case bodies without
 * braces, so the depth counter cannot indent them on its own.
 */
function caseBodyIndentLines(file: FileDeclarations): Set<number> {
    const lines = new Set<number>();
    walkAst(file.program, (node) => {
        if (node.kind !== "case") return;
        const labelLine = file.index.positionAt(node.start).line;
        const statements = (node as unknown as { body: Block }).body.statements;
        for (const statement of statements) {
            // A braced case body is indented by its own braces.
            if (statement.kind === "block") continue;
            const from = Math.max(labelLine + 1, file.index.positionAt(statement.start).line);
            const to = file.index.positionAt(Math.max(statement.start, statement.end - 1)).line;
            for (let line = from; line <= to; line++) lines.add(line);
        }
    });
    return lines;
}

/**
 * Continuation lines of a multi-line statement (everything after its first
 * line) mapped to the indentation the author gave them. Those lines are never
 * re-indented, so a hand-aligned argument list stays aligned.
 */
function continuationLines(file: FileDeclarations): Map<number, string> {
    const map = new Map<number, string>();
    walkAst(file.program, (node) => {
        if (!INLINE_STATEMENTS.has(node.kind)) return;
        const from = file.index.positionAt(node.start).line;
        const to = file.index.positionAt(node.end).line;
        for (let line = from + 1; line <= to; line++) {
            if (map.has(line)) continue;
            const match = /^[ \t]*/.exec(file.index.lineText(line));
            map.set(line, match ? match[0] : "");
        }
    });
    return map;
}

// ---------------------------------------------------------------------------
// Block normalisation
// ---------------------------------------------------------------------------
interface Edit {
    start: number;
    end: number;
    text: string;
}

/**
 * A Vox block has exactly two legal shapes:
 *
 *     void f() { doThing(); }
 *     void f() {
 *         doThing();
 *     }
 *
 * Everything else (a `}` trailing a body line, `{` alone on its own line, a
 * short block split over several lines) is rewritten to the nearest legal
 * shape. Everything is expressed as offset-based text edits so nested blocks
 * cannot shift each other; the whole rewrite is repeated until stable.
 */
const MAX_PASSES = 24;

/** Statement kinds that may share one line with their block braces. */
const INLINE_STATEMENTS = new Set<string>([
    "expressionStatement",
    "return",
    "break",
    "continue",
    "raise",
    "variable",
    // Class fields use their own node kind but are formatted like locals.
    "field",
]);

// ---------------------------------------------------------------------------
// Statement line breaks
// ---------------------------------------------------------------------------

/**
 * Line-break policy for one statement (width = the whole statement on one line
 * plus its indentation):
 *
 *   width <= 80            always joined onto one line
 *   80 < width <= 120      the author's line breaks are kept as they are
 *   width > 120            wrapped at the wrap rules' break points; a statement
 *                          with nowhere to break is left long
 *
 * Breaks inside `(...)` / `[...]` are never joined. A bracket group that spans
 * several lines is laid out vertically: nothing follows the opening bracket,
 * nothing precedes the closing bracket, and the contents are indented one level
 * per open bracket.
 */
interface BreakInfo {
    /** At least one break sits inside parentheses or brackets. */
    insideBrackets: boolean;
}

function bracketBreaks(text: string, tokens: Token[]): BreakInfo {
    let depth = 0;
    let insideBrackets = false;
    for (let index = 0; index < tokens.length - 1; index++) {
        const token = tokens[index];
        if (token.kind === TokenKind.LParen || token.kind === TokenKind.LBracket) depth++;
        else if (token.kind === TokenKind.RParen || token.kind === TokenKind.RBracket) depth--;
        if (depth <= 0) continue;
        if (text.slice(token.end, tokens[index + 1].start).includes("\n")) insideBrackets = true;
    }
    return { insideBrackets };
}

function reflowStatements(input: string): string {
    let text = input;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
        const lexed = lex(text);
        const parsed = parse(text, lexed.tokens, lexed.comments);
        const tokens = lexed.tokens;
        const starts = lineStartsOf(text);
        // Same length as `text`, but newlines are spaces: spacing that copies
        // the gap between two tokens must not paste a line break into a line.
        const flattened = text.replace(/\r/g, " ").replace(/\n/g, " ");

        const statements: Statement[] = [];
        walkAst(parsed.program, (node) => {
            if (INLINE_STATEMENTS.has(node.kind)) statements.push(node as Statement);
        });
        statements.sort((a, b) => a.start - b.start || b.end - a.end);

        const edits: Edit[] = [];
        for (const statement of statements) {
            const slice = statementSlice(text, statement);
            // Modifiers such as `public` are not part of the statement node.
            const start = declarationStart(tokens, text, statement.start);
            if (lexed.comments.some((comment) => comment.start >= start && comment.start < slice.end)) {
                continue;
            }
            const own = tokens.filter(
                (token) => token.start >= start && token.start < slice.end && token.end <= slice.end,
            );
            if (own.length === 0) continue;
            if (own.some((token) => token.text.includes("\n"))) continue;
            const rendered = renderLine(own, flattened);
            const oneLine = rendered.text.trim();
            if (oneLine.length === 0 || oneLine.includes("\n") || oneLine.includes("{")) continue;
            const indent = indentAt(text, starts, lineOf(starts, start));
            const width = indent.length + oneLine.length;
            const multiline = text.slice(start, slice.end).includes("\n");

            if (!multiline) {
                // A single line that is too wide gets wrapped, if it can be.
                if (width <= maxWidth) continue;
                const wrapped = wrapStatement(rendered, indent);
                if (wrapped.includes("\n")) {
                    edits.push({ start, end: slice.end, text: wrapped });
                }
                continue;
            }

            if (width > maxWidth) {
                const wrapped = wrapStatement(rendered, indent);
                if (wrapped !== text.slice(start, slice.end)) {
                    edits.push({ start, end: slice.end, text: wrapped });
                }
                continue;
            }

            // Statements that fit in the one-line limit are always joined, even
            // when the author broke inside parentheses: 80 columns is the hard
            // "this belongs on one line" rule.
            if (width <= forceOneLine) {
                if (text.slice(start, slice.end) === oneLine) continue;
                edits.push({ start, end: slice.end, text: oneLine });
                continue;
            }

            // 81..120 columns: the author's breaks stand, but bracket groups get
            // the canonical layout.
            const breaks = bracketBreaks(text, own);
            if (breaks.insideBrackets) {
                edits.push(...bracketLayoutEdits(text, own, starts, indent));
            }
        }

        // Declarations and control statements break their parenthesis groups the
        // same way: nothing after `(`, nothing before `)`, contents indented.
        const headers: AstNode[] = [];
        walkAst(parsed.program, (node) => {
            if (HEADER_KINDS.has(node.kind)) headers.push(node);
        });
        headers.sort((a, b) => a.start - b.start);
        for (const header of headers) {
            const bodyStart = headerBodyStart(header);
            const own = tokens.filter((token) => token.start >= header.start && token.end <= bodyStart);
            if (own.length < 2) continue;
            if (lexed.comments.some((comment) => comment.start >= header.start && comment.start < bodyStart)) {
                continue;
            }
            if (own.some((token) => token.text.includes("\n"))) continue;
            const indent = indentAt(text, starts, lineOf(starts, header.start));
            edits.push(...bracketLayoutEdits(text, own, starts, indent));
        }
        if (edits.length === 0) return text;

        let changed = false;
        for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
            if (text.slice(edit.start, edit.end) === edit.text) continue;
            text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
            changed = true;
        }
        if (!changed) return text;
    }
    return text;
}

/** Nodes whose parenthesis groups are laid out like blocks when they wrap. */
const HEADER_KINDS = new Set<string>([
    "function",
    "constructor",
    "if",
    "while",
    "for",
    "foreach",
    "switch",
    "with",
]);

/** Offset where the body of a declaration or control statement begins. */
function headerBodyStart(node: AstNode): number {
    const body = (node as { body?: { start: number } }).body;
    if (body) return body.start;
    const then = (node as { then?: { start: number } }).then;
    if (then) return then.start;
    return node.end;
}

/**
 * Canonical wrap of one statement: the first line replaces the statement text
 * (its indentation is already in the document), continuation lines carry the
 * indentation themselves, one level deeper than the statement.
 */
function wrapStatement(rendered: { text: string; breaks: number[] }, indent: string): string {
    const lines = wrapLine(rendered, indent);
    if (lines.length === 1) return rendered.text;
    const text = lines
        .map((line, index) =>
            index === 0 ? line.slice(indent.length) : indent + indentUnit + line.slice(indent.length),
        )
        .join("\n");
    return closeBracketsIn(text, indent);
}

/** Applies the vertical bracket layout to a freshly wrapped statement. */
function closeBracketsIn(text: string, indent: string): string {
    const lexed = lex(text);
    const starts = lineStartsOf(text);
    const edits = bracketLayoutEdits(text, lexed.tokens, starts, indent);
    let result = text;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
        result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    }
    return result;
}

/**
 * A bracket group that spans several lines is laid out vertically, exactly like
 * a block:
 *
 *     Debug.log(
 *         1
 *     );
 *
 * Nothing follows the opening bracket on its line, nothing precedes the closing
 * bracket on its line, and every line inside is indented one level per open
 * bracket. Groups that fit on one line are left alone.
 */
function bracketLayoutEdits(text: string, tokens: Token[], starts: number[], baseIndent: string): Edit[] {
    // Matching bracket pairs and the open-bracket depth of every token.
    const depthBefore: number[] = new Array(tokens.length).fill(0);
    const pairs: { open: number; close: number }[] = [];
    const stack: number[] = [];
    let depth = 0;
    for (let index = 0; index < tokens.length; index++) {
        depthBefore[index] = depth;
        const token = tokens[index];
        if (token.kind === TokenKind.LParen || token.kind === TokenKind.LBracket) {
            stack.push(index);
            depth++;
        } else if (token.kind === TokenKind.RParen || token.kind === TokenKind.RBracket) {
            const open = stack.pop();
            if (open !== undefined) pairs.push({ open, close: index });
            depth = Math.max(0, depth - 1);
        }
    }

    const edits = new Map<number, Edit>();
    const handledLines = new Set<number>();
    const addEdit = (edit: Edit): void => {
        if (!edits.has(edit.start)) edits.set(edit.start, edit);
    };

    for (const pair of pairs) {
        const open = tokens[pair.open];
        const close = tokens[pair.close];
        const openLine = lineOf(starts, open.start);
        const closeLine = lineOf(starts, close.start);
        if (openLine === closeLine) continue;

        // Nothing may follow the opening bracket on its line.
        const first = tokens[pair.open + 1];
        if (first !== undefined && first.start < close.start) {
            if (!text.slice(open.end, first.start).includes("\n")) {
                const wanted = baseIndent + indentUnit.repeat(depthBefore[pair.open + 1]);
                addEdit({ start: open.end, end: first.start, text: "\n" + wanted });
            }
        }

        // Every line inside the group is indented by its bracket depth.
        for (let index = pair.open + 1; index < pair.close; index++) {
            const token = tokens[index];
            const line = lineOf(starts, token.start);
            if (line <= openLine || handledLines.has(line)) continue;
            if (text.slice(starts[line], token.start).trim().length > 0) continue;
            const closes = token.kind === TokenKind.RParen || token.kind === TokenKind.RBracket;
            const level = closes ? Math.max(0, depthBefore[index] - 1) : depthBefore[index];
            const wanted = baseIndent + indentUnit.repeat(level);
            if (text.slice(starts[line], token.start) !== wanted) {
                addEdit({ start: starts[line], end: token.start, text: wanted });
            }
            handledLines.add(line);
        }

        // Nothing may precede the closing bracket on its line.
        const wantedClose = baseIndent + indentUnit.repeat(Math.max(0, depthBefore[pair.close] - 1));
        const prefix = text.slice(starts[closeLine], close.start);
        if (prefix.trim().length === 0) {
            if (prefix !== wantedClose) {
                addEdit({ start: starts[closeLine], end: close.start, text: wantedClose });
            }
        } else {
            addEdit({ start: tokens[pair.close - 1].end, end: close.start, text: "\n" + wantedClose });
        }
    }
    return [...edits.values()];
}

/**
 * Two statements of the same scope never share a line. A nested single-line
 * scope is fine (`if (a) { if (b) { c(); } }`), because each scope holds one
 * statement; this pass only separates statements that sit next to each other in
 * the same block.
 */
function splitStatements(input: string): string {
    let text = input;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
        const lexed = lex(text);
        const parsed = parse(text, lexed.tokens, lexed.comments);
        const starts = lineStartsOf(text);
        const edits: Edit[] = [];

        const separate = (statements: readonly { start: number; end: number }[], bodyIndent: string): void => {
            for (let index = 1; index < statements.length; index++) {
                const previous = statementSlice(text, statements[index - 1] as Statement);
                const statement = statements[index];
                // Modifiers belong to the following statement, not to the gap.
                const start = declarationStart(lexed.tokens, text, statement.start);
                if (previous.end >= start) continue;
                if (lineOf(starts, previous.end) !== lineOf(starts, start)) continue;
                // Comments between the two statements keep their own line
                // instead of being replaced together with the gap.
                const between = lexed.comments
                    .filter((comment) => comment.start >= previous.end && comment.end <= start)
                    .sort((a, b) => a.start - b.start);
                let replacement: string;
                if (between.length === 0) {
                    replacement = "\n" + bodyIndent;
                } else {
                    const parts: string[] = [];
                    let cursor = previous.end;
                    for (const comment of between) {
                        parts.push(text.slice(cursor, comment.start).replace(/\s+/g, "\n"));
                        parts.push(text.slice(comment.start, comment.end));
                        cursor = comment.end;
                    }
                    parts.push(text.slice(cursor, start).replace(/\s+/g, "\n"));
                    replacement = parts.join("");
                }
                edits.push({ start: previous.end, end: start, text: replacement });
            }
        };

        // `using` declarations are not part of `program.body`.
        const topLevel = [...parsed.program.using, ...parsed.program.body].sort(
            (a, b) => a.start - b.start,
        );
        separate(topLevel, "");
        walkAst(parsed.program, (node) => {
            if (node.kind === "case") {
                // `case` bodies have no braces: indent them under the label.
                const caseNode = node as unknown as { body: Block };
                const bodyIndent = indentAt(text, starts, lineOf(starts, node.start)) + indentUnit;
                separate(caseNode.body.statements, bodyIndent);
                return;
            }
            if (node.kind === "class") {
                // Class bodies hold members instead of a statement block.
                const classNode = node as unknown as {
                    start: number;
                    members: readonly { start: number; end: number }[];
                };
                const bodyIndent = indentAt(text, starts, lineOf(starts, node.start)) + indentUnit;
                // The opening brace counts as the first "statement" so that a
                // member sitting on the `{` line is pushed down too.
                const open = text.indexOf("{", classNode.start);
                const members = [...classNode.members];
                if (open >= 0 && open < node.end) {
                    members.unshift({ start: open, end: open + 1 });
                }
                // The closing brace also gets a line of its own.
                if (text[node.end - 1] === "}") {
                    members.push({ start: node.end - 1, end: node.end });
                }
                separate(members, bodyIndent);
                return;
            }
            if (node.kind !== "block") return;
            const block = node as Block;
            const line = lineOf(starts, block.start);
            const bodyIndent = indentAt(text, starts, line) + indentUnit;
            separate(block.statements, bodyIndent);
        });

        if (edits.length === 0) return text;
        let changed = false;
        for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
            if (text.slice(edit.start, edit.end) === edit.text) continue;
            text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
            changed = true;
        }
        if (!changed) return text;
    }
    return text;
}

/**
 * Joins a declaration header that the author left broken across lines, e.g.
 *
 *     self
 *
 *     _init_(int hp) {
 *
 * The header is everything between the start of the declaration and its `{` (or
 * `;`). Breaks *inside* parentheses are an argument-layout choice and are left to
 * `bracketLayoutEdits`; headers wider than `forceOneLine` keep the author's
 * breaks, like any other statement.
 */
function joinDeclarationHeaders(input: string): string {
    let text = input;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
        const lexed = lex(text);
        const parsed = parse(text, lexed.tokens, lexed.comments);
        const starts = lineStartsOf(text);
        const edits: Edit[] = [];

        walkAst(parsed.program, (node) => {
            if (!JOINABLE_DECLARATIONS.has(node.kind)) return;
            const headerEnd = declarationHeaderEnd(lexed.tokens, node.start, node.end);
            if (headerEnd === undefined) return;
            // Modifiers sit outside the declaration node (`public` / `static`).
            const start = declarationStart(lexed.tokens, text, node.start);
            if (headerEnd <= start) return;
            // Already one line: nothing to join.
            if (!text.slice(start, headerEnd).includes("\n")) return;
            // A comment inside the header would be swallowed by the join.
            if (lexed.comments.some((comment) => comment.start >= start && comment.end <= headerEnd)) {
                return;
            }

            const header = text.slice(start, headerEnd);
            // Collapse the internal line breaks but keep the single space that
            // separates the header from the `{`.
            const joined = header.replace(/\s+/g, " ");
            const firstLine = lineOf(starts, start);
            const indent = indentAt(text, starts, firstLine);
            // A header broken *inside* `(...)`/`[...]` is the author's bracket
            // layout: once brackets are folded, the fold is theirs to keep.
            if (breaksInsideBrackets(lexed.tokens, starts, start, headerEnd)) return;
            if (indent.length + joined.trim().length > forceOneLine) return;
            if (edits.some((other) => start < other.end && other.start < headerEnd)) return;
            edits.push({ start, end: headerEnd, text: joined });
        });

        if (edits.length === 0) return text;
        let changed = false;
        for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
            if (text.slice(edit.start, edit.end) === edit.text) continue;
            text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
            changed = true;
        }
        if (!changed) return text;
    }
    return text;
}

/** Declarations whose first line should be a single line. */
const JOINABLE_DECLARATIONS = new Set<string>([
    "function",
    "constructor",
    "class",
    "struct",
    "interface",
    "enum",
    "signal",
    "namespace",
    "extern",
    "using",
]);

/** Declaration modifiers, which live outside the declaration node. */
const DECLARATION_MODIFIERS = new Set<TokenKind>([
    TokenKind.KwPublic,
    TokenKind.KwPrivate,
    TokenKind.KwProtected,
    TokenKind.KwStatic,
    TokenKind.KwOverride,
    TokenKind.KwAbstract,
    TokenKind.KwWeak,
    TokenKind.KwConst,
    TokenKind.KwFriend,
    TokenKind.KwModify,
]);

/**
 * Start of a declaration including the modifiers written before it, so that
 * `public` on its own line is pulled into the joined header.
 */
function declarationStart(tokens: readonly Token[], text: string, start: number): number {
    let result = start;
    for (let index = tokens.length - 1; index >= 0; index--) {
        const token = tokens[index];
        if (token.end > result) continue;
        if (token.end < result && !/^\s*$/.test(text.slice(token.end, result))) break;
        if (!DECLARATION_MODIFIERS.has(token.kind)) break;
        result = token.start;
    }
    return result;
}

/** Offset of the `{` or `;` that ends a declaration header. */
function declarationHeaderEnd(
    tokens: readonly Token[],
    start: number,
    end: number,
): number | undefined {
    let parens = 0;
    for (const token of tokens) {
        if (token.start < start) continue;
        if (token.start >= end) break;
        switch (token.kind) {
            case TokenKind.LParen:
            case TokenKind.LBracket:
                parens++;
                break;
            case TokenKind.RParen:
            case TokenKind.RBracket:
                parens = Math.max(0, parens - 1);
                break;
            case TokenKind.LBrace:
                if (parens === 0) return token.start;
                break;
            case TokenKind.Semicolon:
                if (parens === 0) return token.end;
                break;
            default:
                break;
        }
    }
    return undefined;
}

/** True when the range contains a line break while inside `(`/`[`. */
function breaksInsideBrackets(
    tokens: readonly Token[],
    starts: readonly number[],
    start: number,
    end: number,
): boolean {
    let depth = 0;
    let previousLine = -1;
    for (const token of tokens) {
        if (token.start < start) continue;
        if (token.start >= end) break;
        const line = lineOf(starts as number[], token.start);
        if (depth > 0 && previousLine >= 0 && line !== previousLine) return true;
        previousLine = line;
        switch (token.kind) {
            case TokenKind.LParen:
            case TokenKind.LBracket:
                depth++;
                break;
            case TokenKind.RParen:
            case TokenKind.RBracket:
                depth = Math.max(0, depth - 1);
                break;
            default:
                break;
        }
    }
    return false;
}

function normalizeBlocks(input: string): string {
    let text = input;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
        const lexed = lex(text);
        const parsed = parse(text, lexed.tokens, lexed.comments);
        const tokens = lexed.tokens;
        const starts = lineStartsOf(text);
        const indexByStart = new Map<number, number>();
        tokens.forEach((token, index) => indexByStart.set(token.start, index));

        const blocks: Block[] = [];
        walkAst(parsed.program, (node) => {
            if (node.kind === "block") blocks.push(node as Block);
        });
        if (blocks.length === 0) return text;
        blocks.sort((a, b) => a.start - b.start || a.end - b.end);

        const edits: Edit[] = [];
        for (const block of blocks) {
            const edit = blockEdit(block, text, tokens, indexByStart, lexed.comments, starts);
            if (!edit) continue;
            // Skip a block whose edit contains another pending edit: the inner
            // block is handled now and the outer one on the next pass.
            if (edits.some((other) => edit.start < other.end && other.start < edit.end)) continue;
            edits.push(edit);
        }
        if (edits.length === 0) return text;

        let changed = false;
        for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
            if (text.slice(edit.start, edit.end) === edit.text) continue;
            text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
            changed = true;
        }
        if (!changed) return text;
    }
    return text;
}

function blockEdit(
    block: Block,
    text: string,
    tokens: Token[],
    indexByStart: Map<number, number>,
    comments: CommentToken[],
    starts: number[],
): Edit | undefined {
    const openIndex = indexByStart.get(block.start);
    if (openIndex === undefined || openIndex === 0) return undefined;
    const open = tokens[openIndex];
    if (open.kind !== TokenKind.LBrace) return undefined;
    const closeIndex = indexByStart.get(block.end - 1);
    if (closeIndex === undefined) return undefined;
    const close = tokens[closeIndex];
    if (close.kind !== TokenKind.RBrace || close.end !== block.end) return undefined;

    const previous = tokens[openIndex - 1];
    // A comment between the header and `{` must survive, so leave it alone.
    if (comments.some((comment) => comment.start < open.start && comment.end > previous.end)) {
        return undefined;
    }

    const openLine = lineOf(starts, open.start);
    const closeLine = lineOf(starts, close.start);
    const closeAtLineStart = text.slice(starts[closeLine], close.start).trim().length === 0;
    const closeIndent = indentAt(text, starts, closeLine);

    let blockIndent: string;
    let bodyIndent: string;
    if (closeAtLineStart) {
        blockIndent = closeIndent;
        bodyIndent = closeIndent + indentUnit;
    } else {
        // `}` shares its line with content, so it carries body indentation.
        bodyIndent = statementIndent(text, starts, block) ?? indentAt(text, starts, openLine) + indentUnit;
        blockIndent =
            bodyIndent.length > indentUnit.length && bodyIndent.endsWith(indentUnit)
                ? bodyIndent.slice(0, bodyIndent.length - indentUnit.length)
                : indentAt(text, starts, openLine);
    }

    const separator =
        previous.kind === TokenKind.LParen || previous.kind === TokenKind.LBracket ? "" : " ";
    const hasComments =
        comments.some((comment) => comment.start >= open.end && comment.end <= close.start);
    const remainderOfCloseLine = text.slice(close.end, endOfLine(starts, closeLine)).replace(/\s+$/, "");
    const prefixWidth = previous.end - starts[lineOf(starts, previous.end)];

    // Empty blocks are always `{}`.
    if (block.statements.length === 0 && !hasComments) {
        const empty = separator + "{}";
        if (prefixWidth + empty.length + remainderOfCloseLine.length <= maxWidth) {
            return regionEdit(text, previous.end, close, empty);
        }
    }

    // Statements that may be joined onto one line, each on a single source line.
    let inline: string[] | undefined = block.statements.length > 0 && !hasComments ? [] : undefined;
    if (inline) {
        for (const statement of block.statements) {
            if (!INLINE_STATEMENTS.has(statement.kind)) {
                inline = undefined;
                break;
            }
            // A statement the author split across lines can still collapse: the
            // line breaks are spacing, and the statement reflow joins them
            // anyway. String literals that span lines are left alone.
            const raw = statementText(text, statement);
            const multilineToken = tokens.some(
                (token) =>
                    token.start >= statement.start &&
                    token.end <= statement.end &&
                    token.text.includes("\n"),
            );
            const piece = multilineToken ? raw : raw.replace(/\s*\n\s*/g, " ");
            if (
                piece.length === 0 ||
                piece.includes("\n") ||
                piece.includes("{") ||
                piece.includes("}") ||
                !piece.endsWith(";")
            ) {
                inline = undefined;
                break;
            }
            inline.push(piece);
        }
    }

    // Short blocks collapse to `{ body; }` only when the author wrote the body
    // on the brace line (a hybrid block) and that body is a single statement:
    // one line may never hold two statements of the same scope. A block whose
    // body already starts on its own line keeps the expanded shape, just with a
    // legal brace placement.
    if (inline) {
        const collapsed = separator + "{ " + inline.join(" ") + " }";
        const collapsedWidth = prefixWidth + collapsed.length + remainderOfCloseLine.length;
        const openAtLineEnd = text.slice(open.end, endOfLine(starts, openLine)).trim().length === 0;
        if (!openAtLineEnd && inline.length === 1 && collapsedWidth <= forceOneLine) {
            return regionEdit(text, previous.end, close, collapsed);
        }
    }

    // A single-line block expands when it is too wide or when it holds more than
    // one statement (two statements of the same scope never share a line).
    if (openLine === closeLine) {
        const rawLine = text.slice(starts[openLine], endOfLine(starts, openLine)).replace(/\s+$/, "");
        const tooWide = rawLine.length > maxWidth;
        const manyStatements = block.statements.length > 1;
        if (!tooWide && !manyStatements) return undefined;
        if (hasComments || block.statements.length === 0) return undefined;
        const pieces: string[] = [];
        for (const statement of block.statements) {
            const piece = statementText(text, statement);
            if (piece.length === 0 || piece.includes("\n")) return undefined;
            pieces.push(piece);
        }
        const lineIndent = indentAt(text, starts, openLine);
        const body = pieces.map((piece) => "\n" + lineIndent + indentUnit + piece).join("");
        return regionEdit(text, previous.end, close, separator + "{" + body + "\n" + lineIndent + "}");
    }

    const interior = text.slice(open.end, close.start);
    if (interior.trim().length === 0) return undefined;
    // Multi-line blocks only from here on; an inline block is never split
    // unless it is too wide (handled above).
    if (openLine === closeLine) return undefined;

    // Force `{` to end its line and `}` to start its line; keep every other
    // line byte-for-byte, so comments, blank lines and wrapping survive.
    let fixed = interior;
    const breakAt = fixed.indexOf("\n");
    const head = breakAt === -1 ? fixed : fixed.slice(0, breakAt);
    if (head.trim().length > 0) {
        const commentAfterOpen = comments.some(
            (comment) => comment.start >= open.end && comment.start < open.end + breakAt,
        );
        if (!commentAfterOpen) {
            const rest = breakAt === -1 ? "" : fixed.slice(breakAt);
            fixed = "\n" + bodyIndent + head.trim() + rest;
        }
    }
    const rebuilt = separator + "{" + fixed.replace(/\s+$/, "") + "\n" + blockIndent + "}";
    return regionEdit(text, previous.end, close, rebuilt);
}

function regionEdit(text: string, start: number, close: Token, replacement: string): Edit | undefined {
    if (text.slice(start, close.end) === replacement) return undefined;
    return { start, end: close.end, text: replacement };
}

/** Source text of one leaf statement plus the offset just past its `;`. */
function statementSlice(text: string, statement: Statement): { text: string; end: number } {
    const piece = text.slice(statement.start, statement.end).trim();
    let end = statement.end;
    let withSemicolon = piece;
    if (!withSemicolon.endsWith(";")) {
        let offset = statement.end;
        while (offset < text.length && /\s/.test(text[offset])) offset++;
        if (text[offset] === ";") {
            withSemicolon += ";";
            end = offset + 1;
        }
    }
    return { text: withSemicolon, end };
}

/** Source text of one statement, including its trailing `;` when present. */
function statementText(text: string, statement: Statement): string {
    return statementSlice(text, statement).text;
}

/** Indentation of the first statement that starts its own line, if any. */
function statementIndent(text: string, starts: number[], block: Block): string | undefined {
    for (const statement of block.statements) {
        const line = lineOf(starts, statement.start);
        const prefix = text.slice(starts[line], statement.start);
        if (prefix.trim().length === 0) return prefix;
    }
    return undefined;
}

function lineStartsOf(text: string): number[] {
    const starts = [0];
    for (let index = 0; index < text.length; index++) {
        if (text.charCodeAt(index) === 10) starts.push(index + 1);
    }
    return starts;
}

function lineOf(starts: number[], offset: number): number {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid] <= offset) low = mid;
        else high = mid - 1;
    }
    return low;
}

function endOfLine(starts: number[], line: number): number {
    return line + 1 < starts.length ? starts[line + 1] - 1 : Number.MAX_SAFE_INTEGER;
}

function indentAt(text: string, starts: number[], line: number): string {
    const end = Math.min(endOfLine(starts, line), text.length);
    const raw = text.slice(starts[line], end);
    const match = /^[ \t]*/.exec(raw);
    return match ? match[0] : "";
}

/**
 * Re-wrap lines that became too long while normalising blocks (expanding a
 * hybrid block can move a long statement onto a line of its own).
 */
function wrapLongLines(text: string): string {
    const starts = lineStartsOf(text);
    const lineCount = starts.length;
    const pieces: (Token | CommentToken)[][] = Array.from({ length: lineCount }, () => []);
    const protectedLines = new Set<number>();
    const protect = (start: number, end: number): void => {
        const from = lineOf(starts, start);
        const to = lineOf(starts, Math.max(start, end - 1));
        for (let line = from; line <= to; line++) protectedLines.add(line);
    };

    const lexed = lex(text);
    for (const token of lexed.tokens) {
        if (token.kind === TokenKind.EndOfFile) continue;
        if (token.text.includes("\n")) {
            protect(token.start, token.end);
            continue;
        }
        pieces[lineOf(starts, token.start)].push(token);
    }
    for (const comment of lexed.comments) {
        if (comment.text.includes("\n")) {
            protect(comment.start, comment.end);
            continue;
        }
        pieces[lineOf(starts, comment.start)].push(comment);
    }

    const raw = text.split("\n");
    const output: string[] = [];
    for (let line = 0; line < lineCount; line++) {
        const current = raw[line] ?? "";
        if (protectedLines.has(line) || pieces[line].length === 0) {
            output.push(current);
            continue;
        }
        if (current.replace(/\s+$/, "").length <= maxWidth) {
            output.push(current);
            continue;
        }
        const rendered = renderLine(pieces[line].sort((a, b) => a.start - b.start), text);
        const indent = indentAt(text, starts, line);
        if (indent.length + rendered.text.length <= maxWidth) {
            output.push(current);
            continue;
        }
        output.push(...wrapLine(rendered, indent));
    }
    return output.join("\n");
}
