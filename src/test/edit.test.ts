import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { highlightsAt, prepareRenameAt, referencesAt, renameAt } from "../features/references";
import { signatureHelpAt } from "../features/signature";
import { STDLIB, hasStdlib } from "./paths";

const HELPER = `int add(int a, int b) {
    return a + b;
}
`;

const MAIN = `using Code;
using Code.math;
using helper.*;

int local = 1;
int result = add(local, 2);
double x = math.sqrt(2.0);
`;

function setup(): {
    project: ProjectIndex;
    main: import("../index/declarations").FileDeclarations;
    helper: import("../index/declarations").FileDeclarations;
    dir: string;
} {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-"));
    fs.writeFileSync(path.join(dir, "helper.v"), HELPER, "utf8");
    fs.writeFileSync(path.join(dir, "main.v"), MAIN, "utf8");
    const project = new ProjectIndex({ stdlibPath: STDLIB, workspaceRoot: dir });
    const helper = project.setFile(path.join(dir, "helper.v"), HELPER);
    const main = project.setFile(path.join(dir, "main.v"), MAIN);
    return { project, main, helper, dir };
}

/** Offset inside the first character of the first occurrence of `needle`. */
function inside(text: string, needle: string, occurrence = 0): number {
    let index = -1;
    for (let i = 0; i <= occurrence; i++) index = text.indexOf(needle, index + 1);
    return index + 1;
}

function after(text: string, needle: string): number {
    return text.indexOf(needle) + needle.length;
}

test("finds references across workspace files", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = inside(MAIN, "add");
        const locations = referencesAt(project, main, offset, true);
        const files = locations.map((location) => decodeURIComponent(location.uri));
        assert.ok(files.some((file) => file.endsWith("/helper.v")), files.join(", "));
        assert.ok(files.some((file) => file.endsWith("/main.v")), files.join(", "));
        assert.ok(locations.length >= 2, `got ${locations.length}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("highlights occurrences in the current file", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = inside(MAIN, "local");
        const highlights = highlightsAt(project, main, offset);
        assert.ok(highlights.length >= 2, `got ${highlights.length}`);
        assert.ok(highlights.some((highlight) => highlight.kind === 3), "write highlight for declaration");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("renames a local without touching other scopes", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = inside(MAIN, "local");
        const edit = renameAt(project, main, offset, "counter");
        assert.ok(edit?.changes);
        const uris = Object.keys(edit!.changes!);
        assert.equal(uris.length, 1);
        assert.equal(edit!.changes![uris[0]].length, 2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("renames a function exported from a workspace module", { skip: !hasStdlib }, () => {
    const { project, helper, dir } = setup();
    try {
        const offset = inside(HELPER, "add");
        const prepared = prepareRenameAt(project, helper, offset);
        assert.ok(prepared);
        assert.equal(prepared!.placeholder, "add");
        const edit = renameAt(project, helper, offset, "sum");
        assert.ok(edit?.changes);
        const uris = Object.keys(edit!.changes!).map((uri) => decodeURIComponent(uri));
        assert.equal(uris.length, 2, uris.join(", "));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("refuses to rename standard library declarations", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = inside(MAIN, "sqrt");
        const prepared = prepareRenameAt(project, main, offset);
        assert.equal(prepared, null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("provides signature help for functions and constructors", { skip: !hasStdlib }, () => {
    const { project, main, dir } = setup();
    try {
        const offset = after(MAIN, "add(local,");
        const help = signatureHelpAt(project, main, offset);
        assert.ok(help);
        assert.equal(help!.signatures[0].label, "int add(int a, int b)");
        assert.equal(help!.activeParameter, 1);

        const sqrtOffset = after(MAIN, "math.sqrt(");
        const sqrtHelp = signatureHelpAt(project, main, sqrtOffset);
        assert.ok(sqrtHelp);
        assert.equal(sqrtHelp!.signatures[0].label, "double sqrt(double x)");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
