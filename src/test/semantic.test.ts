import assert from "node:assert/strict";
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

test("replaces an already typed word instead of appending it", { skip: !hasStdlib }, () => {
    const source = "using Code;\n\nclass Player { }\nclass";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-replace.v"),
        source,
    );
    const classItem = completionAt(project, file, source.length).find(
        (item) => item.label === "class",
    );
    assert.ok(classItem);
    const edit = classItem.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    const start = file.index.offsetAt(edit.range.start.line, edit.range.start.character);
    const end = file.index.offsetAt(edit.range.end.line, edit.range.end.character);
    assert.equal(source.slice(start, end), "class");
    assert.equal(source.slice(0, start) + edit.newText + source.slice(end), source);
});

test("replaces a partially typed member name", { skip: !hasStdlib }, () => {
    const source = "using Code;\nusing Code.math;\nmath.sq";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-member.v"),
        source,
    );
    const sqrt = completionAt(project, file, source.length).find(
        (item) => item.label === "sqrt",
    );
    assert.ok(sqrt);
    const edit = sqrt.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    const start = file.index.offsetAt(edit.range.start.line, edit.range.start.character);
    const end = file.index.offsetAt(edit.range.end.line, edit.range.end.character);
    assert.equal(source.slice(start, end), "sq");
    assert.equal(
        source.slice(0, start) + edit.newText + source.slice(end),
        "using Code;\nusing Code.math;\nmath.sqrt",
    );
});

test("replaces a partially typed module import", { skip: !hasStdlib }, () => {
    const source = "using Code.ma";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-module.v"),
        source,
    );
    const mathModule = completionAt(project, file, source.length).find(
        (item) => item.label === "Code.math",
    );
    assert.ok(mathModule);
    const edit = mathModule.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    const start = file.index.offsetAt(edit.range.start.line, edit.range.start.character);
    const end = file.index.offsetAt(edit.range.end.line, edit.range.end.character);
    assert.equal(source.slice(start, end), "Code.ma");
    assert.equal(
        source.slice(0, start) + edit.newText + source.slice(end),
        "using Code.math",
    );
});

test("does not complete inside comments", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "class Player {",
        "    void f() {",
        "        // line comment",
        "        /- doc comment -/",
        "        /* block comment */",
        "        int x = 1;",
        "    }",
        "}",
        "/- unterminated doc comment",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-comment.v"),
        source,
    );
    const inside = [
        source.indexOf("// line comment") + "// line comment".length,
        source.indexOf("/- doc comment -/") + "/- doc comment".length,
        source.indexOf("/* block comment */") + "/* block comment".length,
        source.length,
    ];
    for (const offset of inside) {
        assert.deepEqual(completionAt(project, file, offset), []);
    }
    const codeOffset = source.indexOf("int x = 1;") + "int".length;
    assert.ok(completionAt(project, file, codeOffset).length > 0);
});

test("offers the template and access keywords", { skip: !hasStdlib }, () => {
    const { project, file } = setup();
    const offset = SOURCE.indexOf("self.hp = self.hp") + 3;
    const labels = completionAt(project, file, offset).map((item) => item.label);
    for (const keyword of [
        "template",
        "typename",
        "friend",
        "modify",
        "ref",
        "weak",
        "Append",
        "CanAppend",
    ]) {
        assert.ok(labels.includes(keyword), keyword);
    }
});

test("offers class magic methods at member level", { skip: !hasStdlib }, () => {
    const source = "using Code;\nclass Heap {\n    \n}\n";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-magic.v"),
        source,
    );
    const offset = source.indexOf("    \n") + 4;
    const labels = completionAt(project, file, offset).map((item) => item.label);
    assert.ok(labels.includes("_init_"), labels.join(", "));
    assert.ok(labels.includes("_new_"));
    assert.ok(labels.includes("_string_"));
    assert.ok(labels.includes("_begin_"));
});

test("does not offer magic method declarations inside a method body", { skip: !hasStdlib }, () => {
    const source = "using Code;\nclass Heap {\n    void f() {\n        \n    }\n}\n";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-magic-body.v"),
        source,
    );
    const offset = source.indexOf("        \n") + 8;
    const labels = completionAt(project, file, offset).map((item) => item.label);
    assert.ok(!labels.includes("_init_"), labels.join(", "));
});

test("reports unresolved imports", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "bad-import.v");
    const file = project.setFile(filePath, "using Code;\nusing Code.doesNotExist;\n");
    const errors = project.importsFor(file).errors;
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Cannot find module 'Code\.doesNotExist'/);
});
