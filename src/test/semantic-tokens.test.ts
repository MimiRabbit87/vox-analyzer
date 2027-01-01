import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { semanticTokens, TOKEN_MODIFIERS, TOKEN_TYPES } from "../analysis/semantic";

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

function decode(
    data: number[],
): { line: number; character: number; length: number; type: string; modifiers: number }[] {
    const result: { line: number; character: number; length: number; type: string; modifiers: number }[] = [];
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
            modifiers: data[i + 4],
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

test("colors members of a generic class instance", { skip: !hasStdlib }, () => {
    const source = `using Code;
template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    private Compare _compare;
    self _init_(Compare compare) { self._compare = compare; }
    Heap<T, Compare> from_list(Compare compare, List<T> l) {
        Heap<T, Compare> heap = Heap<T, Compare>(compare);
        heap._inner = l;
        return heap;
    }
}
`;
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic-tokens-generic.v");
    const file = project.setFile(filePath, source);
    const tokens = decode(semanticTokens(project, file));
    const lines = source.split("\n");
    const line = lines.findIndex((text) => text.includes("heap._inner = l;"));
    assert.ok(line >= 0);
    const character = lines[line].indexOf("_inner");
    assert.ok(
        tokens.some(
            (token) =>
                token.line === line &&
                token.character === character &&
                token.length === "_inner".length &&
                token.type === "property",
        ),
        JSON.stringify(tokens.filter((token) => token.line === line)),
    );
});

test("colors built-in List methods", { skip: !hasStdlib }, () => {
    const source = `using Code;
template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    public void f() {
        self._inner.add(1);
    }
}
`;
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic-tokens-builtin.v");
    const file = project.setFile(filePath, source);
    const tokens = decode(semanticTokens(project, file));
    const lines = source.split("\n");
    const line = lines.findIndex((text) => text.includes("self._inner.add(1);"));
    assert.ok(line >= 0);
    const character = lines[line].indexOf("add");
    assert.ok(
        tokens.some(
            (token) =>
                token.line === line &&
                token.character === character &&
                token.length === "add".length &&
                token.type === "method",
        ),
        JSON.stringify(tokens.filter((token) => token.line === line)),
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

test("marks /// and /--/ documentation comments with the documentation modifier", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "/// line docs",
        "/--/",
        "// ordinary line comment",
        "//// ordinary four-slash comment",
        "/* ordinary block comment */",
        "/- block docs -/",
        "void f() {}",
        "",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "semantic-tokens-documentation.v"),
        source,
    );
    const tokens = decode(semanticTokens(project, file));
    const lines = source.split("\n");
    const documentationBit = 1 << TOKEN_MODIFIERS.indexOf("documentation");
    const modifierAt = (line: number): number => {
        const token = tokens.find((item) => item.line === line && item.type === "comment");
        assert.ok(token, `missing comment token on line ${line + 1}: ${lines[line]}`);
        return token!.modifiers;
    };

    assert.notEqual(modifierAt(1) & documentationBit, 0);
    assert.notEqual(modifierAt(2) & documentationBit, 0);
    assert.equal(modifierAt(3) & documentationBit, 0);
    assert.equal(modifierAt(4) & documentationBit, 0);
    assert.equal(modifierAt(5) & documentationBit, 0);
    assert.notEqual(modifierAt(6) & documentationBit, 0);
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

test("colors Vox fences and bracketed links inside doc comments", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "",
        "/-",
        "Example:",
        "```vox",
        "using Code;",
        "using Code.heap.*;",
        "",
        "class Example {",
        "    // ordinary note inside the example",
        "    public bool _call_(int a, int b) {",
        "        return a < b;",
        "    }",
        "    int value = 42;",
        "    void demo() { Debug.log(value); }",
        "}",
        "```",
        "See [`helper`] and [`Example`].",
        "-/",
        "void helper() {}",
        "",
        "class Example {}",
        "",
        "/- Calls [`push`] on the container. -/",
        "class Container {",
        "    void push(int value) {}",
        "}",
        "",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(path.join(process.cwd(), "tmp", "semantic-tokens-docs.v"), source);
    const data = semanticTokens(project, file);
    assertTokensInsideLines(source, data);

    const tokens = decode(data);
    const lines = source.split("\n");
    const textOf = (token: { line: number; character: number; length: number }): string =>
        lines[token.line].slice(token.character, token.character + token.length);
    const lineOf = (needle: string): number => lines.findIndex((line) => line.includes(needle));

    const codeLine = lineOf("int value = 42;");
    const code = tokens.filter((token) => token.line === codeLine);
    assert.ok(code.some((token) => token.type === "type" && textOf(token) === "int"));
    assert.ok(code.some((token) => token.type === "property" && textOf(token) === "value"));
    assert.ok(code.some((token) => token.type === "number" && textOf(token) === "42"));
    assert.ok(code.some((token) => token.type === "operator" && textOf(token) === "="));

    const docCall = tokens.find((token) => textOf(token) === "_call_");
    assert.ok(docCall);
    assert.equal(docCall!.type, "method");
    const docParameter = tokens.find(
        (token) => textOf(token) === "a" && token.line === lineOf("public bool _call_"),
    );
    assert.ok(docParameter);
    assert.equal(docParameter!.type, "parameter");
    const docPublic = tokens.find(
        (token) => textOf(token) === "public" && token.line === lineOf("public bool _call_"),
    );
    assert.ok(docPublic);
    assert.equal(docPublic!.type, "keyword");
    const docDebug = tokens.find((token) => textOf(token) === "Debug");
    assert.ok(docDebug);
    assert.equal(docDebug!.type, "class");
    const docImportPath = tokens.find(
        (token) => textOf(token) === "heap" && token.line === lineOf("using Code.heap.*;"),
    );
    assert.ok(docImportPath);
    assert.equal(docImportPath!.type, "namespace");

    const docBrace = tokens.find(
        (token) => textOf(token) === "{" && token.line === lineOf("public bool _call_"),
    );
    assert.ok(docBrace);
    assert.equal(docBrace!.type, "variable");
    const docParen = tokens.find(
        (token) => textOf(token) === "(" && token.line === lineOf("public bool _call_"),
    );
    assert.ok(docParen);
    assert.equal(docParen!.type, "variable");
    const docSemicolon = tokens.find(
        (token) => textOf(token) === ";" && token.line === lineOf("return a < b;"),
    );
    assert.ok(docSemicolon);
    assert.equal(docSemicolon!.type, "variable");
    const docDot = tokens.find(
        (token) => textOf(token) === "." && token.line === lineOf("void demo() { Debug.log(value); }"),
    );
    assert.ok(docDot);
    assert.equal(docDot!.type, "variable");

    const documentationBit = 1 << TOKEN_MODIFIERS.indexOf("documentation");
    const docCodeComment = tokens.find(
        (token) =>
            token.line === lineOf("// ordinary note inside the example") &&
            token.type === "comment" &&
            textOf(token).startsWith("//"),
    );
    assert.ok(docCodeComment);
    assert.equal(docCodeComment!.modifiers & documentationBit, 0);

    const openingFence = lineOf("```vox");
    const closingFence = lines.findIndex((line, index) => index > openingFence && line === "```");
    assert.ok(tokens.filter((token) => token.line === openingFence).every((token) => token.type === "comment"));
    assert.ok(tokens.filter((token) => token.line === closingFence).every((token) => token.type === "comment"));

    const linkLine = lineOf("See [`helper`]");
    const helper = tokens.find((token) => token.line === linkLine && textOf(token) === "helper");
    assert.ok(helper);
    assert.equal(helper!.type, "function");
    const example = tokens.find((token) => token.line === linkLine && textOf(token) === "Example");
    assert.ok(example);
    assert.equal(example!.type, "class");

    const memberLinkLine = lineOf("Calls [`push`]");
    const push = tokens.find((token) => token.line === memberLinkLine && textOf(token) === "push");
    assert.ok(push);
    assert.equal(push!.type, "method");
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
