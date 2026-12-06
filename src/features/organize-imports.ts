import { TextEdit } from "vscode-languageserver";
import { FileDeclarations } from "../index/declarations";
import { UsingDecl } from "../parser/ast";

/**
 * Collects `using` declarations into one sorted, duplicate-free block.
 *
 * Only the leading run of imports is touched, and the run must be contiguous
 * (one import per line, no blank lines or comments in between), so a commented
 * or grouped import section is left exactly as the author wrote it.
 *
 * The author's spelling is preserved (`using Code;` stays tight, `using
 * Code.*;` keeps its star); the canonical form is only used to detect
 * duplicates and to sort.
 */
export function organizeImports(file: FileDeclarations): TextEdit[] {
    const usings = [...file.using].sort((a, b) => a.start - b.start);
    if (usings.length === 0) return [];

    const run: UsingDecl[] = [usings[0]];
    for (let index = 1; index < usings.length; index++) {
        const previous = run[run.length - 1];
        const gap = file.text.slice(previous.end, usings[index].start);
        // A single line break plus blank space only; anything else (blank line,
        // comment, code) ends the block.
        if (!/^[ \t]*\r?\n[ \t]*$/.test(gap)) break;
        run.push(usings[index]);
    }

    const original = run.map((using) => file.text.slice(using.start, using.end).trim());
    const unique = new Map<string, string>();
    for (const using of run) {
        const key = importKey(using);
        if (!unique.has(key)) {
            unique.set(key, file.text.slice(using.start, using.end).trim());
        }
    }
    const sorted = [...unique.entries()].sort((a, b) => compareImports(a[0], b[0])).map((entry) => entry[1]);
    if (sorted.length === original.length && sorted.every((text, index) => text === original[index])) {
        return [];
    }

    const indent = leadingIndent(file.text, run[0].start);
    const separator = file.text.includes("\r\n") ? "\r\n" : "\n";
    const replacement = sorted.map((text) => indent + text).join(separator);
    return [
        {
            range: {
                start: file.index.positionAt(run[0].start),
                end: file.index.positionAt(run[run.length - 1].end),
            },
            newText: replacement,
        },
    ];
}

/**
 * Canonical text for one import, ignoring how it was spaced in the source.
 *
 * `using Code;` and `using Code.*;` import the same module, so both collapse to
 * the same key; the alias still distinguishes modules imported twice.
 */
export function renderUsing(using: UsingDecl): string {
    const segments = using.path.filter((segment) => segment !== "*");
    const path = segments.join(".");
    if (path.length === 0) return "";
    const alias = using.alias ? ` as ${using.alias}` : "";
    return `using ${path}${alias};`;
}

function importKey(using: UsingDecl): string {
    return renderUsing(using);
}

/** Flat imports (`using Code;`) first, then dotted ones, each alphabetically. */
function compareImports(a: string, b: string): number {
    const depth = (text: string): number => (text.match(/\./g) ?? []).length;
    const difference = depth(a) - depth(b);
    if (difference !== 0) return difference;
    return a.toLowerCase().localeCompare(b.toLowerCase());
}

function leadingIndent(text: string, offset: number): string {
    const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
    return /^[ \t]*/.exec(text.slice(lineStart, offset))?.[0] ?? "";
}
