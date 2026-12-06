import assert from "node:assert/strict";
import test from "node:test";
import { lex } from "../lexer/lexer";
import { TokenKind } from "../lexer/token";
import { LineIndex } from "../lexer/line-index";

test("lexes a basic program", () => {
    const src = `using Code;\n\nint a = 10;\nDebug.log(a); // hi\n`;
    const result = lex(src);
    const kinds = result.tokens.map((t) => t.kind);
    assert.deepEqual(kinds.slice(0, 6), [
        TokenKind.Using,
        TokenKind.Identifier,
        TokenKind.Semicolon,
        TokenKind.KwInt,
        TokenKind.Identifier,
        TokenKind.Equal,
    ]);
    assert.equal(result.comments.length, 1);
    assert.equal(result.comments[0].body, " hi");
    assert.equal(result.errors.length, 0);
});

test("handles numbers", () => {
    const { tokens } = lex("1 2.5 3e4 0xFF 0b1010 0o17 7f 1.5f");
    const numbers = tokens.filter((t) => t.kind === TokenKind.Number || t.kind === TokenKind.Float);
    assert.deepEqual(
        numbers.map((t) => [t.text, t.kind]),
        [
            ["1", TokenKind.Number],
            ["2.5", TokenKind.Float],
            ["3e4", TokenKind.Float],
            ["0xFF", TokenKind.Number],
            ["0b1010", TokenKind.Number],
            ["0o17", TokenKind.Number],
            ["7f", TokenKind.Float],
            ["1.5f", TokenKind.Float],
        ],
    );
});

test("handles strings, raw strings and escapes", () => {
    const src = String.raw`"a\nb" @"c""d" "e\"f"`;
    const { tokens } = lex(src);
    const strings = tokens.filter((t) => t.kind === TokenKind.String);
    assert.equal(strings[0].value, "a\nb");
    assert.equal(strings[1].value, 'c"d');
    assert.equal(strings[2].value, 'e"f');
});

test("handles interpolated strings with parts", () => {
    const src = String.raw`$"x = {x + 1}!"`;
    const { tokens } = lex(src);
    const tok = tokens[0];
    assert.equal(tok.kind, TokenKind.InterpolatedString);
    assert.ok(tok.parts);
    const parts = tok.parts!;
    assert.equal(parts.length, 3);
    assert.equal(parts[0].kind, "text");
    assert.equal(parts[0].text, "x = ");
    assert.equal(parts[1].kind, "expr");
    assert.equal(parts[1].text, "x + 1");
    assert.equal(parts[2].text, "!");
});

test("handles comments including doc comments", () => {
    const src = `/- doc\ncomment -/\n// line\n/* block */\nint x;`;
    const { comments, tokens } = lex(src);
    assert.equal(comments.length, 3);
    assert.equal(comments[0].doc, true);
    assert.equal(comments[0].body, " doc\ncomment ");
    assert.equal(comments[1].style, "line");
    assert.equal(comments[2].doc, false);
    assert.equal(tokens[tokens.length - 1].kind, TokenKind.EndOfFile);
});

test("never throws on malformed input", () => {
    const cases = [
        '"unterminated',
        "'x",
        "/* open",
        "/- open",
        "$" + '"a {b"',
        "int x = 'y;",
        "#@",
    ];
    for (const src of cases) {
        const result = lex(src);
        assert.ok(result.tokens.length > 0, src);
    }
    const bad = lex('"unterminated');
    assert.ok(bad.errors.length > 0);
    assert.equal(bad.unterminated, true);
});

test("line index maps offsets", () => {
    const text = "ab\ncd\r\nef";
    const index = new LineIndex(text);
    assert.deepEqual(index.positionAt(0), { line: 0, character: 0 });
    assert.deepEqual(index.positionAt(3), { line: 1, character: 0 });
    assert.deepEqual(index.positionAt(7), { line: 2, character: 0 });
    assert.equal(index.offsetAt(1, 1), 4);
    assert.equal(index.lineText(1), "cd");
});
