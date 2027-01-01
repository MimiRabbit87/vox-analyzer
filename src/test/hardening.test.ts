import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { analyzeFile, FileDeclarations } from "../index/declarations";
import { ProjectIndex } from "../index/project";
import { lex } from "../lexer/lexer";
import { nodeAtOffset, walkAst } from "../parser/ast";
import { formatText } from "../features/format";
import { codeActions } from "../features/code-actions";
import { semanticDiagnostics } from "../analysis/checker";
import { completionAt } from "../features/completion";
import { renameAt } from "../features/references";

import { STDLIB, hasStdlib } from "./paths";

function tmpFile(name: string, text: string): { file: FileDeclarations; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-hardening-"));
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, text, "utf8");
    return { file: analyzeFile(filePath, text), dir };
}

test("deeply nested input is rejected instead of overflowing the stack", () => {
    const source = `void f() { int x = ${"(".repeat(5000)}1${")".repeat(5000)}; }`;
    const lexed = lex(source);
    const file = analyzeFile(path.join(process.cwd(), "tmp", "deep.v"), source);
    assert.ok(lexed.tokens.length > 0);
    assert.ok(
        file.errors.some((error) => /nested more than/.test(error.message)),
        file.errors.map((error) => error.message).join("\n"),
    );
});

test("recovers from a dot target inside an assignment expression", () => {
    // Used to throw `Cannot read properties of undefined (reading 'start')`.
    for (const source of ["f( .a = 1; y );", "void f(){ int x = (++ = 1; y); }"]) {
        const file = analyzeFile(path.join(process.cwd(), "tmp", "dot.v"), source);
        assert.ok(Array.isArray(file.errors));
    }
});

test("walks a long left-nested chain without recursion", () => {
    const source = `void f() { int x = ${"a + ".repeat(5000)}a; }`;
    const file = analyzeFile(path.join(process.cwd(), "tmp", "chain.v"), source);
    let nodes = 0;
    walkAst(file.program, () => nodes++);
    assert.ok(nodes > 10_000, `only ${nodes} nodes`);
    const middle = file.program.body[0].start + 40;
    assert.ok(nodeAtOffset(file.program, middle) !== undefined);
});

test("parses an else-if chain iteratively", () => {
    const branches = 5000;
    const source = `void f() { ${"if (a) {} else ".repeat(branches)} {} }`;
    const file = analyzeFile(path.join(process.cwd(), "tmp", "elseif.v"), source);
    const fn = file.program.body[0] as unknown as { body: { statements: unknown[] } };
    let node: { kind: string; else?: unknown } | undefined = fn.body.statements[0] as
        | { kind: string; else?: unknown }
        | undefined;
    let depth = 0;
    while (node && node.kind === "if") {
        depth++;
        node = node.else as { kind: string; else?: unknown } | undefined;
    }
    assert.equal(depth, branches);
});

test("a line comment on a CRLF file does not include the carriage return", () => {
    const lexed = lex("// hi\r\nvoid f() {}\r\n");
    assert.equal(lexed.comments[0].text, "// hi");
    assert.equal(lexed.comments[0].end, 5);
});

test("formatting keeps the file's CRLF line endings", () => {
    const source = "using Code;\r\nvoid f()\r\n{\r\n    return;\r\n}\r\n";
    const { file, dir } = tmpFile("crlf.v", source);
    try {
        const formatted = formatText(file);
        assert.ok(!/(^|[^\r])\n/.test(formatted), "a bare LF survived");
        assert.ok(formatted.endsWith("\r\n"));
        assert.equal(formatText(analyzeFile(file.path, formatted)), formatted, "not stable");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("removing an unused import keeps a used import on the same line", { skip: !hasStdlib }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-import-"));
    const source = "using Code.math; using Code.time;\n\nint value = 7;\n";
    const filePath = path.join(dir, "main.v");
    fs.writeFileSync(filePath, source, "utf8");
    try {
        const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
        const file = project.setFile(filePath, source);
        const diagnostics = semanticDiagnostics(project, file);
        const actions = codeActions(project, file, {
            start: { line: 0, character: 0 },
            end: { line: 0, character: source.length },
        });
        const action = actions.find((item) => item.title === "Remove unused import 'Code.math'");
        assert.ok(action, actions.map((item) => item.title).join(", "));
        const edit = action.edit?.changes?.[file.uri]?.[0];
        assert.ok(edit);
        const start = file.index.offsetAt(edit.range.start.line, edit.range.start.character);
        const end = file.index.offsetAt(edit.range.end.line, edit.range.end.character);
        const result = source.slice(0, start) + edit.newText + source.slice(end);
        assert.equal(result, "using Code.time;\n\nint value = 7;\n");
        assert.equal(diagnostics.length, 2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const CLASS_SOURCE = `class Player {
    public int hp = 100;

    public void heal(int amount) {
        self.hp = self.hp + amount;
    }
}

void run() {
    Player p = new Player();
    p.
}
`;

test("completes members of a local variable after a dot", { skip: !hasStdlib }, () => {
    const { file: analyzed, dir } = tmpFile("completion.v", CLASS_SOURCE);
    try {
        const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
        const file = project.setFile(analyzed.path, CLASS_SOURCE);
        const offset = CLASS_SOURCE.indexOf("    p.") + "    p.".length;
        const labels = completionAt(project, file, offset).map((item) => item.label);
        assert.ok(labels.includes("heal"), labels.join(", "));
        assert.ok(labels.includes("hp"), labels.join(", "));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("refuses to rename the class through `self`", { skip: !hasStdlib }, () => {
    const { file: analyzed, dir } = tmpFile("rename.v", CLASS_SOURCE);
    try {
        const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
        const file = project.setFile(analyzed.path, CLASS_SOURCE);
        const selfOffset = CLASS_SOURCE.indexOf("self.hp");
        assert.equal(renameAt(project, file, selfOffset, "q"), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("module ids use the real package root instead of a matching path substring", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-module-id-"));
    const installed = path.join(root, "installed", "Lib", "Code");
    const checkout = path.join(root, "mycode", "VoxLanguageCompiler", "third_party", "Lib", "Code");
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, "_init_.v"), "using Code;\n", "utf8");
    fs.mkdirSync(checkout, { recursive: true });
    fs.writeFileSync(path.join(checkout, "_init_.v"), "using Code;\n", "utf8");
    fs.writeFileSync(path.join(checkout, "heap.v"), "using Code;\n", "utf8");
    try {
        const project = new ProjectIndex({ stdlibPath: installed });
        assert.equal(project.moduleIdFor(path.join(checkout, "heap.v")), "Code.heap");

        // A plain source file outside any `Code` package has no module id.
        const plain = path.join(root, "mycode", "project", "src", "main.v");
        fs.mkdirSync(path.dirname(plain), { recursive: true });
        fs.writeFileSync(plain, "using Code;\n", "utf8");
        assert.equal(project.moduleIdFor(plain), undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
