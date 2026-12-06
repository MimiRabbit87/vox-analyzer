import assert from "node:assert/strict";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { organizeImports, renderUsing } from "../features/organize-imports";

function fileFor(text: string) {
    const project = new ProjectIndex({});
    const file = project.setFile("D:\\vox_projects\\vox_analyzer\\tmp\\organize-test.v", text);
    assert.deepEqual(file.errors, []);
    return file;
}

function sortedText(text: string): string | undefined {
    const file = fileFor(text);
    const edits = organizeImports(file);
    if (edits.length === 0) return undefined;
    assert.equal(edits.length, 1);
    return edits[0].newText;
}

test("sorts and de-duplicates imports", () => {
    assert.equal(
        sortedText(`using Code.math;
using Code;
using Code.math;
using Code;
`),
        "using Code;\nusing Code.math;",
    );
});

test("leaves an already organised file alone", () => {
    assert.equal(sortedText(`using Code;
using Code.math;
`), undefined);
});

test("imports with aliases and globs keep their spelling", () => {
    const file = fileFor(`using Code;
using Code.math.*;
`);
    const usings = file.using.map(renderUsing);
    // Both spellings map to the same canonical key, the source keeps its star.
    assert.deepEqual(usings, ["using Code;", "using Code.math;"]);
    assert.deepEqual(
        file.using.map((using) => file.text.slice(using.start, using.end)),
        ["using Code;", "using Code.math.*;"],
    );
});

test("stops at a blank line", () => {
    assert.equal(
        sortedText(`using Code.math;
using Code;

using Code.*;
`),
        "using Code;\nusing Code.math;",
    );
});

test("stops at a comment", () => {
    assert.equal(
        sortedText(`using Code.math;
// keep this next to math
using Code;
`),
        undefined,
    );
});

test("keeps CRLF line endings", () => {
    assert.equal(
        sortedText("using Code.math;\r\nusing Code;\r\n"),
        "using Code;\r\nusing Code.math;",
    );
});

test("does nothing when there are no imports", () => {
    assert.equal(sortedText("int main() { return 0; }\n"), undefined);
});
