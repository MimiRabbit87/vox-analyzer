import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { formatDocument, formatRange, formatText, FormatOptions } from "../features/format";
import { lex } from "../lexer/lexer";
import { parse } from "../parser/parser";

import { STDLIB, hasStdlib } from "./paths";

function format(text: string, options?: FormatOptions): string {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", `fmt-${Math.random().toString(36).slice(2)}.v`);
    const file = project.setFile(filePath, text);
    const edits = formatDocument(file, options);
    if (edits.length === 0) return text;
    const changes = edits
        .map((edit) => ({
            start: file.index.offsetAt(edit.range.start.line, edit.range.start.character),
            end: file.index.offsetAt(edit.range.end.line, edit.range.end.character),
            text: edit.newText,
        }))
        .sort((a, b) => b.start - a.start);
    let result = text;
    for (const change of changes) {
        result = result.slice(0, change.start) + change.text + result.slice(change.end);
    }
    return result;
}

test("re-indents blocks, spaces tokens and separates declarations", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "class A {",
        "public int x=1;",
        "void f() {",
        "if (x > 0) {",
        "Debug.log( x );",
        "}",
        "}",
        "}",
    ].join("\n");
    const expected = [
        "using Code;",
        "",
        "class A {",
        "    public int x = 1;",
        "",
        "    void f() {",
        "        if (x > 0) {",
        "            Debug.log(x);",
        "        }",
        "    }",
        "}",
    ].join("\n") + "\n";
    assert.equal(format(source), expected);
});

test("trims trailing whitespace and collapses blank lines", { skip: !hasStdlib }, () => {
    assert.equal(format("int x = 1;   \n\n\n\t\n"), "int x = 1;\n");
});

test("keeps the rest marker glued to its type", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "void log( *string texts , * , string sep = \" \" ) { }",
        "void rest(int a, *string rest) { }",
    ].join("\n");
    const formatted = format(source);
    assert.ok(formatted.includes("void log(*string texts, *, string sep = \" \")"), formatted);
    assert.ok(formatted.includes("void rest(int a, *string rest)"), formatted);
});

test("formats abstract class declarations", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "abstract class Shape {",
        "public abstract int area();",
        "}",
        "class Circle(Shape) {",
        "public override int area() { return 1; }",
        "}",
    ].join("\n");
    const formatted = format(source);
    assert.ok(formatted.includes("abstract class Shape {\n    public abstract int area();\n}"), formatted);
    assert.ok(formatted.includes("class Circle(Shape) {"), formatted);
});

test("formats weak fields", { skip: !hasStdlib }, () => {
    const source = ["using Code;", "class Node { }", "class Holder {", "public   weak Node node = null;", "}"].join("\n");
    const formatted = format(source);
    assert.ok(formatted.includes("public weak Node node = null;"), formatted);
});

test("does not touch multi-line string contents", { skip: !hasStdlib }, () => {
    const source = 'string s = @"first\n    second";\nclass A {\nint x;\n}';
    const formatted = format(source);
    assert.match(formatted, /first\n {4}second/);
    assert.match(formatted, /\n {4}int x;/);
});

test("keeps comment-only lines aligned with their block", { skip: !hasStdlib }, () => {
    const source = "class A {\n// note\nint x;\n}";
    const formatted = format(source);
    assert.match(formatted, /\n {4}\/\/ note/);
    assert.match(formatted, /\n {4}int x;/);
});

test("spaces operators but not generic arguments", { skip: !hasStdlib }, () => {
    const source = "List<int> xs=[];\nint y=(1+2)*3;\nif(y>=3&&y!=4){Debug.log(y);}";
    const formatted = format(source);
    assert.match(formatted, /List<int> xs = \[\];/);
    assert.match(formatted, /int y = \(1 \+ 2\) \* 3;/);
    assert.match(formatted, /if \(y >= 3 && y != 4\) \{ Debug\.log\(y\); \}/);
});

test("wraps long argument lists at 120 columns", { skip: !hasStdlib }, () => {
    const args = Array.from({ length: 12 }, (_, index) => `"item-${index}-abcdefghij"`).join(", ");
    const source = `Debug.log(${args});`;
    const formatted = format(source);
    const lines = formatted.split("\n").filter((line) => line.length > 0);
    assert.ok(lines.length > 1, formatted);
    assert.ok(lines.every((line) => line.length <= 120), formatted);
    assert.match(formatted, /"item-0-abcdefghij"/);
});

test("wraps long member chains before the dot", { skip: !hasStdlib }, () => {
    const chain = "value" + ".map().filter().reduce().collect().flatten().distinct().toList().unwrap()".repeat(2);
    const formatted = format(`int x = ${chain};`);
    const lines = formatted.split("\n").filter((line) => line.length > 0);
    assert.ok(lines.length > 1, formatted);
    assert.ok(lines.every((line) => line.length <= 120), formatted);
});

// ---------------------------------------------------------------------------
// Block normalisation: only `{ body; }` and the expanded form are legal.
// ---------------------------------------------------------------------------

test("collapses a user-written hybrid block", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "class Player {",
        "int hp;",
        "public void heal(int amount) { self.hp = self.hp + amount;",
        "}",
        "}",
    ].join("\n");
    const expected = [
        "using Code;",
        "",
        "class Player {",
        "    int hp;",
        "",
        "    public void heal(int amount) { self.hp = self.hp + amount; }",
        "}",
    ].join("\n") + "\n";
    assert.equal(format(source), expected);
});

test("keeps a hybrid block expanded when it does not fit", { skip: !hasStdlib }, () => {
    const long = `Debug.log(${Array.from({ length: 8 }, (_, index) => `"argument-${index}-abcdefghij"`).join(", ")});`;
    const formatted = format(`using Code;\nclass A {\nvoid f() { ${long}\n}\n}\n`);
    assert.match(formatted, /\n {4}void f\(\) \{\n/);
    assert.ok(formatted.split("\n").every((line) => line.length <= 120), formatted);
    // `{` ends the header line and `}` owns its own line.
    assert.match(formatted, /void f\(\) \{\n {8}Debug\.log\(/);
    assert.match(formatted, /\n {4}\}\n\}/);
});

test("moves a leading brace onto the header line", { skip: !hasStdlib }, () => {
    const source = "class A {\nvoid f()\n{\nDebug.log(1);\n}\n}";
    const expected = "class A {\n    void f() {\n        Debug.log(1);\n    }\n}\n";
    assert.equal(format(source), expected);
});

test("moves a trailing close brace onto its own line", { skip: !hasStdlib }, () => {
    const source = "class A {\nvoid f() {\nDebug.log(1); }\n}";
    const expected = "class A {\n    void f() {\n        Debug.log(1);\n    }\n}\n";
    assert.equal(format(source), expected);
});

test("keeps comments inside blocks while normalising braces", { skip: !hasStdlib }, () => {
    const source = "class A {\nvoid f() {\n// keep me\nDebug.log(1); }\n}";
    const expected = "class A {\n    void f() {\n        // keep me\n        Debug.log(1);\n    }\n}\n";
    assert.equal(format(source), expected);
});

test("keeps expanded nested blocks expanded", { skip: !hasStdlib }, () => {
    const source = "void f() { if (a) {\nif (b) {\nDebug.log(1);\n}\n}\n}";
    const expected =
        "void f() {\n    if (a) {\n        if (b) {\n            Debug.log(1);\n        }\n    }\n}\n";
    assert.equal(format(source), expected);
});

test("joins a statement that was split on a short line", { skip: !hasStdlib }, () => {
    const source = [
        "class Player {",
        "    self _init_(int hp) {",
        "        self.hp =",
        "        hp;",
        "    }",
        "}",
    ].join("\n");
    const expected =
        "class Player {\n    self _init_(int hp) {\n        self.hp = hp;\n    }\n}\n";
    assert.equal(format(source), expected);
});

test("joins a short bracket group onto one line", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "void f() {",
        "    Debug.log(",
        "        1);",
        "}",
    ].join("\n");
    const expected = "using Code;\n\nvoid f() {\n    Debug.log(1);\n}\n";
    assert.equal(format(source), expected);
    assert.equal(format(expected), expected);
});

test("lays a bracket group in the 80..120 band out vertically", { skip: !hasStdlib }, () => {
    const args =
        '"argument-one-long", "argument-two-long", "argument-three-long", "argument-four-long"';
    const source = `using Code;\nvoid f() {\n    Debug.log(\n        ${args});\n}\n`;
    const expected =
        "using Code;\n\nvoid f() {\n    Debug.log(\n" +
        `        ${args}\n` +
        "    );\n}\n";
    assert.equal(format(source), expected);
    assert.equal(format(expected), expected);
});

test("keeps the author's break in the 80..120 column band", { skip: !hasStdlib }, () => {
    const expression = "aaaaaaaaaa + bbbbbbbbbb + cccccccccc + dddddddddd + eeeeeeeeee +";
    const source = `int veryLongVariableName = ${expression}\n    ffffffffff;\n`;
    const expected = `int veryLongVariableName = ${expression}\n    ffffffffff;\n`;
    assert.equal(format(source), expected);
});

test("wraps a single long statement and leaves an unbreakable one alone", { skip: !hasStdlib }, () => {
    const args = Array.from({ length: 14 }, (_, index) => `"argument-${index}-abcdefghij"`).join(", ");
    const wrapped = format(`void f() {\n    Debug.log(${args});\n}`);
    assert.ok(wrapped.split("\n").length > 3, wrapped);
    assert.ok(wrapped.split("\n").every((line) => line.length <= 120), wrapped);

    const unbreakable = `string blob = "${"x".repeat(200)}";`;
    assert.equal(format(`${unbreakable}\n`), `${unbreakable}\n`);
});

test("never joins a statement containing a line comment", { skip: !hasStdlib }, () => {
    const source = [
        "void f() {",
        "    int x = 1 +",
        "        // why not",
        "        2;",
        "}",
    ].join("\n");
    const formatted = format(source);
    assert.match(formatted, /\/\/ why not\n {8}2;/);
    assert.equal(format(formatted), formatted);
});

test("never joins a statement containing a multi-line string", { skip: !hasStdlib }, () => {
    const source = 'string s = @"first\nsecond";\nint x = 1;\n';
    const formatted = format(source);
    assert.match(formatted, /@"first\nsecond"/);
});

test("one line never holds two statements of the same scope", { skip: !hasStdlib }, () => {
    const inline = format("void f() { a(); b(); }\n");
    assert.equal(inline, "void f() {\n    a();\n    b();\n}\n");

    const shared = format("void f() {\n    a(); b();\n}\n");
    assert.equal(shared, "void f() {\n    a();\n    b();\n}\n");

    const braceShared = format("void f() {\n    a(); if (x) {\n        b();\n    } c();\n}\n");
    assert.equal(
        braceShared,
        "void f() {\n    a();\n    if (x) {\n        b();\n    }\n    c();\n}\n",
    );
});

test("keeps nested single-line scopes on one line", { skip: !hasStdlib }, () => {
    const source = "void f() { if (a) { if (b) { c(); } } }\n";
    const formatted = format(source);
    assert.equal(formatted, source);
    assert.equal(format(formatted), formatted);
});

test("fixes indentation left behind by moved braces in a single pass", { skip: !hasStdlib }, () => {
    const source = [
        "class Player {",
        "    self _init_(int hp) {",
        "    self.hp = hp;",
        "    if (hp) {",
        "    if (hp) {",
        "    if (hp) {",
        "    if (hp) {}",
        "    if (hp) {}",
        "    }",
        "    }",
        "    }",
        "    }",
        "}",
    ].join("\n");
    const expected = [
        "class Player {",
        "    self _init_(int hp) {",
        "        self.hp = hp;",
        "        if (hp) {",
        "            if (hp) {",
        "                if (hp) {",
        "                    if (hp) {}",
        "                    if (hp) {}",
        "                }",
        "            }",
        "        }",
        "    }",
        "}",
    ].join("\n") + "\n";
    assert.equal(format(source), expected);
});

test("formatting is idempotent", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "class A {",
        "void f() { if (a) { g();",
        "}",
        "}",
        "void h()",
        "{",
        "x();",
        "}",
        "void k() {",
        "y(); }",
        "}",
    ].join("\n");
    const once = format(source);
    assert.equal(format(once), once);
});

test("every stdlib file formats to parseable, stable Vox", { skip: !hasStdlib }, () => {
    const files = fs
        .readdirSync(STDLIB)
        .filter((name) => name.endsWith(".v"))
        .map((name) => path.join(STDLIB, name));
    assert.ok(files.length > 0);
    for (const file of files) {
        const source = fs.readFileSync(file, "utf8");
        const formatted = format(source);
        const lexed = lex(formatted);
        const parsed = parse(formatted, lexed.tokens, lexed.comments);
        assert.equal(parsed.errors.length, 0, `${path.basename(file)} no longer parses`);
        assert.equal(format(formatted), formatted, `${path.basename(file)} is not stable`);
    }
});

test("indents case bodies", { skip: !hasStdlib }, () => {
    const source = [
        "void f() {",
        "    switch (x) {",
        "    case 1:",
        "    a();",
        "    b();",
        "    default:",
        "    c();",
        "    }",
        "}",
    ].join("\n");
    const expected = [
        "void f() {",
        "    switch (x) {",
        "        case 1:",
        "            a();",
        "            b();",
        "        default:",
        "            c();",
        "    }",
        "}",
        "",
    ].join("\n");
    assert.equal(format(source), expected);

    const braced = [
        "void f() {",
        "    switch (x) {",
        "    case 1: { a(); b(); }",
        "    default: { c(); }",
        "    }",
        "}",
    ].join("\n");
    const bracedExpected = [
        "void f() {",
        "    switch (x) {",
        "        case 1: {",
        "            a();",
        "            b();",
        "        }",
        "        default: { c(); }",
        "    }",
        "}",
        "",
    ].join("\n");
    assert.equal(format(braced), bracedExpected);
});

test("honours formatter options", { skip: !hasStdlib }, () => {
    const long = 'void f() {\n    Debug.log("aaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccc");\n}\n';
    const narrow = format(long, { maxWidth: 80 });
    assert.ok(narrow.split("\n").every((line) => line.length <= 80), narrow);

    const twoSpaces = format("class A {\nvoid f() { x(); }\n}\n", { indent: "  " });
    assert.equal(twoSpaces, "class A {\n  void f() { x(); }\n}\n");

    // A forced-single-line width above the line width is clamped.
    const clamped = format(long, { maxWidth: 60, forceOneLine: 90 });
    assert.ok(clamped.split("\n").every((line) => line.length <= 60), clamped);
});

test("range formatting touches only the selected statements", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    void f() {",
        "        a( 1 );",
        "        b( 2 );",
        "    }",
        "    void g() {",
        "        c( 3 );",
        "    }",
        "}",
        "",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(path.join(process.cwd(), "tmp", "fmt-range.v"), source);
    const edits = formatRange(file, { start: { line: 2, character: 0 }, end: { line: 3, character: 12 } });
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0].range.start, { line: 2, character: 0 });
    assert.deepEqual(edits[0].range.end, { line: 4, character: 0 });
    assert.equal(edits[0].newText, "        a(1);\n        b(2);\n");
});


test("joins a declaration header the author broke across lines", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    self",
        "",
        "    _init_(int hp) {",
        "        self.hp = hp;",
        "    }",
        "",
        "    public void",
        "    heal(int amount) { self.hp = self.hp + amount; }",
        "}",
        "",
    ].join("\n");
    assert.equal(
        format(source),
        [
            "class A {",
            "    self _init_(int hp) {",
            "        self.hp = hp;",
            "    }",
            "",
            "    public void heal(int amount) { self.hp = self.hp + amount; }",
            "}",
            "",
        ].join("\n"),
    );
});

test("keeps a header break that is inside parentheses", { skip: !hasStdlib }, () => {
    const source = [
        "void render(",
        "    int width,",
        "    int height",
        ") {",
        "}",
        "",
    ].join("\n");
    const formatted = format(source);
    assert.ok(formatted.includes("void render("), formatted);
});

test("does not join a header wider than the one-line limit", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    public void",
        "    aVeryLongFunctionNameWithManyParameters(int first, int second, int third) {",
        "        return;",
        "    }",
        "}",
        "",
    ].join("\n");
    const formatted = format(source);
    // Joined it would be 86 characters, so the author's break is kept.
    assert.ok(
        !formatted.includes("void aVeryLongFunctionNameWithManyParameters(int first"),
        formatted,
    );
});

test("joins a field that the author broke across lines", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    private List<",
        "    int",
        "    > items = [];",
        "}",
        "",
    ].join("\n");
    assert.equal(
        format(source),
        ["class A {", "    private List<int> items = [];", "}", ""].join("\n"),
    );
});

test("keeps nested generic closers intact", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    private Dict<string, FinalList<string>> _lists;",
        "}",
        "",
    ].join("\n");
    assert.equal(format(source), source);
});

test("splits several declarations that share one line", { skip: !hasStdlib }, () => {
    const source =
        "using Code; using Code.math; class Player { public int hp = 100; self _init_(int hp) { self.hp = hp; } }";
    assert.equal(
        format(source),
        [
            "using Code;",
            "using Code.math;",
            "",
            "class Player {",
            "    public int hp = 100;",
            "",
            "    self _init_(int hp) { self.hp = hp; }",
            "}",
            "",
        ].join("\n"),
    );
});

test("keeps a comment between statements on its own line", { skip: !hasStdlib }, () => {
    const source = "using Code; // why\nusing Code.math;\n";
    assert.equal(format(source), "using Code; // why\nusing Code.math;\n");
});

test("removes a blank line directly inside a block", { skip: !hasStdlib }, () => {
    const source = ["void f() {", "", "    a();", "", "}", ""].join("\n");
    assert.equal(format(source), ["void f() {", "    a();", "}", ""].join("\n"));
});

test("joins a header broken between its modifiers and return type", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    public",
        "",
        "    double",
        "",
        "    f(int n) { return 1.0; }",
        "}",
        "",
    ].join("\n");
    assert.equal(
        format(source),
        ["class A {", "    public double f(int n) { return 1.0; }", "}", ""].join("\n"),
    );
});

test("keeps a header broken inside its parameter list", { skip: !hasStdlib }, () => {
    const source = [
        "class A {",
        "    public double",
        "    f(",
        "        int n",
        "    ) { return 1.0; }",
        "}",
        "",
    ].join("\n");
    assert.equal(format(source), source);
});

test("does not format source with syntax errors", { skip: !hasStdlib }, () => {
    const source = "class Heap<T> {}\n";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "fmt-invalid.v"),
        source,
    );
    assert.ok(file.errors.length > 0);
    assert.equal(formatText(file), source);
    assert.equal(format(source), source);
    assert.deepEqual(formatDocument(file), []);
    assert.deepEqual(
        formatRange(file, {
            start: { line: 0, character: 0 },
            end: { line: 0, character: source.indexOf("\n") },
        }),
        [],
    );
});

test("formats template headers as part of the declaration", { skip: !hasStdlib }, () => {
    assert.equal(
        format("using Code;\ntemplate<typename T>\nclass Heap {}"),
        "using Code;\n\ntemplate <typename T>\nclass Heap {}\n",
    );
    assert.equal(
        format("template<typename T> class Heap {}"),
        "template <typename T> class Heap {}\n",
    );
});

test("does not format an empty template parameter list", { skip: !hasStdlib }, () => {
    const source = "template<>\nclass Heap {}\n";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "fmt-template-invalid.v"),
        source,
    );
    assert.ok(
        file.errors.some(
            (error) => error.message === "Expected 'typename' in template parameter list",
        ),
    );
    assert.equal(formatText(file), source);
    assert.equal(format(source), source);
});

test("removes spaces inside template and generic brackets", { skip: !hasStdlib }, () => {
    assert.equal(
        format("template < typename T >\nclass Heap {}"),
        "template <typename T>\nclass Heap {}\n",
    );
    assert.equal(format("List < int > xs = [];"), "List<int> xs = [];\n");
});

test("removes blank lines between a template header and its declaration", { skip: !hasStdlib }, () => {
    assert.equal(
        format("template < typename T >\n\n\nclass Heap {}"),
        "template <typename T>\nclass Heap {}\n",
    );
    assert.equal(
        format("using Code;\n\ntemplate <typename T>\n\nclass Heap {}"),
        "using Code;\n\ntemplate <typename T>\nclass Heap {}\n",
    );
});
