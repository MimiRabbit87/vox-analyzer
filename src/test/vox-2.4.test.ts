import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { analyzeFile } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { semanticDiagnostics } from "../analysis/checker";
import { walkAst } from "../parser/ast";
import { resolvePaths } from "../config";
import { STDLIB, hasStdlib } from "./paths";

function parseOnly(source: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-241-"));
    const filePath = path.join(dir, "probe.v");
    fs.writeFileSync(filePath, source, "utf8");
    try {
        return analyzeFile(filePath, source);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("parses 2.3 expression bodies", () => {
    const file = parseOnly(
        "class C {\n    public int add(int x) return x + 1;\n    public string name() const return \"C\";\n}\n",
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
    const cls = file.program.body.find((node) => node.kind === "class" && node.name === "C");
    assert.ok(cls && cls.kind === "class");
    const add = cls.members
        .filter((member): member is import("../parser/ast").FunctionDecl => member.kind === "function")
        .find((member) => member.name === "add");
    assert.ok(add && add.kind === "function");
    assert.equal(add.body?.statements.length, 1);
    assert.equal(add.body?.statements[0].kind, "return");
});

test("parses top-level private declarations and private namespaces", () => {
    const file = parseOnly(
        [
            "private class Helper {",
            "    public int value = 1;",
            "}",
            "private int helper(int x) return x + 1;",
            "private const int LIMIT = 64;",
            "private namespace detail {",
            "    int helper() { return 5; }",
            "}",
        ].join("\n"),
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
    const cls = file.program.body.find((node) => node.kind === "class" && node.name === "Helper");
    assert.ok(cls && cls.kind === "class");
    assert.equal(cls.access, "private");
    const ns = file.program.body.find((node) => node.kind === "namespace" && node.name === "detail");
    assert.ok(ns && ns.kind === "namespace");
    assert.equal(ns.access, "private");
});

test("parses function types as generic type arguments", () => {
    const file = parseOnly(
        "class UIManager {\n    private List<void(Window)> _draws;\n    private List<void(int, int)> _positions;\n}\n",
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
});

test("resolves a package alias without using, like Code.window.animation does", { skip: !hasStdlib }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-241-alias-"));
    try {
        // Copy only the window package: animation.v refers to `window.*` without a using.
        const stdlibCode = path.join(path.dirname(STDLIB), "Code");
        if (!fs.existsSync(path.join(stdlibCode, "window", "animation.v"))) return;
        fs.cpSync(stdlibCode, path.join(dir, "Code"), { recursive: true });
        const project = new ProjectIndex({ stdlibPath: path.join(dir, "Code"), workspaceRoot: dir });
        const file = project.getFile(path.join(dir, "Code", "window", "animation.v"));
        assert.ok(file);
        assert.deepEqual(file.errors, []);
        const messages = semanticDiagnostics(project, file).map((diagnostic) => diagnostic.message);
        assert.deepEqual(messages, []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("parses 2.4 read/write accessors", () => {
    const file = parseOnly(
        "int raw = 0;\nint count : read { return raw; }, write { raw = value; } = 0;\nstring a : read, write;\n",
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
    const variable = file.program.body.find(
        (node) => node.kind === "variable" && node.declarators[0]?.name === "count",
    );
    assert.ok(variable && variable.kind === "variable");
    const accessors = variable.declarators[0].accessors;
    assert.equal(accessors?.length, 2);
    assert.equal(accessors?.[0].accessor, "read");
    assert.ok(accessors?.[0].body);
});

test("parses 2.4 friend permissions", () => {
    const file = parseOnly(
        [
            "CanAppend class Player {",
            "    friend hp;",
            "    private int hp = 100;",
            "    friend mp : write;",
            "    friend * : read;",
            "}",
        ].join("\n"),
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
    const cls = file.program.body.find((node) => node.kind === "class");
    assert.ok(cls && cls.kind === "class");
    assert.deepEqual(
        cls.friends?.map((friend) => [friend.name, friend.read, friend.write]),
        [
            ["hp", true, true],
            ["mp", false, true],
            ["*", true, false],
        ],
    );
});

test("parses list comprehensions including 2.4 assignment bindings", () => {
    const file = parseOnly(
        [
            "using Code;",
            "List<int> evens = [x * 2; int x in range(10)];",
            "List<int> filtered = [x; int x in range(10) when x % 2 == 0 while x < 5];",
            "List<string> names = [",
            "    name;",
            "    int i in range(9),",
            '    string name = "rock" + i + ".png",',
            "    int odd = i % 2",
            "    ; when odd == 1",
            "];",
        ].join("\n"),
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
    const comprehensions: { clauses: { isAssignment: boolean }[] }[] = [];
    walkAst(file.program, (node) => {
        if (node.kind === "comprehension") comprehensions.push(node);
    });
    assert.equal(comprehensions.length, 3);
    assert.ok(comprehensions[2].clauses.some((clause) => clause.isAssignment));
});

test("parses async functions, await, delete and tuple", () => {
    const file = parseOnly(
        [
            "tuple[int, string] t;",
            "async void run() { await work(); }",
            "void f() { int[] xs = [1, 2]; delete xs; }",
        ].join("\n"),
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
    const run = file.program.body.find(
        (node) => node.kind === "function" && node.name === "run",
    );
    assert.ok(run && run.kind === "function");
    assert.equal(run.isAsync, true);
});

test("parses generic classes and new Box<>()", () => {
    const file = parseOnly(
        [
            "template <typename T>",
            "class Box {",
            "    public T value;",
            "}",
            "Box<int> b = new Box<int>();",
            "Box<int> c = new Box<>();",
            "Box<int> d = new Box();",
        ].join("\n"),
    );
    assert.deepEqual(
        file.errors.map((error) => error.message),
        [],
    );
});

test("resolves from-imports including relative paths", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-from-"));
    try {
        fs.mkdirSync(path.join(dir, "game", "levels"), { recursive: true });
        fs.writeFileSync(path.join(dir, "game", "_init_.v"), "void boot() { }\n");
        fs.writeFileSync(
            path.join(dir, "game", "GameNode.v"),
            "class GameNode {\n    public int id = 0;\n}\nvoid spawn(GameNode parent) { }\n",
        );
        const source = [
            "from ..GameNode using GameNode, spawn;",
            "from .. using boot;",
            "GameNode n = new GameNode();",
            "spawn(n);",
            "boot();",
        ].join("\n");
        const filePath = path.join(dir, "game", "levels", "level1.v");
        fs.writeFileSync(filePath, source);
        const project = new ProjectIndex({ workspaceRoot: dir });
        const file = project.setFile(filePath, source);
        assert.deepEqual(
            file.errors.map((error) => error.message),
            [],
        );
        assert.deepEqual(
            project.importsFor(file).errors.map((error) => error.message),
            [],
        );
        assert.deepEqual(
            semanticDiagnostics(project, file).map((diagnostic) => diagnostic.message),
            [],
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("comprehension variables resolve inside the comprehension", { skip: !hasStdlib }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-comp-"));
    try {
        const source = "using Code;\nList<int> evens = [x * 2; int x in range(10)];\n";
        const filePath = path.join(dir, "main.v");
        fs.writeFileSync(filePath, source);
        const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
        const file = project.setFile(filePath, source);
        const messages = semanticDiagnostics(project, file).map((diagnostic) => diagnostic.message);
        assert.ok(!messages.some((message) => message.includes("'x'")), messages.join("\n"));
        assert.ok(!messages.some((message) => message.includes("unknown type")), messages.join("\n"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function semanticMessages(source: string): string[] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-sem-"));
    try {
        const filePath = path.join(dir, "probe.v");
        fs.writeFileSync(filePath, source);
        const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
        const file = project.setFile(filePath, source);
        return semanticDiagnostics(project, file).map((diagnostic) => diagnostic.message);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("reports read/write accessor misuse with the compiler's messages", { skip: !hasStdlib }, () => {
    const readOnly = semanticMessages(
        [
            "using Code;",
            "class A {",
            "    public int hp : read;",
            "    public void f() {",
            "        string b : read;",
            '        b = "x";',
            "        self.hp = 2;",
            "    }",
            "}",
        ].join("\n"),
    );
    assert.ok(readOnly.includes("variable 'b' is read-only: cannot assign to it"), readOnly.join("\n"));
    assert.ok(readOnly.includes("variable 'hp' is read-only: cannot assign to it"), readOnly.join("\n"));
    const writeOnly = semanticMessages(
        [
            "using Code;",
            "class A {",
            "    public int hp : write;",
            "    public void f() {",
            "        string c : write;",
            "        string x = c;",
            "        int y = self.hp;",
            "    }",
            "}",
        ].join("\n"),
    );
    assert.ok(writeOnly.includes("variable 'c' is write-only: cannot read it"), writeOnly.join("\n"));
    assert.ok(writeOnly.includes("variable 'hp' is write-only: cannot read it"), writeOnly.join("\n"));
});

test("reports friend permission violations in Append methods", { skip: !hasStdlib }, () => {
    const messages = semanticMessages(
        [
            "using Code;",
            "CanAppend class Player {",
            "    friend hp : read;",
            "    private int hp = 100;",
            "}",
            "Append class Player {",
            "    void damage() { other.hp = 0; }",
            "}",
        ].join("\n"),
    );
    assert.ok(
        messages.includes(
            "friend 'hp' is read-only: cannot assign to 'hp' inside Append method 'damage'",
        ),
        messages.join("\n"),
    );
});

test("reports await outside an async function", { skip: !hasStdlib }, () => {
    const messages = semanticMessages(
        [
            "using Code;",
            "async void run() { await work(); }",
            "void plain() { await work(); }",
        ].join("\n"),
    );
    assert.ok(
        messages.some((message) => message.startsWith("'await' can only be used inside an 'async' function.")),
        messages.join("\n"),
    );
});

test("requires magic methods to be public", { skip: !hasStdlib }, () => {
    const messages = semanticMessages(
        ["using Code;", "class C {", "    private void _init_() { }", "}"].join("\n"),
    );
    assert.ok(messages.includes("magic method '_init_' must be public"), messages.join("\n"));
});

test("accepts the 2.2 builtins isHasAttr, Task, Reactive and Set", { skip: !hasStdlib }, () => {
    const messages = semanticMessages(
        [
            "using Code;",
            "class User {",
            "    @reactive private int hp = 100;",
            "}",
            "void probe() {",
            "    User u;",
            '    bool has = isHasAttr(u, "hp");',
            "    Task<int> t;",
            "    Reactive<int> r;",
            "    Set<int> s;",
            "}",
        ].join("\n"),
    );
    assert.ok(
        !messages.some((message) => message.includes("isHasAttr") || message.includes("unknown type")),
        messages.join("\n"),
    );
});

test("does not report a C++-header import as unused", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-cpp-import-"));
    try {
        fs.mkdirSync(path.join(dir, "pathlib"), { recursive: true });
        fs.writeFileSync(path.join(dir, "pathlib", "voxPathFor.h"), "");
        const source = "using voxPathFor;\n\nstring f() { return \"x\"; }\n";
        const filePath = path.join(dir, "pathlib", "_init_.v");
        fs.writeFileSync(filePath, source);
        const project = new ProjectIndex({ workspaceRoot: dir });
        const file = project.setFile(filePath, source);
        assert.deepEqual(
            project.importsFor(file).errors.map((error) => error.message),
            [],
        );
        const messages = semanticDiagnostics(project, file).map((diagnostic) => diagnostic.message);
        assert.ok(!messages.includes("unused import 'voxPathFor'"), messages.join("\n"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("auto-detects a compiler checkout's stdlib under the workspace", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-checkout-"));
    try {
        const codeDir = path.join(dir, "third_party", "Lib", "Code");
        fs.mkdirSync(codeDir, { recursive: true });
        fs.writeFileSync(path.join(codeDir, "_init_.v"), "// stdlib\n");
        const resolved = resolvePaths({ workspaceRoot: dir });
        assert.equal(resolved.stdlibPath, codeDir);
        assert.equal(resolved.compilerRoot, dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("never reports the mandatory `using Code;` as unused", { skip: !hasStdlib }, () => {
    const messages = semanticMessages("using Code;\nvoid f() { }\n");
    assert.ok(!messages.includes("unused import 'Code'"), messages.join("\n"));
});