import { FileDeclarations, DeclInfo, analyzeFile } from "../index/declarations";
import { ImportInfo, ProjectIndex } from "../index/project";
import { Token, TokenKind, BUILTIN_TYPE_KEYWORDS, KEYWORDS } from "../lexer/token";
import { CommentToken } from "../lexer/token";
import { lex } from "../lexer/lexer";
import { ResolverContext, resolverFor, resolveAt } from "./resolve";
import { isBuiltinMethod } from "./builtin-members";
import { AstNode, walkAst } from "../parser/ast";
import { DocLinkTarget, resolveDocLink } from "./doc-links";
import { docCodeRegions } from "./doc-markdown";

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
    "documentation",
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
    const typeTokens = typeTokenOffsets(file);

    const tokenList = file.tokens;
    for (let index = 0; index < tokenList.length; index++) {
        const span = syntaxTokenSpan(ctx, file, typeTokens, index);
        if (span) spans.push(span);
    }

    // Doc comments live in a separate list (the lexer strips trivia).
    for (const comment of file.comments) {
        if (comment.doc) {
            spans.push(...documentationSpans(ctx, comment));
            continue;
        }
        spans.push({
            start: comment.start,
            end: comment.end,
            type: "comment",
            modifiers: commentDocumentationModifier(comment),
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

function typeTokenOffsets(file: FileDeclarations): Set<number> {
    const result = new Set<number>();
    walkAst(file.program, (node: AstNode) => {
        if (node.kind === "type") {
            for (const token of node.segmentTokens) result.add(token.start);
        }
    });
    return result;
}

/** Classifies one token using the same rules as real Vox source. */
function syntaxTokenSpan(
    ctx: ResolverContext,
    file: FileDeclarations,
    typeTokens: Set<number>,
    index: number,
    punctuation = false,
): Span | undefined {
    const token = file.tokens[index];
    if (!token || token.kind === TokenKind.EndOfFile || token.end <= token.start) return undefined;
    const previous = index > 0 ? file.tokens[index - 1] : undefined;
    switch (token.kind) {
        case TokenKind.Identifier:
            if (previous?.kind === TokenKind.At) {
                // `@reactive` style attribute.
                return { start: token.start, end: token.end, type: "decorator", modifiers: 0 };
            }
            return classifyIdentifier(ctx, file, typeTokens, token.start, token.end);
        case TokenKind.Comment:
            return { start: token.start, end: token.end, type: "comment", modifiers: 0 };
        case TokenKind.String:
        case TokenKind.Char:
        case TokenKind.InterpolatedString:
            return { start: token.start, end: token.end, type: "string", modifiers: 0 };
        case TokenKind.Number:
        case TokenKind.Float:
            return { start: token.start, end: token.end, type: "number", modifiers: 0 };
        case TokenKind.At:
            return { start: token.start, end: token.end, type: "decorator", modifiers: 0 };
        default:
            if (punctuation && PUNCTUATION_BRACKETS.has(token.kind)) {
                return { start: token.start, end: token.end, type: "variable", modifiers: 0 };
            }
            if (punctuation && PUNCTUATION_DELIMITERS.has(token.kind)) {
                return { start: token.start, end: token.end, type: "variable", modifiers: 0 };
            }
            if (BUILTIN_TYPE_KEYWORDS.has(token.kind)) {
                return {
                    start: token.start,
                    end: token.end,
                    type: "type",
                    modifiers: MODIFIER.get("defaultLibrary")!,
                };
            }
            if (MODIFIER_KINDS.has(token.kind)) {
                return { start: token.start, end: token.end, type: "modifier", modifiers: 0 };
            }
            if (OPERATOR_KINDS.has(token.kind)) {
                return { start: token.start, end: token.end, type: "operator", modifiers: 0 };
            }
            if (isKeywordKind(token.kind)) {
                return { start: token.start, end: token.end, type: "keyword", modifiers: 0 };
            }
            return undefined;
    }
}

function classifyIdentifier(
    ctx: ResolverContext,
    file: FileDeclarations,
    typeTokens: Set<number>,
    start: number,
    end: number,
): Span {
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
    const { symbol, type } = resolveAt(ctx, start);
    if (symbol?.kind === "module") {
        return { start, end, type: "namespace", modifiers: 0 };
    }
    const decl = symbol?.decl ?? symbol?.classInfo?.decl;
    if (decl) {
        return { start, end, type: typeOfDecl(decl), modifiers: modifiersOfDecl(decl, false) };
    }
    if (type && isBuiltinMethod(type.typeName, ctx.file.text.slice(start, end))) {
        return { start, end, type: "method", modifiers: 0 };
    }
    return { start, end, type: "variable", modifiers: 0 };
}

/**
 * Splits a documentation comment into ordinary comment spans and code-colored
 * spans. Only colors are produced here; symbol resolution for hover lives in
 * `doc-links.ts` and is used solely to pick the matching semantic token type.
 */
function documentationSpans(ctx: ReturnType<typeof resolverFor>, comment: CommentToken): Span[] {
    const commentModifiers = MODIFIER.get("documentation") ?? 0;
    const text = ctx.file.text;
    const codeTokens: Span[] = [];

    for (const region of docCodeRegions(comment, text)) {
        if (region.kind === "fenced") {
            codeTokens.push(...fencedCodeSpans(ctx, region));
            continue;
        }
        const snippet = text.slice(region.start, region.end);
        const lexed = lex(snippet);
        const link = resolveDocLink(ctx, comment, region.start, region.end);

        for (let index = 0; index < lexed.tokens.length; index++) {
            const token = lexed.tokens[index];
            if (
                token.kind === TokenKind.EndOfFile ||
                token.kind === TokenKind.Comment ||
                token.end <= token.start
            ) {
                continue;
            }
            const start = region.start + token.start;
            const end = region.start + token.end;
            const step = link?.steps.find((item) => item.start === start && item.end === end);
            const mapped = (step && docTargetToken(step.target)) || lexicalDocToken(lexed.tokens, index);
            if (mapped) codeTokens.push({ start, end, ...mapped });
        }
    }

    codeTokens.sort((a, b) => a.start - b.start || a.end - b.end);
    // Color-only workarounds for Zed's default semantic styles: `modifier`
    // maps to `keyword.modifier` (unstyled in some themes inside comments),
    // and there is no standard punctuation token type. Use always-present
    // styles so a language-server restart is sufficient.
    for (const span of codeTokens) {
        if (span.type === "modifier") span.type = "keyword";
        else if (span.type === "punctuationBracket" || span.type === "punctuationDelimiter") {
            span.type = "variable";
        }
    }
    const result: Span[] = [];
    let cursor = comment.start;
    for (const span of codeTokens) {
        if (span.start < cursor) continue;
        if (span.start > cursor) {
            result.push({ start: cursor, end: span.start, type: "comment", modifiers: commentModifiers });
        }
        result.push(span);
        cursor = span.end;
    }
    if (cursor < comment.end) {
        result.push({ start: cursor, end: comment.end, type: "comment", modifiers: commentModifiers });
    }
    return result;
}

/**
 * Parses a fenced example as a throwaway Vox file and reuses the normal
 * resolver for its identifiers. The real file's declarations and imports are
 * available as a fallback, so examples can refer to the symbol they document.
 * This is color-only: the synthetic file never enters the project index.
 */
function fencedCodeSpans(ctx: ResolverContext, region: { start: number; end: number }): Span[] {
    const snippet = ctx.file.text.slice(region.start, region.end);
    const synthetic = analyzeFile(`${ctx.file.path}.doc-${region.start}.v`, snippet);

    const topLevel = new Map(synthetic.topLevel);
    for (const [name, declarations] of ctx.file.topLevel) {
        if (!topLevel.has(name)) topLevel.set(name, declarations);
    }
    const classes = new Map(synthetic.classes);
    for (const [name, info] of ctx.file.classes) {
        if (!classes.has(name)) classes.set(name, info);
    }
    const enums = new Map(synthetic.enums);
    for (const [name, info] of ctx.file.enums) {
        if (!enums.has(name)) enums.set(name, info);
    }
    const file: FileDeclarations = { ...synthetic, topLevel, classes, enums };

    const snippetImports = ctx.project.importsFor(synthetic);
    const imports: ImportInfo = {
        filePath: synthetic.path,
        modules: [...snippetImports.modules, ...ctx.imports.modules],
        aliasModules: new Map([
            ...snippetImports.aliasModules,
            ...ctx.imports.aliasModules,
        ]),
        flatModules: [...snippetImports.flatModules, ...ctx.imports.flatModules],
        errors: [],
    };
    const snippetCtx: ResolverContext = { project: ctx.project, file, imports };
    const typeTokens = typeTokenOffsets(file);
    const importPathTokens = new Set<number>();
    for (const using of synthetic.using) {
        for (const token of using.pathTokens) importPathTokens.add(token.start);
        if (using.aliasToken) importPathTokens.add(using.aliasToken.start);
    }
    const result: Span[] = [];
    for (let index = 0; index < file.tokens.length; index++) {
        const span = syntaxTokenSpan(snippetCtx, file, typeTokens, index, true);
        if (!span) continue;
        if (importPathTokens.has(span.start) && span.type === "variable") {
            span.type = "namespace";
            span.modifiers = 0;
        }
        result.push({
            ...span,
            start: span.start + region.start,
            end: span.end + region.start,
        });
    }
    // Comments inside the example are code comments, not part of the outer
    // documentation comment. Give ordinary ones the normal comment style.
    for (const comment of synthetic.comments) {
        result.push({
            start: region.start + comment.start,
            end: region.start + comment.end,
            type: "comment",
            modifiers: commentDocumentationModifier(comment),
        });
    }
    return result;
}

/** `///` is color-only documentation; `////` stays an ordinary comment. */
function commentDocumentationModifier(comment: CommentToken): number {
    const documentation =
        comment.doc ||
        (comment.style === "line" && /^\/\/\/(?!\/)/.test(comment.text));
    return documentation ? MODIFIER.get("documentation") ?? 0 : 0;
}

function docTargetToken(target: DocLinkTarget): { type: string; modifiers: number } | undefined {
    if (target.builtinType) {
        return { type: "type", modifiers: MODIFIER.get("defaultLibrary") ?? 0 };
    }
    if (target.builtinMethod) return { type: "method", modifiers: 0 };
    const symbol = target.symbol;
    if (!symbol) return undefined;
    if (symbol.kind === "module") return { type: "namespace", modifiers: 0 };
    const declaration = symbol.decl ?? symbol.classInfo?.decl;
    return declaration ? { type: typeOfDecl(declaration), modifiers: 0 } : undefined;
}

/** Syntax-only classification for code examples, which have no type context. */
function lexicalDocToken(tokens: Token[], index: number): { type: string; modifiers: number } | undefined {
    const token = tokens[index];
    const previous = index > 0 ? tokens[index - 1] : undefined;
    const next = tokens[index + 1];
    switch (token.kind) {
        case TokenKind.Identifier: {
            if (previous?.kind === TokenKind.At) return { type: "decorator", modifiers: 0 };
            const introduced = previous ? DOC_DECLARATION_TYPES.get(previous.kind) : undefined;
            if (introduced) return { type: introduced, modifiers: 0 };
            if (previous?.kind === TokenKind.Using || previous?.kind === TokenKind.KwFrom) {
                return { type: "namespace", modifiers: 0 };
            }
            if (inUsingClause(tokens, index)) return { type: "namespace", modifiers: 0 };
            if (next?.kind === TokenKind.LParen) {
                return { type: previous?.kind === TokenKind.Dot ? "method" : "function", modifiers: 0 };
            }
            if (previous?.kind === TokenKind.Dot) return { type: "property", modifiers: 0 };
            if (looksLikeTypeName(token.value)) return { type: "type", modifiers: 0 };
            return { type: "variable", modifiers: 0 };
        }
        case TokenKind.String:
        case TokenKind.Char:
        case TokenKind.InterpolatedString:
            return { type: "string", modifiers: 0 };
        case TokenKind.Number:
        case TokenKind.Float:
            return { type: "number", modifiers: 0 };
        case TokenKind.At:
            return { type: "decorator", modifiers: 0 };
        default:
            if (PUNCTUATION_BRACKETS.has(token.kind)) return { type: "variable", modifiers: 0 };
            if (PUNCTUATION_DELIMITERS.has(token.kind)) return { type: "variable", modifiers: 0 };
            if (BUILTIN_TYPE_KEYWORDS.has(token.kind)) {
                return { type: "type", modifiers: MODIFIER.get("defaultLibrary") ?? 0 };
            }
            if (MODIFIER_KINDS.has(token.kind)) return { type: "modifier", modifiers: 0 };
            if (OPERATOR_KINDS.has(token.kind)) return { type: "operator", modifiers: 0 };
            if (isKeywordKind(token.kind)) return { type: "keyword", modifiers: 0 };
            return undefined;
    }
}

const DOC_DECLARATION_TYPES = new Map<TokenKind, string>([
    [TokenKind.KwClass, "class"],
    [TokenKind.KwStruct, "struct"],
    [TokenKind.KwInterface, "interface"],
    [TokenKind.KwEnum, "enum"],
    [TokenKind.KwNamespace, "namespace"],
    [TokenKind.KwSignal, "event"],
    [TokenKind.KwTypename, "type"],
    [TokenKind.KwNew, "type"],
]);

function looksLikeTypeName(name: string): boolean {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name[0] !== name[0].toUpperCase()) return false;
    // All-caps names (`PI`, `MAX`) are constants more often than types; a
    // single-letter `T` is still a common type parameter.
    return name.length === 1 || name !== name.toUpperCase();
}

function inUsingClause(tokens: Token[], index: number): boolean {
    for (let cursor = index - 1; cursor >= 0; cursor--) {
        const kind = tokens[cursor].kind;
        if (kind === TokenKind.Using || kind === TokenKind.KwFrom) return true;
        if (
            kind === TokenKind.Semicolon ||
            kind === TokenKind.LBrace ||
            kind === TokenKind.RBrace
        ) {
            return false;
        }
    }
    return false;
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

/** Structural punctuation, colored only inside documentation code. */
const PUNCTUATION_BRACKETS = new Set<TokenKind>([
    TokenKind.LParen,
    TokenKind.RParen,
    TokenKind.LBrace,
    TokenKind.RBrace,
    TokenKind.LBracket,
    TokenKind.RBracket,
]);

const PUNCTUATION_DELIMITERS = new Set<TokenKind>([
    TokenKind.Comma,
    TokenKind.Semicolon,
    TokenKind.Dot,
    TokenKind.Colon,
]);
