import { Diagnostic, DiagnosticSeverity, Range } from "vscode-languageserver";
import { LineIndex } from "../lexer/line-index";
import { LexError } from "../lexer/token";
import { ParseError } from "../parser/parser";

export function toRange(index: LineIndex, start: number, end: number): Range {
    const from = index.positionAt(start);
    const to = index.positionAt(end);
    return {
        start: { line: from.line, character: from.character },
        end: { line: to.line, character: to.character },
    };
}

function makeDiagnostic(
    index: LineIndex,
    error: { message: string; start: number; end: number },
    severity: DiagnosticSeverity = DiagnosticSeverity.Error,
): Diagnostic {
    return {
        severity,
        range: toRange(index, error.start, error.end),
        message: error.message,
        source: "vox",
    };
}

/** Converts lexer + parser errors into LSP diagnostics. */
export function buildDiagnostics(
    lexErrors: readonly LexError[],
    parseErrors: readonly ParseError[],
    index: LineIndex,
): Diagnostic[] {
    return [
        ...lexErrors.map((error) => makeDiagnostic(index, error)),
        ...parseErrors.map((error) => makeDiagnostic(index, error)),
    ];
}
