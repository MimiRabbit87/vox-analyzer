/** Maps between UTF-16 offsets and 0-based line/character positions. */
export class LineIndex {
    readonly lineStarts: number[];

    constructor(readonly text: string) {
        const starts: number[] = [0];
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            if (ch === 10 /* \n */) {
                starts.push(i + 1);
            } else if (ch === 13 /* \r */) {
                if (text.charCodeAt(i + 1) !== 10) starts.push(i + 1);
            }
        }
        this.lineStarts = starts;
    }

    get lineCount(): number {
        return this.lineStarts.length;
    }

    /** 0-based line and character for an offset. */
    positionAt(offset: number): { line: number; character: number } {
        const clamped = Math.max(0, Math.min(offset, this.text.length));
        let lo = 0;
        let hi = this.lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.lineStarts[mid] <= clamped) lo = mid;
            else hi = mid - 1;
        }
        return { line: lo, character: clamped - this.lineStarts[lo] };
    }

    /** Offset for a 0-based line/character position (clamped to the line). */
    offsetAt(line: number, character: number): number {
        if (line < 0) return 0;
        if (line >= this.lineStarts.length) return this.text.length;
        const start = this.lineStarts[line];
        const end =
            line + 1 < this.lineStarts.length ? this.lineStarts[line + 1] : this.text.length;
        let result = start + Math.max(0, character);
        if (result > end) result = end;
        return Math.min(result, this.text.length);
    }

    /** Text of a line without its line break. */
    lineText(line: number): string {
        if (line < 0 || line >= this.lineStarts.length) return "";
        const start = this.lineStarts[line];
        let end =
            line + 1 < this.lineStarts.length ? this.lineStarts[line + 1] : this.text.length;
        while (end > start) {
            const ch = this.text.charCodeAt(end - 1);
            if (ch === 10 || ch === 13) end--;
            else break;
        }
        return this.text.slice(start, end);
    }
}
