import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { analyzeFile } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { semanticDiagnostics } from "../analysis/checker";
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
