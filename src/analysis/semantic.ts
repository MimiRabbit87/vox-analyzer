import { FileDeclarations, DeclInfo } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { TokenKind, BUILTIN_TYPE_KEYWORDS, KEYWORDS } from "../lexer/token";
import { resolverFor, resolveAt } from "./resolve";
import { AstNode, walkAst } from "../parser/ast";

export const TOKEN_TYPES = [
    "namespace",
    "type",
    "class",
    "struct",
    "interface",
    "enum",
    "typeParameter",
    "parameter",
    "variable",
    "property",
    "enumMember",
    "event",
    "function",
    "method",
    "constructor",
    "keyword",
    "comment",
    "string",
    "number",
    "operator",
    "modifier",
    "decorator",
] as const;

export const TOKEN_MODIFIERS = [
    "declaration",
    "definition",
    "readonly",
    "static",
    "abstract",
    "defaultLibrary",
] as const;

const TYPE_INDEX = new Map<string, number>(TOKEN_TYPES.map((type, index) => [type, index]));
const MODIFIER = new Map<string, number>(
    TOKEN_MODIFIERS.map((modifier, index) => [modifier, 1 << index]),
);

function typeOfDecl(decl: DeclInfo): string {
    switch (decl.kind) {
        case "class":
            return "class";
        case "struct":
            return "struct";
        case "interface":
            return "interface";
        case "enum":
            return "enum";
        case "enumMember":
            return "enumMember";
        case "function":
            return "function";
        case "method":
            return "method";
        case "constructor":
            return "constructor";
        case "field":
            return "property";
        case "param":
            return "parameter";
        case "variable":
            return "variable";
        case "signal":
            return "event";
        case "namespace":
        case "module":
            return "namespace";
        default:
            return "variable";
    }
}

function modifiersOfDecl(decl: DeclInfo, declaration: boolean): number {
    let bits = 0;
    if (declaration) bits |= MODIFIER.get("declaration")! | MODIFIER.get("definition")!;
    if (decl.isStatic) bits |= MODIFIER.get("static")!;
    if (decl.isConst) bits |= MODIFIER.get("readonly")!;
    if (decl.kind === "class" && decl.detail.startsWith("abstract")) {
        bits |= MODIFIER.get("abstract")!;
    }
    return bits;
}

interface Span {
    start: number;
    end: number;
    type: string;
    modifiers: number;
}

/** Semantic tokens for the whole document, encoded per the LSP spec. */
export function semanticTokens(project: ProjectIndex, file: FileDeclarations): number[] {
    const ctx = resolverFor(project, file);
    const spans: Span[] = [];

    // Identifier tokens that appear inside a type expression.
    const typeTokens = new Set<number>();
    walkAst(file.program, (node: AstNode) => {
        if (node.kind === "type") {
            for (const token of node.segmentTokens) typeTokens.add(token.start);
        }
    });

    const classifyIdentifier = (start: number, end: number): Span => {
        const declaration = file.byNameOffset.get(start);
        if (declaration) {
            return {
                start,
                end,
                type: typeOfDecl(declaration),
                modifiers: modifiersOfDecl(declaration, true),
            };
        }
        if (typeTokens.has(start)) {
            return { start, end, type: "type", modifiers: 0 };
        }
        const { symbol } = resolveAt(ctx, start);
        if (symbol?.kind === "module") {
            return { start, end, type: "namespace", modifiers: 0 };
        }
        const decl = symbol?.decl ?? symbol?.classInfo?.decl;
        if (decl) {
            return { start, end, type: typeOfDecl(decl), modifiers: modifiersOfDecl(decl, false) };
        }
        return { start, end, type: "variable", modifiers: 0 };
    };

    const tokenList = file.tokens;
    for (let index = 0; index < tokenList.length; index++) {
        const token = tokenList[index];
        if (token.kind === TokenKind.EndOfFile || token.end <= token.start) continue;
        const previous = index > 0 ? tokenList[index - 1] : undefined;
        switch (token.kind) {
            case TokenKind.Identifier:
                if (previous?.kind === TokenKind.At) {
                    // `@reactive` style attribute.
                    spans.push({ start: token.start, end: token.end, type: "decorator", modifiers: 0 });
                } else {
                    spans.push(classifyIdentifier(token.start, token.end));
                }
                break;
            case TokenKind.Comment:
                spans.push({ start: token.start, end: token.end, type: "comment", modifiers: 0 });
                break;
            case TokenKind.String:
            case TokenKind.Char:
            case TokenKind.InterpolatedString:
                spans.push({ start: token.start, end: token.end, type: "string", modifiers: 0 });
                break;
            case TokenKind.Number:
            case TokenKind.Float:
                spans.push({ start: token.start, end: token.end, type: "number", modifiers: 0 });
                break;
            case TokenKind.At:
                spans.push({ start: token.start, end: token.end, type: "decorator", modifiers: 0 });
                break;
            default:
                if (BUILTIN_TYPE_KEYWORDS.has(token.kind)) {
                    spans.push({
                        start: token.start,
                        end: token.end,
                        type: "type",
                        modifiers: MODIFIER.get("defaultLibrary")!,
                    });
                } else if (MODIFIER_KINDS.has(token.kind)) {
                    spans.push({ start: token.start, end: token.end, type: "modifier", modifiers: 0 });
                } else if (OPERATOR_KINDS.has(token.kind)) {
                    spans.push({ start: token.start, end: token.end, type: "operator", modifiers: 0 });
                } else if (isKeywordKind(token.kind)) {
                    spans.push({ start: token.start, end: token.end, type: "keyword", modifiers: 0 });
                }
                break;
        }
    }

    // Doc comments live in a separate list (the lexer strips trivia).
    for (const comment of file.comments) {
        spans.push({
            start: comment.start,
            end: comment.end,
            type: "comment",
            modifiers: comment.doc ? MODIFIER.get("documentation") ?? 0 : 0,
        });
    }

    spans.sort((a, b) => a.start - b.start || a.end - b.end);

    const data: number[] = [];
    let previousLine = 0;
    let previousCharacter = 0;
    let lastEnd = -1;

    /**
     * A semantic token must stay inside one line. Multi-line comments and
     * strings are therefore split per line: clients (Zed among them) add the
     * `length` to the start *offset*, so a length that includes line breaks
     * bleeds into the following lines and hidden CR/LF mismatches eat the
     * first token after every doc comment.
     */
    const emit = (start: number, end: number, type: number, modifiers: number): void => {
        const from = file.index.positionAt(start);
        const to = file.index.positionAt(end);
        for (let line = from.line; line <= to.line && line < file.index.lineCount; line++) {
            const contentLength = file.index.lineText(line).length;
            if (contentLength === 0) continue;
            const character = line === from.line ? from.character : 0;
            if (character >= contentLength) continue;
            const endCharacter = line === to.line ? Math.min(to.character, contentLength) : contentLength;
            const length = endCharacter - character;
            if (length <= 0) continue;
            const deltaLine = line - previousLine;
            const deltaCharacter = deltaLine === 0 ? character - previousCharacter : character;
            if (deltaCharacter < 0) continue;
            data.push(
                deltaLine,
                deltaCharacter,
                length,
                type,
                modifiers,
            );
            previousLine = line;
            previousCharacter = character;
        }
    };

    for (const span of spans) {
        if (span.start < lastEnd) continue; // avoid overlapping ranges
        lastEnd = span.end;
        emit(span.start, span.end, TYPE_INDEX.get(span.type) ?? 0, span.modifiers);
    }
    return data;
}

/**
 * Tokens that overlap `range`, encoded the same way as the full document
 * (`textDocument/semanticTokens/range`). The client only re-colours the visible
 * part, which keeps large files responsive.
 */
export function semanticTokensInRange(
    project: ProjectIndex,
    file: FileDeclarations,
    range: { start: { line: number; character: number }; end: { line: number; character: number } },
): number[] {
    const data = semanticTokens(project, file);
    const from = file.index.offsetAt(range.start.line, range.start.character);
    const to = file.index.offsetAt(range.end.line, range.end.character);

    const out: number[] = [];
    let line = 0;
    let character = 0;
    let previousLine = 0;
    let previousCharacter = 0;
    for (let index = 0; index < data.length; index += 5) {
        line += data[index];
        character = data[index] === 0 ? character + data[index + 1] : data[index + 1];
        const length = data[index + 2];
        const start = file.index.offsetAt(line, character);
        const end = start + length;
        // Tokens never cross a line, so a simple overlap test is enough.
        if (end <= from || start >= to) continue;
        const deltaLine = line - previousLine;
        out.push(deltaLine, deltaLine === 0 ? character - previousCharacter : character, length, data[index + 3], data[index + 4]);
        previousLine = line;
        previousCharacter = character;
    }
    return out;
}

const KEYWORD_KINDS = new Set<TokenKind>(KEYWORDS.values());
function isKeywordKind(kind: TokenKind): boolean {
    return KEYWORD_KINDS.has(kind);
}

/** Access/behaviour modifiers: their own token type so themes can style them. */
const MODIFIER_KINDS = new Set<TokenKind>([
    TokenKind.KwPublic,
    TokenKind.KwPrivate,
    TokenKind.KwProtected,
    TokenKind.KwStatic,
    TokenKind.KwOverride,
    TokenKind.KwAbstract,
    TokenKind.KwWeak,
    TokenKind.KwConst,
    TokenKind.KwExtern,
    TokenKind.KwFriend,
    TokenKind.KwModify,
    TokenKind.KwRef,
]);

/** Operators are coloured, punctuation is not. */
const OPERATOR_KINDS = new Set<TokenKind>([
    TokenKind.Plus,
    TokenKind.PlusPlus,
    TokenKind.PlusEqual,
    TokenKind.Sub,
    TokenKind.SubSub,
    TokenKind.SubEqual,
    TokenKind.Mul,
    TokenKind.MulEqual,
    TokenKind.Div,
    TokenKind.DivEqual,
    TokenKind.Mod,
    TokenKind.ModEqual,
    TokenKind.Less,
    TokenKind.Greater,
    TokenKind.LessEqual,
    TokenKind.GreaterEqual,
    TokenKind.EqualEqual,
    TokenKind.NotEqual,
    TokenKind.Amp,
    TokenKind.AmpAmp,
    TokenKind.Pipe,
    TokenKind.PipePipe,
    TokenKind.Caret,
    TokenKind.Tilde,
    TokenKind.Shl,
    TokenKind.Shr,
    TokenKind.Bang,
    TokenKind.Question,
    TokenKind.Equal,
    TokenKind.Arrow,
    TokenKind.ArrowRight,
    TokenKind.NullCoalescing,
]);

