import { CommentToken } from "../lexer/token";

/**
 * A piece of Vox code inside a documentation comment.
 *
 * `kind` distinguishes fenced blocks from bracketed inline links
 * (`[`name`]`). Offsets are absolute offsets into the file. Delimiters
 * (fences, brackets, backticks and the info string) are not included.
 */
export interface DocCodeRegion {
    kind: "fenced" | "link";
    start: number;
    end: number;
}

const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Finds code regions in a `/- ... -/` documentation comment.
 *
 * Fences support both ` ```vox ` and untagged blocks, including the usual
 * newline between the opening fence and the first code line. Other language
 * tags are left as ordinary comment text. Inline regions are restricted to
 * Rust-style bracketed links (`[`name`]`); plain backtick spans are untouched.
 */
export function docCodeRegions(comment: CommentToken, text: string): DocCodeRegion[] {
    if (!comment.doc) return [];
    const bodyStart = comment.start + 2;
    const closed = comment.end >= bodyStart + 2 && text.slice(comment.end - 2, comment.end) === "-/";
    const bodyEnd = closed ? comment.end - 2 : comment.end;
    const regions: DocCodeRegion[] = [];

    let fence: { char: string; length: number; contentStart: number; vox: boolean } | undefined;
    let lineStart = bodyStart;
    while (lineStart < bodyEnd) {
        let next = text.indexOf("\n", lineStart);
        if (next < 0 || next > bodyEnd) next = bodyEnd;
        let lineEnd = next;
        if (lineEnd > lineStart && text[lineEnd - 1] === "\r") lineEnd--;
        const line = text.slice(lineStart, lineEnd);
        const nextLine = next >= bodyEnd ? bodyEnd : next + 1;

        if (fence) {
            const closing = CLOSING_FENCE.exec(line);
            if (
                closing &&
                closing[1][0] === fence.char &&
                closing[1].length >= fence.length
            ) {
                if (fence.vox && fence.contentStart < lineStart) {
                    regions.push({ kind: "fenced", start: fence.contentStart, end: lineStart });
                }
                fence = undefined;
                lineStart = nextLine;
                continue;
            }
            lineStart = nextLine;
            continue;
        }

        const opening = FENCE.exec(line);
        if (opening) {
            const language = (opening[2].trim().split(/\s+/)[0] ?? "").toLowerCase();
            fence = {
                char: opening[1][0],
                length: opening[1].length,
                contentStart: nextLine,
                vox: language === "" || language === "vox" || language === "voxs",
            };
            lineStart = nextLine;
            continue;
        }

        regions.push(...inlineLinks(text, lineStart, lineEnd));
        lineStart = nextLine;
    }

    if (fence?.vox && fence.contentStart < bodyEnd) {
        regions.push({ kind: "fenced", start: fence.contentStart, end: bodyEnd });
    }
    return regions;
}

/** Backtick spans immediately wrapped in brackets: [`name`]. */
function inlineLinks(text: string, lineStart: number, lineEnd: number): DocCodeRegion[] {
    const line = text.slice(lineStart, lineEnd);
    const result: DocCodeRegion[] = [];
    let index = 0;
    while (index < line.length) {
        if (line[index] !== "`") {
            index++;
            continue;
        }
        const runStart = index;
        while (index < line.length && line[index] === "`") index++;
        const runLength = index - runStart;

        let search = index;
        let closeStart = -1;
        while (search < line.length) {
            if (line[search] !== "`") {
                search++;
                continue;
            }
            const candidate = search;
            while (search < line.length && line[search] === "`") search++;
            if (search - candidate === runLength) {
                closeStart = candidate;
                break;
            }
        }
        if (closeStart < 0) continue;
        const contentStart = runStart + runLength;
        const contentEnd = closeStart;
        const closeEnd = closeStart + runLength;
        if (contentEnd > contentStart && line[runStart - 1] === "[" && line[closeEnd] === "]") {
            result.push({
                kind: "link",
                start: lineStart + contentStart,
                end: lineStart + contentEnd,
            });
        }
        index = closeEnd;
    }
    return result;
}
