import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { completionAt } from "../features/completion";
import { definitionAt } from "../features/definition";
import { hoverAt } from "../features/hover";
import { ProjectIndex } from "../index/project";

import { STDLIB, hasStdlib } from "./paths";

const SOURCE = `using Code;
using Code.math;

class Player {
    public int hp = 100;

    void heal(int amount) {
        self.hp = self.hp + amount;
    }
}

double x = math.sqrt(2.0);
int[] ys = range(3);
Player p = new Player();
Debug.log(p.hp);
`;

function setup() {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "semantic.v");
    const file = project.setFile(filePath, SOURCE);
    const offsetAfter = (needle: string): number => SOURCE.indexOf(needle) + needle.length;
    return { project, file, offsetAfter };
}

function hoverText(hover: ReturnType<typeof hoverAt>): string {
    return hover ? (hover.contents as { value: string }).value : "";
}

test("resolves member access on a module alias", { skip: !hasStdlib }, () => {
    const { project, file, offsetAfter } = setup();
    const text = hoverText(hoverAt(project, file, offsetAfter("math.sqrt")));
    assert.match(text, /double sqrt\(double x\)/);
    assert.match(text, /Newton/);
    assert.match(text, /module `Code\.math`/);
});

test("resolves flat imports from the standard library", { skip: !hasStdlib }, () => {
    const { project, file, offsetAfter } = setup();
    const rangeHover = hoverText(hoverAt(project, file, offsetAfter("range")));
    assert.match(rangeHover, /FinalList<int> range/);
    assert.match(rangeHover, /整数序列/);

    const logHover = hoverText(hoverAt(project, file, offsetAfter("Debug.log")));
    assert.match(logHover, /void log\(string texts/);
});

test("goes to definition in another file", { skip: !hasStdlib }, () => {
    const { project, file, offsetAfter } = setup();
    const location = definitionAt(project, file, offsetAfter("sqrt"));
    assert.ok(location);
    const loc = Array.isArray(location) ? location[0] : location;
    assert.match(decodeURIComponent(loc.uri), /Code\/math\.v$/);
});

test("completes module members after a dot", { skip: !hasStdlib }, () => {
    const { project, file } = setup();
    const offset = SOURCE.indexOf("math.sqrt") + "math.".length;
    const items = completionAt(project, file, offset);
    const labels = items.map((item) => item.label);
    assert.ok(labels.includes("sqrt"), labels.slice(0, 20).join(", "));
    assert.ok(labels.includes("PI"));
    assert.ok(items.some((item) => item.detail?.includes("double sqrt")));
});

test("completes class members after self", { skip: !hasStdlib }, () => {
    const { project, file } = setup();
    const offset = SOURCE.indexOf("self.hp") + "self.".length;
    const items = completionAt(project, file, offset);
    const labels = items.map((item) => item.label);
    assert.ok(labels.includes("hp"), labels.join(", "));
    assert.ok(labels.includes("heal"));
});

test("completes locals and parameters", { skip: !hasStdlib }, () => {
    const { project, file } = setup();
    const offset = SOURCE.indexOf("self.hp = self.hp") + 3;
    const items = completionAt(project, file, offset);
    const labels = items.map((item) => item.label);
    assert.ok(labels.includes("amount"));
    assert.ok(labels.includes("hp"));
    assert.ok(labels.includes("Player"));
});

test("reports unresolved imports", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "bad-import.v");
    const file = project.setFile(filePath, "using Code;\nusing Code.doesNotExist;\n");
    const errors = project.importsFor(file).errors;
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Cannot find module 'Code\.doesNotExist'/);
});
