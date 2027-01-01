import assert from "node:assert/strict";
import test from "node:test";
import { lex } from "../lexer/lexer";
import { parse } from "../parser/parser";
import { ClassDecl, FunctionDecl, VariableDecl } from "../parser/ast";

function parseText(text: string) {
    const { tokens, comments, errors: lexErrors } = lex(text);
    const { program, errors } = parse(text, tokens, comments);
    return { program, errors, lexErrors };
}

const SAMPLE = `using Code;
using Code.math;

@reactive class Player(Entity, Drawable) {
    public int hp = 100;
    private List<int> items = [];
    static const int MAX_HP = 999;
    signal died(int cause);

    self _init_(int hp) {
        self.hp = hp;
    }

    public void update(double dt) const {
        int i = 0;
        while (i < 10) { i++; }
        for (int j = 0; j < 3; j = j + 1) { }
        foreach (int? k; k in range(3)) {
            switch (k) {
                case 0: Debug.log("zero");
                case k when int && k > 1: Debug.log("big");
                default when k is null: Debug.log("null");
                default: break;
            }
        }
        try { raise ValueException("x"); }
        catch (ValueException e) { Debug.log(e); }
        finally { Debug.log("done"); }
        with (dt) { }
    }

    public int(int) adder = int(int x) => { return x + 1; };
}

enum Color { Red, Green = 5, Blue }

int global = (1, 2, 3).size();
tuple<int, string> t = (1, "a");
`;

test("parses a representative program without errors", () => {
    const { program, errors, lexErrors } = parseText(SAMPLE);
    assert.deepEqual(lexErrors, []);
    assert.deepEqual(errors, []);
    assert.equal(program.using.length, 2);
    assert.deepEqual(program.using[1].path, ["Code", "math"]);

    const cls = program.body.find((s) => s.kind === "class") as ClassDecl;
    assert.ok(cls, "class parsed");
    assert.equal(cls.name, "Player");
    assert.deepEqual(cls.bases.map((b) => b.name), ["Entity", "Drawable"]);
    assert.equal(cls.attributes.length, 1);
    assert.equal(cls.attributes[0].name, "reactive");

    const fields = cls.members.filter((m) => m.kind === "field");
    assert.ok(fields.length >= 3);
    const hp = fields[0];
    assert.equal(hp.declarators[0].name, "hp");
    assert.equal(hp.type?.name, "int");

    const methods = cls.members.filter((m) => m.kind === "function" || m.kind === "constructor");
    assert.equal(methods.length, 2);
    const ctor = methods[0] as FunctionDecl;
    assert.equal(ctor.kind, "constructor");
    assert.equal(ctor.name, "_init_");
});

test("parses foreach, switch guards and constraints", () => {
    const source = `
using Code;
using Code.edit;

int x -> edit.Range[0, 100];
switch (x) {
    case 1 when x > 0: return;
    case x when string: return;
    default: return;
}
`;
    const { program, errors } = parseText(source);
    assert.deepEqual(errors, []);
    const variable = program.body.find((s) => s.kind === "variable") as VariableDecl;
    assert.equal(variable.declarators[0].constraint?.className, "edit.Range");

    const sw = program.body.find((s) => s.kind === "switch");
    assert.ok(sw && sw.kind === "switch");
    assert.equal(sw.cases.length, 3);
    assert.equal(sw.cases[1].typeGuard?.name, "string");
});

test("parses lambdas, tuples and casts", () => {
    const source = `
using Code;
int(int) f = int(int x) => { return x + x; };
void g(int() cb) { cb(); }
tuple<int, string> t = (1, "a");
string s = (string)42;
`;
    const { errors, program } = parseText(source);
    assert.deepEqual(errors, []);
    assert.equal(program.body.length, 4);
    const fn = program.body[1] as FunctionDecl;
    assert.equal(fn.params[0].type?.name, "int");
});

test("recovers from a missing semicolon", () => {
    const source = `using Code;\nint a = 1\nint b = 2;\n`;
    const { program, errors } = parseText(source);
    assert.ok(errors.length > 0);
    // Recovery still yields both declarations.
    const variables = program.body.filter((s) => s.kind === "variable");
    assert.ok(variables.length >= 2, `got ${variables.length} variables`);
});

test("never hangs on truncated input", () => {
    const cases = [
        "class A {",
        "int x = ",
        "switch (x) { case",
        "foreach (int? i; i in",
        "template <typename T>",
        "int(int",
        "new Foo(",
    ];
    for (const source of cases) {
        const { program } = parseText(source);
        assert.equal(program.kind, "program");
    }
});

test("splitting >> yields two neighbouring > tokens", () => {
    const source = "class A { private Dict<string, FinalList<string>> x; }";
    const { tokens, comments } = lex(source);
    parse(source, tokens, comments);
    // Formatting and semantic tokens rebuild text from the token stream, so the
    // two closers must exist as separate tokens instead of one shifted token.
    const close = source.indexOf(">>");
    const covering = tokens
        .filter((token) => token.start >= close && token.end <= close + 2)
        .map((token) => [token.start, token.end, token.text]);
    assert.deepEqual(covering, [
        [close, close + 1, ">"],
        [close + 1, close + 2, ">"],
    ]);
});

test("reports a missing variable name once", () => {
    const source = `using Code;

template <typename T, typename Compare>
class Heap {
    public void f() {
        Heap<T, Compare> = Heap<T, Compare>();
    }
}
`;
    const { errors } = parseText(source);
    assert.deepEqual(
        errors.map((error) => error.message),
        ["Expected identifier after type 'Heap'"],
    );
});

test("requires parentheses around if and while conditions", () => {
    for (const [source, keyword] of [
        ["void f() { while true {} }", "while"],
        ["void f() { if true {} }", "if"],
    ]) {
        const { errors } = parseText(source);
        assert.deepEqual(
            errors.map((error) => error.message),
            [`Expected '(' after '${keyword}'`],
        );
    }
    assert.deepEqual(parseText("void f() { while (true) {} }").errors, []);
});
