import { TextDocument } from "vscode-languageserver-textdocument";
import { LineIndex } from "../lexer/line-index";
import { lex } from "../lexer/lexer";
import { CommentToken, LexError, Token } from "../lexer/token";
import { parse, ParseError } from "../parser/parser";
import { Program } from "../parser/ast";

export interface AnalysisResult {
    document: TextDocument;
    index: LineIndex;
    tokens: Token[];
    comments: CommentToken[];
    program: Program;
    lexErrors: LexError[];
    parseErrors: ParseError[];
}

const cache = new Map<string, { version: number; result: AnalysisResult }>();

/**
 * Lexes and parses a document, caching by version. A language server
 * re-analyzes on every keystroke, so keeping one cheaply-invalidated entry per
 * URI matters.
 */
export function analyzeDocument(document: TextDocument): AnalysisResult {
    const cached = cache.get(document.uri);
    if (cached && cached.version === document.version) return cached.result;

    const text = document.getText();
    const index = new LineIndex(text);
    const lexed = lex(text);
    const parsed = parse(text, lexed.tokens, lexed.comments);
    const result: AnalysisResult = {
        document,
        index,
        tokens: lexed.tokens,
        comments: lexed.comments,
        program: parsed.program,
        lexErrors: lexed.errors,
        parseErrors: parsed.errors,
    };
    cache.set(document.uri, { version: document.version, result });
    return result;
}

export function invalidateDocument(uri: string): void {
    cache.delete(uri);
}

export function clearAnalysisCache(): void {
    cache.clear();
}
