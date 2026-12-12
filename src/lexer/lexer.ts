import {
    CommentToken,
    KEYWORDS,
    LexError,
    LexResult,
    StringPart,
    Token,
    TokenKind,
} from "./token";

const enum CharCode {
    Tab = 9,
    LineFeed = 10,
    CarriageReturn = 13,
    Space = 32,
    Bang = 33,
    DoubleQuote = 34,
    Dollar = 36,
    Percent = 37,
    Amp = 38,
    SingleQuote = 39,
    LParen = 40,
    RParen = 41,
    Star = 42,
    Plus = 43,
    Comma = 44,
    Minus = 45,
    Dot = 46,
    Slash = 47,
    Zero = 48,
    Nine = 57,
    Colon = 58,
    Semicolon = 59,
    Less = 60,
    Equal = 61,
    Greater = 62,
    Question = 63,
    At = 64,
    UpperA = 65,
    UpperF = 70,
    UpperZ = 90,
    LBracket = 91,
    Backslash = 92,
    RBracket = 93,
    Caret = 94,
    Underscore = 95,
    Backtick = 96,
    LowerA = 97,
    LowerB = 98,
    LowerE = 101,
    LowerF = 102,
    LowerO = 111,
    LowerX = 120,
    LowerZ = 122,
    LBrace = 123,
    Pipe = 124,
    RBrace = 125,
    Tilde = 126,
}

function isDigit(ch: number): boolean {
    return ch >= CharCode.Zero && ch <= CharCode.Nine;
}

function isHexDigit(ch: number): boolean {
    return (
        isDigit(ch) ||
        (ch >= CharCode.UpperA && ch <= CharCode.UpperF) ||
        (ch >= CharCode.LowerA && ch <= CharCode.LowerF)
    );
}

function isIdentifierStart(ch: number): boolean {
    return (
        (ch >= CharCode.UpperA && ch <= CharCode.UpperZ) ||
        (ch >= CharCode.LowerA && ch <= CharCode.LowerZ) ||
        ch === CharCode.Underscore
    );
}

function isIdentifierPart(ch: number): boolean {
    return isIdentifierStart(ch) || isDigit(ch);
}

/** Decodes one escape sequence at `text[pos] === '\\'`; returns decoded text and next pos. */
function decodeEscape(text: string, pos: number): { value: string; next: number } {
    const c = text[pos + 1];
    switch (c) {
        case "n":
            return { value: "\n", next: pos + 2 };
        case "t":
            return { value: "\t", next: pos + 2 };
        case "r":
            return { value: "\r", next: pos + 2 };
        case "a":
            return { value: "\x07", next: pos + 2 };
        case "b":
            return { value: "\b", next: pos + 2 };
        case "f":
            return { value: "\f", next: pos + 2 };
        case "v":
            return { value: "\v", next: pos + 2 };
        case "0":
            return { value: "\0", next: pos + 2 };
        case "\\":
            return { value: "\\", next: pos + 2 };
        case '"':
            return { value: '"', next: pos + 2 };
        case "'":
            return { value: "'", next: pos + 2 };
        case "x": {
            let p = pos + 2;
            let value = 0;
            let digits = 0;
            while (p < text.length && isHexDigit(text.charCodeAt(p))) {
                const h = text.charCodeAt(p);
                const d =
                    h <= CharCode.Nine
                        ? h - CharCode.Zero
                        : h >= CharCode.LowerA
                          ? h - CharCode.LowerA + 10
                          : h - CharCode.UpperA + 10;
                value = value * 16 + d;
                p++;
                digits++;
            }
            if (digits === 0) return { value: "x", next: pos + 2 };
            return { value: String.fromCharCode(value & 0xff), next: p };
        }
        default:
            // Unknown escapes keep the escaped character (compiler behaviour).
            return { value: c ?? "", next: pos + (c === undefined ? 1 : 2) };
    }
}

/**
 * Error tolerant lexer for Vox. Never throws: malformed input yields `Error`
 * tokens and entries in `errors`, so the language server can keep working
 * while the user is typing.
 */
export function lex(text: string): LexResult {
    const tokens: Token[] = [];
    const comments: CommentToken[] = [];
    const errors: LexError[] = [];
    let pos = 0;
    let unterminatedFile = false;

    const pushError = (message: string, start: number, end: number) => {
        errors.push({ message, start, end });
    };

    const skipTrivia = () => {
        while (pos < text.length) {
            const ch = text.charCodeAt(pos);
            if (
                ch === CharCode.Space ||
                ch === CharCode.Tab ||
                ch === CharCode.LineFeed ||
                ch === CharCode.CarriageReturn ||
                ch === 0xfeff /* UTF-8 BOM */
            ) {
                pos++;
                continue;
            }
            if (ch !== CharCode.Slash) break;
            const next = text.charCodeAt(pos + 1);
            if (next === CharCode.Slash) {
                const start = pos;
                pos += 2;
                while (pos < text.length && text.charCodeAt(pos) !== CharCode.LineFeed) pos++;
                // The `\r` of a CRLF line ending is whitespace, not comment text.
                let end = pos;
                if (end > start && text.charCodeAt(end - 1) === CharCode.CarriageReturn) end--;
                const raw = text.slice(start, end);
                comments.push(makeComment(raw, start, end, "line", raw.slice(2), false));
                continue;
            }
            if (next === CharCode.Star) {
                const start = pos;
                pos += 2;
                while (
                    pos + 1 < text.length &&
                    !(text.charCodeAt(pos) === CharCode.Star && text.charCodeAt(pos + 1) === CharCode.Slash)
                ) {
                    pos++;
                }
                if (pos + 1 < text.length) {
                    pos += 2;
                    const raw = text.slice(start, pos);
                    comments.push(makeComment(raw, start, pos, "block", raw.slice(2, -2), false));
                } else {
                    pos = text.length;
                    unterminatedFile = true;
                    const raw = text.slice(start, pos);
                    comments.push(makeComment(raw, start, pos, "block", raw.slice(2), false));
                    pushError("unterminated block comment, add closing '*/' here", start, start + 2);
                }
                continue;
            }
            if (next === CharCode.Minus) {
                const start = pos;
                pos += 2;
                while (
                    pos + 1 < text.length &&
                    !(text.charCodeAt(pos) === CharCode.Minus && text.charCodeAt(pos + 1) === CharCode.Slash)
                ) {
                    pos++;
                }
                if (pos + 1 < text.length) {
                    pos += 2;
                    const raw = text.slice(start, pos);
                    comments.push(makeComment(raw, start, pos, "block", raw.slice(2, -2), true));
                } else {
                    pos = text.length;
                    unterminatedFile = true;
                    const raw = text.slice(start, pos);
                    comments.push(makeComment(raw, start, pos, "block", raw.slice(2), true));
                    pushError("unterminated doc comment, add closing '-/' here", start, start + 2);
                }
                continue;
            }
            break;
        }
    };

    const makeComment = (
        raw: string,
        start: number,
        end: number,
        style: "line" | "block",
        body: string,
        doc: boolean,
    ): CommentToken => ({
        kind: TokenKind.Comment,
        text: raw,
        value: body,
        start,
        end,
        style,
        body,
        doc,
    });

    const makeToken = (kind: TokenKind, start: number, end: number, value?: string): Token => ({
        kind,
        text: text.slice(start, end),
        value: value ?? text.slice(start, end),
        start,
        end,
    });

    /** `@"..."`: raw string, no escapes, `""` denotes a literal quote. */
    const scanRawString = () => {
        const start = pos;
        pos += 2;
        let value = "";
        let closed = false;
        while (pos < text.length) {
            const c = text.charCodeAt(pos);
            if (c === CharCode.DoubleQuote) {
                if (text.charCodeAt(pos + 1) === CharCode.DoubleQuote) {
                    value += '"';
                    pos += 2;
                    continue;
                }
                pos++;
                closed = true;
                break;
            }
            value += text[pos];
            pos++;
        }
        const token = makeToken(TokenKind.String, start, pos, value);
        token.unterminated = !closed;
        if (!closed) {
            unterminatedFile = true;
            pushError('unterminated raw string, add closing \'"\' here', start, start + 1);
        }
        tokens.push(token);
    };

    const scanInterpolated = (prefixLength: number, isRaw: boolean) => {
        const start = pos;
        pos += prefixLength; // `$"` or `$@"` / `@$"`
        const parts: StringPart[] = [];
        let literal = "";
        let literalStart = pos;
        let closed = false;

        const flushLiteral = (end: number) => {
            parts.push({ kind: "text", text: literal, start: literalStart, end });
            literal = "";
            literalStart = end;
        };

        while (pos < text.length) {
            const ch = text.charCodeAt(pos);
            if (!isRaw && ch === CharCode.Backslash && pos + 1 < text.length) {
                const { value, next } = decodeEscape(text, pos);
                literal += value;
                pos = next;
                continue;
            }
            if (ch === CharCode.DoubleQuote) {
                if (isRaw && text.charCodeAt(pos + 1) === CharCode.DoubleQuote) {
                    literal += '"';
                    pos += 2;
                    continue;
                }
                pos++;
                closed = true;
                break;
            }
            if (ch === CharCode.LBrace) {
                if (text.charCodeAt(pos + 1) === CharCode.LBrace) {
                    literal += "{";
                    pos += 2;
                    continue;
                }
                flushLiteral(pos);
                const exprStart = pos + 1;
                let depth = 1;
                pos++;
                while (pos < text.length && depth > 0) {
                    const c = text.charCodeAt(pos);
                    if (c === CharCode.LBrace) depth++;
                    else if (c === CharCode.RBrace) {
                        depth--;
                        if (depth === 0) break;
                    }
                    pos++;
                }
                if (depth !== 0) {
                    pushError("unterminated '{' in interpolated string, add closing '}' here", start, start + prefixLength);
                }
                parts.push({ kind: "expr", text: text.slice(exprStart, pos), start: exprStart, end: pos });
                if (pos < text.length) pos++; // consume `}`
                literalStart = pos;
                continue;
            }
            if (ch === CharCode.RBrace) {
                if (text.charCodeAt(pos + 1) === CharCode.RBrace) {
                    literal += "}";
                    pos += 2;
                    continue;
                }
                literal += "}";
                pos++;
                continue;
            }
            literal += text[pos];
            pos++;
        }
        flushLiteral(pos);

        if (!closed) {
            unterminatedFile = true;
            pushError('unterminated string, add closing \'"\' here', start, start + prefixLength);
        }
        const token = makeToken(
            TokenKind.InterpolatedString,
            start,
            pos,
            parts.map((p) => (p.kind === "text" ? p.text : "{...}")).join(""),
        );
        token.parts = parts;
        token.unterminated = !closed;
        tokens.push(token);
    };

    while (true) {
        skipTrivia();
        if (pos >= text.length) break;

        const start = pos;
        const ch = text.charCodeAt(pos);

        // ---- numbers ----
        if (isDigit(ch)) {
            let isFloat = false;
            if (ch === CharCode.Zero && pos + 1 < text.length) {
                const marker = text.charCodeAt(pos + 1);
                if (marker === CharCode.LowerX || marker === 88 /* X */) {
                    pos += 2;
                    while (pos < text.length && isHexDigit(text.charCodeAt(pos))) pos++;
                    tokens.push(makeToken(TokenKind.Number, start, pos));
                    continue;
                }
                if (marker === CharCode.LowerB || marker === 66 /* B */) {
                    pos += 2;
                    while (pos < text.length) {
                        const c = text.charCodeAt(pos);
                        if (c === 48 || c === 49) pos++;
                        else break;
                    }
                    tokens.push(makeToken(TokenKind.Number, start, pos));
                    continue;
                }
                if (marker === CharCode.LowerO || marker === 79 /* O */) {
                    pos += 2;
                    while (pos < text.length) {
                        const c = text.charCodeAt(pos);
                        if (c >= 48 && c <= 55) pos++;
                        else break;
                    }
                    tokens.push(makeToken(TokenKind.Number, start, pos));
                    continue;
                }
            }
            while (pos < text.length && isDigit(text.charCodeAt(pos))) pos++;
            if (
                pos + 1 < text.length &&
                text.charCodeAt(pos) === CharCode.Dot &&
                isDigit(text.charCodeAt(pos + 1))
            ) {
                isFloat = true;
                pos++;
                while (pos < text.length && isDigit(text.charCodeAt(pos))) pos++;
            }
            if (pos < text.length) {
                const e = text.charCodeAt(pos);
                if (e === CharCode.LowerE || e === 69 /* E */) {
                    const save = pos;
                    let p = pos + 1;
                    if (p < text.length) {
                        const sign = text.charCodeAt(p);
                        if (sign === CharCode.Plus || sign === CharCode.Minus) p++;
                    }
                    if (p < text.length && isDigit(text.charCodeAt(p))) {
                        while (p < text.length && isDigit(text.charCodeAt(p))) p++;
                        isFloat = true;
                        pos = p;
                    } else {
                        pos = save;
                    }
                }
            }
            let hasSuffix = false;
            if (pos < text.length) {
                const s = text.charCodeAt(pos);
                if (s === CharCode.LowerF || s === 70 /* F */) {
                    hasSuffix = true;
                    pos++;
                }
            }
            tokens.push(makeToken(isFloat || hasSuffix ? TokenKind.Float : TokenKind.Number, start, pos));
            continue;
        }

        // ---- identifiers / keywords ----
        if (isIdentifierStart(ch)) {
            pos++;
            while (pos < text.length && isIdentifierPart(text.charCodeAt(pos))) pos++;
            const word = text.slice(start, pos);
            const keyword = KEYWORDS.get(word);
            tokens.push(makeToken(keyword ?? TokenKind.Identifier, start, pos, word));
            continue;
        }

        // ---- string prefixes: $"...", @"...", $@"...", @$"..." ----
        if (ch === CharCode.Dollar || ch === CharCode.At) {
            const next = pos + 1 < text.length ? text.charCodeAt(pos + 1) : -1;
            if ((ch === CharCode.Dollar && next === CharCode.At) || (ch === CharCode.At && next === CharCode.Dollar)) {
                if (pos + 2 < text.length && text.charCodeAt(pos + 2) === CharCode.DoubleQuote) {
                    scanInterpolated(3, true);
                    continue;
                }
            }
            if (ch === CharCode.At && next === CharCode.DoubleQuote) {
                scanRawString();
                continue;
            }
            if (ch === CharCode.Dollar && next === CharCode.DoubleQuote) {
                scanInterpolated(2, false);
                continue;
            }
        }

        // ---- plain string ----
        if (ch === CharCode.DoubleQuote) {
            pos++;
            let value = "";
            let closed = false;
            while (pos < text.length) {
                const c = text.charCodeAt(pos);
                if (c === CharCode.DoubleQuote) {
                    pos++;
                    closed = true;
                    break;
                }
                if (c === CharCode.Backslash && pos + 1 < text.length) {
                    const { value: decoded, next } = decodeEscape(text, pos);
                    value += decoded;
                    pos = next;
                    continue;
                }
                value += text[pos];
                pos++;
            }
            const token = makeToken(TokenKind.String, start, pos, value);
            token.unterminated = !closed;
            if (!closed) {
                unterminatedFile = true;
                pushError('unterminated string, add closing \'"\' here', start, start + 1);
            }
            tokens.push(token);
            continue;
        }

        // ---- char literal ----
        if (ch === CharCode.SingleQuote) {
            pos++;
            let value = "";
            let closed = false;
            while (pos < text.length) {
                const c = text.charCodeAt(pos);
                if (c === CharCode.SingleQuote) {
                    pos++;
                    closed = true;
                    break;
                }
                if (c === CharCode.Backslash && pos + 1 < text.length) {
                    const { value: decoded, next } = decodeEscape(text, pos);
                    value += decoded;
                    pos = next;
                    continue;
                }
                value += text[pos];
                pos++;
            }
            const token = makeToken(TokenKind.Char, start, pos, value);
            token.unterminated = !closed;
            if (!closed) {
                unterminatedFile = true;
                pushError("unterminated char literal, add closing \"'\" here", start, start + 1);
            }
            tokens.push(token);
            continue;
        }

        // ---- multi-character operators ----
        if (pos + 1 < text.length) {
            const nxt = text.charCodeAt(pos + 1);
            const two = text.slice(pos, pos + 2);
            const twoChar: Record<string, TokenKind> = {
                "++": TokenKind.PlusPlus,
                "+=": TokenKind.PlusEqual,
                "--": TokenKind.SubSub,
                "-=": TokenKind.SubEqual,
                "*=": TokenKind.MulEqual,
                "/=": TokenKind.DivEqual,
                "%=": TokenKind.ModEqual,
                "<=": TokenKind.LessEqual,
                ">=": TokenKind.GreaterEqual,
                "==": TokenKind.EqualEqual,
                "=>": TokenKind.Arrow,
                "->": TokenKind.ArrowRight,
                "!=": TokenKind.NotEqual,
                "<<": TokenKind.Shl,
                ">>": TokenKind.Shr,
                "??": TokenKind.NullCoalescing,
                "&&": TokenKind.AmpAmp,
                "||": TokenKind.PipePipe,
            };
            const kind = twoChar[two];
            if (kind !== undefined) {
                pos += 2;
                tokens.push(makeToken(kind, start, pos));
                continue;
            }
            void nxt;
        }

        // ---- single character tokens ----
        let single: TokenKind | undefined;
        switch (ch) {
            case CharCode.Plus:
                single = TokenKind.Plus;
                break;
            case CharCode.Minus:
                single = TokenKind.Sub;
                break;
            case CharCode.Star:
                single = TokenKind.Mul;
                break;
            case CharCode.Slash:
                single = TokenKind.Div;
                break;
            case CharCode.Percent:
                single = TokenKind.Mod;
                break;
            case CharCode.Less:
                single = TokenKind.Less;
                break;
            case CharCode.Greater:
                single = TokenKind.Greater;
                break;
            case CharCode.Amp:
                single = TokenKind.Amp;
                break;
            case CharCode.Bang:
                single = TokenKind.Bang;
                break;
            case CharCode.Pipe:
                single = TokenKind.Pipe;
                break;
            case CharCode.Caret:
                single = TokenKind.Caret;
                break;
            case CharCode.Tilde:
                single = TokenKind.Tilde;
                break;
            case CharCode.Question:
                single = TokenKind.Question;
                break;
            case CharCode.At:
                single = TokenKind.At;
                break;
            case CharCode.LParen:
                single = TokenKind.LParen;
                break;
            case CharCode.RParen:
                single = TokenKind.RParen;
                break;
            case CharCode.LBrace:
                single = TokenKind.LBrace;
                break;
            case CharCode.RBrace:
                single = TokenKind.RBrace;
                break;
            case CharCode.LBracket:
                single = TokenKind.LBracket;
                break;
            case CharCode.RBracket:
                single = TokenKind.RBracket;
                break;
            case CharCode.Equal:
                single = TokenKind.Equal;
                break;
            case CharCode.Semicolon:
                single = TokenKind.Semicolon;
                break;
            case CharCode.Comma:
                single = TokenKind.Comma;
                break;
            case CharCode.Dot:
                single = TokenKind.Dot;
                break;
            case CharCode.Colon:
                single = TokenKind.Colon;
                break;
            default:
                break;
        }

        if (single !== undefined) {
            pos++;
            tokens.push(makeToken(single, start, pos));
            continue;
        }

        // ---- unknown character ----
        pos++;
        const token = makeToken(TokenKind.Error, start, pos);
        tokens.push(token);
        pushError(`name '${text.slice(start, pos)}' is not defined`, start, pos);
    }

    tokens.push(makeToken(TokenKind.EndOfFile, text.length, text.length, ""));
    return { tokens, comments, errors, unterminated: unterminatedFile };
}
