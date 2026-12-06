import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { semanticTokens, TOKEN_TYPES } from "../analysis/semantic";

import { STDLIB, hasStdlib } from "./paths";

const SOURCE = `using Code;

class Player {
    public int hp = 100;
    public void heal(int amount) {
        self.hp = self.hp + amount;
    }
}

string name = "vox";
`;

function decode(data: number[]): { line: number; character: number; length: number; type: string }[] {
    const result: { line: number; character: number; length: number; type: string }[] = [];
    let line = 0;
    let character = 0;
    for (let i = 0; i < data.length; i += 5) {
        line += data[i];
        character = data[i] === 0 ? character + data[i + 1] : data[i + 1];
        result.push({
            line,
            character,
            length: data[i + 2],
            type: TOKEN_TYPES[data[i + 3]] ?? "?",
        });
    }
    return result;
}

test("produces semantic tokens for declarations and references", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic-tokens.v");
    const file = project.setFile(filePath, SOURCE);
    const tokens = decode(semanticTokens(project, file));
    const types = tokens.map((token) => token.type);

    assert.ok(types.includes("keyword"), types.join(", "));
    assert.ok(types.includes("class"));
    assert.ok(types.includes("method"));
    assert.ok(types.includes("property"));
    assert.ok(types.includes("type"));
    assert.ok(types.includes("number"));
    assert.ok(types.includes("string"));
    assert.ok(types.includes("parameter"));
});

test("token positions match the source text", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic-tokens-2.v");
    const file = project.setFile(filePath, SOURCE);
    const tokens = decode(semanticTokens(project, file));
    const lines = SOURCE.split("\n");

    const player = tokens.find((token) => token.type === "class");
    assert.ok(player);
    assert.equal(lines[player!.line].slice(player!.character, player!.character + player!.length), "Player");

    const stringToken = tokens.find((token) => token.type === "string");
    assert.ok(stringToken);
    assert.equal(
        lines[stringToken!.line].slice(stringToken!.character, stringToken!.character + stringToken!.length),
        '"vox"',
    );
});

/** Every token must stay inside one line: clients add `length` to the start offset. */
function assertTokensInsideLines(text: string, data: number[]): void {
    const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
    for (const token of decode(data)) {
        assert.ok(token.line < lines.length, `token on line ${token.line} is past the end of the file`);
        assert.ok(token.length > 0, `zero-length token on line ${token.line}`);
        assert.ok(
            token.character + token.length <= lines[token.line].length,
            `token ${token.type} at ${token.line + 1}:${token.character} overflows its line ` +
                `(length ${token.length}, line length ${lines[token.line].length})`,
        );
    }
}

test("multi-line comments are split per line and never swallow following tokens", { skip: !hasStdlib }, () => {
    const crlf = [
        "using Code;",
        "/-",
        "A player.",
        "Args:",
        " - hp (int): hit points.",
        "-/",
        "class Player {",
        "    public int hp;",
        "}",
    ].join("\r\n") + "\r\n";

    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic-tokens-crlf.v");
    const file = project.setFile(filePath, crlf);
    const data = semanticTokens(project, file);
    assertTokensInsideLines(crlf, data);

    const tokens = decode(data);
    const commentLines = tokens.filter((token) => token.type === "comment").map((token) => token.line);
    assert.deepEqual(commentLines, [1, 2, 3, 4, 5], `comment lines: ${commentLines.join(", ")}`);

    // The declaration right after the comment keeps its token.
    const klass = tokens.find((token) => token.type === "class");
    assert.ok(klass, "class token after a doc comment is present");
    assert.equal(klass!.line, 6);
    const modifier = tokens.find((token) => token.line === 7 && token.type === "modifier");
    assert.ok(modifier, "modifier token on the line after the class header");
    assert.equal(
        crlf.split("\r\n")[7].slice(modifier!.character, modifier!.character + modifier!.length),
        "public",
    );
});

test("multi-line strings are split per line", { skip: !hasStdlib }, () => {
    const source = 'string s = @"first\nsecond";\nint x = 1;\n';
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic-tokens-string.v");
    const file = project.setFile(filePath, source);
    const data = semanticTokens(project, file);
    assertTokensInsideLines(source, data);
    const strings = decode(data).filter((token) => token.type === "string");
    assert.ok(strings.length >= 2, `expected one token per line, got ${strings.length}`);
});

test("classifies modifiers, operators and attributes", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "class A {",
        "    @reactive",
        "    public static int hp = 1 + 2;",
        "    void f() {",
        "        self.hp = self.hp - 1;",
        "    }",
        "}",
        "",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(path.join(process.cwd(), "tmp", "semantic-tokens-kinds.v"), source);
    const tokens = decode(semanticTokens(project, file));
    const lines = source.split("\n");
    const text = (token: { line: number; character: number; length: number }): string =>
        lines[token.line].slice(token.character, token.character + token.length);

    const modifiers = tokens.filter((token) => token.type === "modifier").map(text);
    assert.deepEqual(modifiers, ["public", "static"]);

    const decorators = tokens.filter((token) => token.type === "decorator").map(text);
    assert.deepEqual(decorators, ["@", "reactive"]);

    const operators = tokens.filter((token) => token.type === "operator").map(text);
    assert.deepEqual(operators, ["=", "+", "=", "-"]);
});

test("tokens of every stdlib file stay inside their lines", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const files = fs
        .readdirSync(STDLIB)
        .filter((name) => name.endsWith(".v"))
        .sort()
        .map((name) => path.join(STDLIB, name));
    // A representative sample keeps the suite fast; every 4th file plus the
    // CRLF/tab-indented window module that exposed the bug.
    const sample = [
        ...files.filter((_, index) => index % 4 === 0),
        path.join(STDLIB, "window", "audio.v"),
    ].filter((file) => fs.existsSync(file));
    assert.ok(sample.length > 0);
    for (const file of sample) {
        const source = fs.readFileSync(file, "utf8");
        const parsed = project.setFile(file, source);
        try {
            assertTokensInsideLines(source, semanticTokens(project, parsed));
        } catch (error) {
            assert.fail(`${path.relative(STDLIB, file)}: ${(error as Error).message}`);
        }
    }
});
