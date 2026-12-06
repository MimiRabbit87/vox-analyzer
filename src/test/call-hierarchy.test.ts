import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import {
    incomingCalls,
    outgoingCalls,
    prepareCallHierarchy,
} from "../features/call-hierarchy";

const HELPER = `int double_(int value) {
    return value * 2;
}

int helperTwo(int value) {
    return double_(value) + 1;
}
`;

const MAIN = `using helper.*;

int compute(int n) {
    return double_(n) + helperTwo(n);
}

int main_() {
    int a = compute(3);
    return a;
}
`;

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vox-lsp-calls-"));
    fs.writeFileSync(path.join(dir, "helper.v"), HELPER, "utf8");
    fs.writeFileSync(path.join(dir, "main.v"), MAIN, "utf8");
    const project = new ProjectIndex({ workspaceRoot: dir });
    const main = project.setFile(path.join(dir, "main.v"), MAIN);
    // `compute` is declared on line 3 (1-based), after the import.
    const offset = MAIN.indexOf("compute") + 2;
    return { project, main, dir, offset };
}

test("prepares a call hierarchy item for the function under the cursor", () => {
    const { project, main, dir, offset } = setup();
    try {
        const items = prepareCallHierarchy(project, main, offset);
        assert.equal(items.length, 1);
        assert.equal(items[0].name, "compute");
        assert.equal(items[0].detail, "int compute(int n)");
        assert.deepEqual(items[0].data, { filePath: main.path, nameStart: MAIN.indexOf("compute") });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("finds incoming calls from other functions", () => {
    const { project, main, dir, offset } = setup();
    try {
        const [item] = prepareCallHierarchy(project, main, offset);
        const incoming = incomingCalls(project, main, item);
        assert.deepEqual(
            incoming.map((call) => call.from.name),
            ["main_"],
        );
        assert.equal(incoming[0].fromRanges.length, 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("finds outgoing calls, including ones in other files", () => {
    const { project, main, dir, offset } = setup();
    try {
        const [item] = prepareCallHierarchy(project, main, offset);
        const outgoing = outgoingCalls(project, main, item);
        assert.deepEqual(
            outgoing.map((call) => call.to.name).sort(),
            ["double_", "helperTwo"],
        );
        assert.ok(outgoing.every((call) => call.to.uri.endsWith("helper.v")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("ignores positions that are not callable", () => {
    const { project, main, dir } = setup();
    try {
        const offset = MAIN.indexOf("int a") + 1;
        assert.deepEqual(prepareCallHierarchy(project, main, offset), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
