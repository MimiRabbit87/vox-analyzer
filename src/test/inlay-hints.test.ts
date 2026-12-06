import assert from "node:assert/strict";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { inlayHints } from "../features/inlay-hints";
import { InlayHint, InlayHintKind } from "vscode-languageserver";

const SOURCE = `class Player {
    self _init_(int hp) { self.hp = hp; }
    public int hp = 0;
}

int add(int left, int right) { return left + right; }

int test() {
    Player p = new Player(50);
    int a = add(1, 2);
    int b = add(left, 3);
    return a + b;
}
`;

function fileFor(text: string) {
    const project = new ProjectIndex({});
    const file = project.setFile("D:\\vox_projects\\vox_analyzer\\tmp\\inlay-test.v", text);
    return { project, file };
}

const WHOLE_DOCUMENT = { start: { line: 0, character: 0 }, end: { line: 1000, character: 0 } };

function labels(hints: InlayHint[]): string[] {
    return hints.map((hint) => `${hint.position.line + 1}:${hint.position.character} ${String(hint.label)}`);
}

test("shows parameter names for positional arguments", () => {
    const { project, file } = fileFor(SOURCE);
    assert.deepEqual(file.errors, []);
    const hints = inlayHints(project, file, WHOLE_DOCUMENT);
    assert.deepEqual(labels(hints), [
        // `new Player(50)`
        "9:26 hp:",
        // `add(1, 2)`
        "10:16 left:",
        "10:19 right:",
        // `add(left, 3)` — the first argument already has the parameter name.
        "11:22 right:",
    ]);
    assert.ok(hints.every((hint) => hint.kind === InlayHintKind.Parameter), "kind is Parameter");
});

test("skips named arguments entirely", () => {
    const { project, file } = fileFor(`int add(int left, int right) { return left + right; }
int test() { return add(left = 1, right = 2); }
`);
    assert.deepEqual(file.errors, []);
    assert.deepEqual(inlayHints(project, file, WHOLE_DOCUMENT), []);
});

test("honours the requested range", () => {
    const { project, file } = fileFor(SOURCE);
    const onlyCall = {
        start: { line: 10, character: 0 },
        end: { line: 10, character: 100 },
    };
    assert.deepEqual(labels(inlayHints(project, file, onlyCall)), ["11:22 right:"]);
});

test("can be switched off", () => {
    const { project, file } = fileFor(SOURCE);
    assert.deepEqual(inlayHints(project, file, WHOLE_DOCUMENT, { parameterNames: false }), []);
});

test("stays silent on files with parse errors", () => {
    const { project, file } = fileFor(`int test() { return add(1, 2; }\n`);
    assert.ok(file.errors.length > 0);
    assert.deepEqual(inlayHints(project, file, WHOLE_DOCUMENT), []);
});

test("shows hints for parameters that follow the `*` keyword-only separator", () => {
    const { project, file } = fileFor(`void log(string level, *, string sep) { }
void test() { log("info", "x"); }
`);
    assert.deepEqual(file.errors, []);
    assert.deepEqual(labels(inlayHints(project, file, WHOLE_DOCUMENT)), [
        "2:18 level:",
        "2:26 sep:",
    ]);
});

test("does not repeat a variadic parameter name for every argument", () => {
    const { project, file } = fileFor(`void log(*string texts) { }
void test() { log("a", "b"); }
`);
    assert.deepEqual(file.errors, []);
    assert.deepEqual(labels(inlayHints(project, file, WHOLE_DOCUMENT)), []);
});
