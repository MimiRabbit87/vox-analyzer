import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { InsertTextFormat } from "vscode-languageserver";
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

test("shows prototypes for built-in container methods", { skip: !hasStdlib }, () => {
    const source = `using Code;
template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    public void f() {
        self._inner.add(1);
    }
}
`;
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "hover-builtin-method.v"),
        source,
    );
    const text = hoverText(hoverAt(project, file, source.indexOf("add(1)") + 1));
    assert.match(text, /void add\(T value\)/);
    assert.match(text, /Built-in List method/);
});

test("shows hover information for built-in type keywords", { skip: !hasStdlib }, () => {
    const source = "using Code;\nint8 n = 1;\n";
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(path.join(process.cwd(), "tmp", "hover-builtin-type.v"), source);
    const text = hoverText(hoverAt(project, file, source.indexOf("int8") + 2));
    assert.match(text, /int8/);
    assert.match(text, /8-bit signed integer/);
    assert.match(text, /int8_t/);
});

test("hovers symbols named by [`...`] links in documentation comments", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "/-",
        "Example:",
        "```vox",
        "class Example {",
        "    int value = 42;",
        "}",
        "```",
        "-/",
        "void helper() {}",
        "",
        "class Example {}",
        "",
        "/- See [`helper`], [`Example`], [`push`], [`List`] and plain `push`. -/",
        "class Container {",
        "    /- Calls [`push`], [`self._inner`] and [`List.add`]. -/",
        "    private List<int> _inner;",
        "    void push(int value) {}",
        "}",
        "",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "hover-doc-links.v"),
        source,
    );
    const linkOffset = (name: string, from = 0): number => {
        const at = source.indexOf(`[\`${name}\`]`, from);
        assert.ok(at >= 0, `missing link ${name}`);
        return at + 2 + Math.floor(name.length / 2);
    };

    assert.match(
        hoverText(hoverAt(project, file, linkOffset("helper"))),
        /void helper\(\)/,
    );
    assert.match(
        hoverText(hoverAt(project, file, linkOffset("Example"))),
        /class Example/,
    );
    assert.match(
        hoverText(hoverAt(project, file, linkOffset("push"))),
        /void push\(int value\)/,
    );
    assert.match(
        hoverText(hoverAt(project, file, linkOffset("List"))),
        /Mutable built-in list/,
    );
    assert.match(
        hoverText(hoverAt(project, file, linkOffset("self._inner"))),
        /List<int> _inner/,
    );
    assert.match(
        hoverText(hoverAt(project, file, linkOffset("List.add"))),
        /void add\(T value\)/,
    );
    assert.match(
        hoverText(hoverAt(project, file, linkOffset("List.add"))),
        /Built-in List method/,
    );

    // Code fences and ordinary inline code stay color-only: no hover targets.
    const fenceOffset = source.indexOf("int value = 42;") + "int ".length + 1;
    assert.equal(hoverAt(project, file, fenceOffset), null);
    const plainOffset = source.indexOf("plain `push`") + "plain `".length + 1;
    assert.equal(hoverAt(project, file, plainOffset), null);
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
    assert.equal(edit.newText, "class ");
    assert.equal(source.slice(0, start) + edit.newText + source.slice(end), source + " ");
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
        "using Code;\nusing Code.math;\nmath.sqrt()",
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

test("offers multi-character template parameters", { skip: !hasStdlib }, () => {
    const source = [
        "using Code;",
        "template <typename T, typename Compare>",
        "class Heap {",
        "    public void f(Compare cmp) {",
        "        C",
        "    }",
        "}",
        "",
    ].join("\n");
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-template-params.v"),
        source,
    );
    const offset = source.indexOf("        C") + "        C".length;
    const items = completionAt(project, file, offset);
    const labels = items.map((item) => item.label);
    assert.ok(labels.includes("Compare"), labels.join(", "));
    assert.ok(labels.includes("T"));
    const compare = items.find((item) => item.label === "Compare");
    assert.ok(compare);
    assert.equal(compare.detail, "template type parameter");
    const edit = compare.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    const start = file.index.offsetAt(edit.range.start.line, edit.range.start.character);
    const end = file.index.offsetAt(edit.range.end.line, edit.range.end.character);
    assert.equal(source.slice(start, end), "C");
    assert.equal(
        source.slice(0, start) + edit.newText + source.slice(end),
        source.replace("        C\n", "        Compare\n"),
    );
});

test("completes built-in List methods on a field", { skip: !hasStdlib }, () => {
    for (const expression of ["self._inner.", "_inner."]) {
        const source = `using Code;
template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    public void f() {
        ${expression}
    }
}
`;
        const project = new ProjectIndex({ stdlibPath: STDLIB });
        const file = project.setFile(
            path.join(process.cwd(), "tmp", "completion-list-builtin.v"),
            source,
        );
        const offset = source.indexOf(expression) + expression.length;
        const labels = completionAt(project, file, offset).map((item) => item.label);
        for (const name of ["add", "remove", "insert", "size", "contains", "indexOf", "slice"]) {
            assert.ok(labels.includes(name), `${expression} missing ${name}: ${labels.join(", ")}`);
        }
    }
});

test("completes built-in Dict methods", { skip: !hasStdlib }, () => {
    const source = `using Code;
Dict<string, int> counts;
void f() {
    counts.
}
`;
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-dict-builtin.v"),
        source,
    );
    const offset = source.indexOf("counts.") + "counts.".length;
    const labels = completionAt(project, file, offset).map((item) => item.label);
    for (const name of ["add", "get", "contains", "keys", "values", "size"]) {
        assert.ok(labels.includes(name), `missing ${name}: ${labels.join(", ")}`);
    }
});

test("method completions insert parentheses and place the cursor inside", { skip: !hasStdlib }, () => {
    const source = `using Code;
template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    public void f() {
        self._inner.
    }
}
`;
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-snippet.v"),
        source,
    );
    const offset = source.indexOf("self._inner.") + "self._inner.".length;
    const add = completionAt(project, file, offset, { snippets: true }).find(
        (item) => item.label === "add",
    );
    assert.ok(add);
    assert.equal(add.insertTextFormat, InsertTextFormat.Snippet);
    const edit = add.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    assert.equal(edit.newText, "add($0)");
});

test("does not add parentheses when they already follow the method", { skip: !hasStdlib }, () => {
    const source = `using Code;
template <typename T>
class Heap {
    private List<T> _inner;
    public void f() {
        self._inner.size();
    }
}
`;
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const file = project.setFile(
        path.join(process.cwd(), "tmp", "completion-existing-parens.v"),
        source,
    );
    const offset = source.indexOf("size()") + "size".length;
    const size = completionAt(project, file, offset, { snippets: true }).find(
        (item) => item.label === "size",
    );
    assert.ok(size);
    assert.equal(size.insertTextFormat, undefined);
    const edit = size.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    assert.equal(edit.newText, "size");
});

test("keyword completions add a trailing space", { skip: !hasStdlib }, () => {
    const { project, file } = setup();
    const offset = SOURCE.indexOf("self.hp = self.hp") + 3;
    const publicItem = completionAt(project, file, offset).find(
        (item) => item.label === "public",
    );
    assert.ok(publicItem);
    const edit = publicItem.textEdit;
    assert.ok(edit && !Array.isArray(edit) && "range" in edit);
    assert.equal(edit.newText, "public ");

    const keywordText = (label: string): string | undefined => {
        const item = completionAt(project, file, offset).find((entry) => entry.label === label);
        const textEdit = item?.textEdit;
        return textEdit && !Array.isArray(textEdit) && "range" in textEdit
            ? textEdit.newText
            : undefined;
    };
    assert.equal(keywordText("true"), "true");
    assert.equal(keywordText("false"), "false");
    assert.equal(keywordText("null"), "null");
    assert.equal(keywordText("int8"), "int8");
});

test("reports unresolved imports", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", "bad-import.v");
    const file = project.setFile(filePath, "using Code;\nusing Code.doesNotExist;\n");
    const errors = project.importsFor(file).errors;
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Cannot find module 'Code\.doesNotExist'/);
});
