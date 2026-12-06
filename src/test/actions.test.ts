import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { codeActions } from "../features/code-actions";
import { semanticDiagnostics } from "../analysis/checker";
import { workspaceSymbols } from "../features/workspace-symbols";

import { STDLIB, hasStdlib } from "./paths";

const MAIN = `using Code;
using Code.math;

int bad = rnage(3);
Debug.lgo(bad);
`;

const HELPER = `class Player {
    public int hp = 100;
    public void heal(int amount) { self.hp = self.hp + amount; }
}

int calculate(int value) { return value * 2; }
`;

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-actions-"));
    fs.writeFileSync(path.join(dir, "helper.v"), HELPER, "utf8");
    fs.writeFileSync(path.join(dir, "main.v"), MAIN, "utf8");
    const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
    const main = project.setFile(path.join(dir, "main.v"), MAIN);
    return { project, main, dir };
}

function rangeAt(file: import("../index/declarations").FileDeclarations, offset: number) {
    const start = file.index.positionAt(offset);
    return {
        start: { line: start.line, character: start.character },
        end: { line: start.line, character: start.character + 5 },
    };
}

test("offers a quick fix for a misspelled name", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = MAIN.indexOf("rnage") + 1;
        const actions = codeActions(project, main, rangeAt(main, offset));
        const titles = actions.map((action) => action.title);
        assert.ok(titles.includes("Change to 'range'"), titles.join(", "));
        const edit = actions[0].edit?.changes?.[main.uri]?.[0];
        assert.equal(edit?.newText, "range");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("offers a quick fix for a misspelled member", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = MAIN.indexOf("lgo") + 1;
        const actions = codeActions(project, main, rangeAt(main, offset));
        assert.ok(
            actions.some((action) => action.title === "Change to 'log'"),
            actions.map((action) => action.title).join(", "),
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("finds workspace symbols by name", { skip: !hasStdlib }, () => {
    const { project, dir } = setup();
    try {
        const classes = workspaceSymbols(project, "player");
        assert.ok(classes.some((symbol) => symbol.name === "Player"));
        assert.ok(classes.some((symbol) => symbol.name === "heal" && symbol.containerName === "Player"));

        const functions = workspaceSymbols(project, "calc");
        assert.ok(functions.some((symbol) => symbol.name === "calculate"));
        assert.ok(functions[0].location.uri.endsWith("helper.v"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("offers to import a name that lives in another module", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const text = "using Code;\ndouble d = sqrt(4.0);\n";
        const file = project.setFile(path.join(dir, "import.v"), text);
        const offset = text.indexOf("sqrt");
        const actions = codeActions(project, file, rangeAt(file, offset), file.uri);
        const titles = actions.map((action) => action.title);
        assert.ok(titles.includes("Import 'using Code.math.*;'"), titles.join(", "));
        const edit = actions.find((action) => action.title.startsWith("Import"))?.edit?.changes?.[file.uri]?.[0];
        assert.equal(edit?.newText, "using Code.math.*;\n");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("offers to remove an unreachable switch case", { skip: !hasStdlib }, () => {
    const { project, dir } = setup();
    try {
        const text = `using Code;
int x = 2;
switch (x) {
    case 1:
        Debug.log("one");
    case 1:
        Debug.log("again");
}
`;
        const file = project.setFile(path.join(dir, "switch.v"), text);
        const diagnostic = semanticDiagnostics(project, file).find((d) =>
            d.message.startsWith("unreachable case"),
        );
        assert.ok(diagnostic, "expected an unreachable case warning");
        const remove = codeActions(project, file, diagnostic!.range, file.uri).find(
            (action) => action.title === "Remove unreachable case",
        );
        assert.ok(remove, "expected a removal action");
        const edit = remove!.edit!.changes![file.uri][0];
        assert.equal(edit.newText, "");
        assert.equal(edit.range.start.line, 5);
        assert.equal(edit.range.end.line, 7);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("offers to remove a dead default label", { skip: !hasStdlib }, () => {
    const { project, dir } = setup();
    try {
        const text = `using Code;
int x = 2;
switch (x) {
    case 1:
        Debug.log("one");
    default:
        Debug.log("A");
    default:
        Debug.log("B");
}
`;
        const file = project.setFile(path.join(dir, "defaults.v"), text);
        const diagnostic = semanticDiagnostics(project, file).find((d) =>
            d.message.startsWith("duplicate 'default'"),
        );
        assert.ok(diagnostic, "expected a duplicate default warning");
        // The dead label is the first default, not the live last one.
        assert.equal(diagnostic!.range.start.line, 5);
        const remove = codeActions(project, file, diagnostic!.range, file.uri).find(
            (action) => action.title === "Remove dead 'default'",
        );
        assert.ok(remove, "expected a removal action");
        const edit = remove!.edit!.changes![file.uri][0];
        assert.equal(edit.range.start.line, 5);
        assert.equal(edit.range.end.line, 7);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("keeps other statements when an inline case is removed", { skip: !hasStdlib }, () => {
    const { project, dir } = setup();
    try {
        const text = `using Code;
int x = 2;
switch (x) { case 1: Debug.log("a"); case 1: Debug.log("b"); }
`;
        const file = project.setFile(path.join(dir, "inline.v"), text);
        const diagnostic = semanticDiagnostics(project, file).find((d) =>
            d.message.startsWith("unreachable case"),
        );
        assert.ok(diagnostic, "expected an unreachable case warning");
        const remove = codeActions(project, file, diagnostic!.range, file.uri).find(
            (action) => action.title === "Remove unreachable case",
        );
        assert.ok(remove, "expected a removal action");
        const edit = remove!.edit!.changes![file.uri][0];
        const startOffset = file.index.offsetAt(edit.range.start.line, edit.range.start.character);
        const endOffset = file.index.offsetAt(edit.range.end.line, edit.range.end.character);
        const updated = text.slice(0, startOffset) + edit.newText + text.slice(endOffset);
        const written = project.setFile(path.join(dir, "inline2.v"), updated);
        assert.deepEqual(written.errors, []);
        assert.deepEqual(semanticDiagnostics(project, written), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("offers to remove an unused import", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const diagnostic = semanticDiagnostics(project, main).find((d) =>
            d.message.startsWith("unused import"),
        );
        assert.ok(diagnostic, "expected an unused import warning");
        const actions = codeActions(project, main, diagnostic!.range, main.uri);
        const remove = actions.find((action) => action.title.startsWith("Remove unused import"));
        assert.ok(remove, actions.map((action) => action.title).join(", "));
        const edit = remove?.edit?.changes?.[main.uri]?.[0];
        assert.equal(edit?.newText, "");
        assert.equal(edit?.range.start.line, 1);
        assert.equal(edit?.range.end.line, 2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
