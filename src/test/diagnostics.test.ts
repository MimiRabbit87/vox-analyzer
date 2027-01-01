import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { ProjectIndex } from "../index/project";
import { semanticDiagnostics } from "../analysis/checker";
import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";

import { STDLIB, hasStdlib } from "./paths";

const SOURCE = `using Code;
using Code.math;

class Player {
    public int hp = 1;
    public void heal(int amount) { self.hp = self.hp + amount; }
}

Player p = new Player();
int a = missing(1);
int b = p.nope;
double c = math.sqrt(1.0, 2.0);
int d = p.heal();
Debug.log(p.hp);
`;

function check(text: string): string[] {
    return checkSeverities(text)
        .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
        .map((diagnostic) => diagnostic.message);
}

/** Every diagnostic, warnings included. */
function checkAll(text: string): string[] {
    return checkSeverities(text).map((diagnostic) => diagnostic.message);
}

function checkSeverities(text: string): Diagnostic[] {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const filePath = path.join(process.cwd(), "tmp", `diag-${Math.random().toString(36).slice(2)}.v`);
    const file = project.setFile(filePath, text);
    return semanticDiagnostics(project, file);
}

test("reports unknown names, members and arity", { skip: !hasStdlib }, () => {
    const messages = check(SOURCE);
    assert.ok(messages.some((message) => message.includes("'missing' is not defined")), messages.join("\n"));
    assert.ok(messages.some((message) => message.includes("class 'Player' has no member 'nope'")));
    assert.ok(messages.some((message) => message.includes("'sqrt' expects 1 argument(s), but got 2")));
    assert.ok(messages.some((message) => message.includes("'heal' expects 1 argument(s), but got 0")));
});

test("accepts builtin exceptions, generic params and generic calls", { skip: !hasStdlib }, () => {
    const messages = check(`using Code;

template <typename T>
class Box {
    public T value;
    self _init_(T v) { self.value = v; }
}

template <typename T>
T pick(T value) { return value; }

Box<int> b = new Box<int>(3);
int x = pick<int>(3);
if (x < 0) { raise ValueException("negative"); }
`);
    assert.deepEqual(messages, []);
});

test("no false positives on the standard library", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const failures: string[] = [];
    for (const name of ["math.v", "json.v", "argparse.v", "asyncio.v", "system\\_init_.v", "window\\ui.v"]) {
        const filePath = path.join(STDLIB, name);
        const file = project.getFile(filePath);
        if (!file) continue;
        if (file.errors.length > 0) continue;
        for (const diagnostic of semanticDiagnostics(project, file)) {
            failures.push(`${name}: ${diagnostic.message}`);
        }
    }
    assert.deepEqual(failures, []);
});

test("semantic checks are suppressed when imports fail", { skip: !hasStdlib }, () => {
    const messages = check("using Code;\nusing Code.doesNotExist;\nint x = totallyUnknown();\n");
    assert.deepEqual(messages, []);
});

test("reports unknown types", { skip: !hasStdlib }, () => {
    const messages = check(`using Code;
class Player {
    public void heal(int amount) { }
}
Playr p = new Player();
Player other = new Layr();
List<Playr> items = {};
Player q = new Player();
`);
    assert.ok(messages.includes("unknown type 'Playr'"), messages.join("\n"));
    assert.ok(messages.includes("unknown type 'Layr'"), messages.join("\n"));
});

test("accepts template parameters and imported types", { skip: !hasStdlib }, () => {
    const messages = check(`using Code;
using Code.math;
template <typename T>
class Box {
    public T value;
    public List<T> all = {};
}
class Player { }
Player p = new Player();
List<Player> players = {};
math.Vector2 v = math.Vector2(0.0, 0.0);
`);
    assert.deepEqual(messages, []);
});

test("reports unused imports as warnings", { skip: !hasStdlib }, () => {
    const messages = checkAll(`using Code;
using Code.math;
int x = 1;
`);
    assert.deepEqual(messages, ["unused import 'Code.math'"]);
});

test("does not report imports that are used", { skip: !hasStdlib }, () => {
    assert.deepEqual(
        checkAll(`using Code;
using Code.math;
FinalList<int> xs = range(3);
double y = math.PI;
`),
        [],
    );
});

test("reports duplicate declarations", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`void f(int a, int a) { }
void g() {
    int x = 1;
    int x = 2;
}
class A {
    public int field = 1;
    public int field = 2;
    public void m(int a) { }
    public void m(int b) { }
}
class A { }
enum E { A, A }
`), [
        "duplicate parameter 'a'",
        "duplicate local 'x'",
        "duplicate field 'field'",
        "duplicate method 'm' with the same parameters",
        "duplicate type 'A'",
        "duplicate enum member 'A'",
    ]);
});

test("allows shadowing in a nested block and real overloads", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class A {
    public void f(int a) { }
    public void f(string a) { }
}
void g() {
    int a = 1;
    if (a > 0) {
        int a = 2;
    }
}
`), []);
});

test("reports writes to const declarations", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class A {
    const int MAX = 1;
    public void f() {
        const int LOCAL = 2;
        self.MAX = 3;
        LOCAL = 4;
    }
}
`), ["cannot assign to const field 'A.MAX'", "cannot assign to const variable 'LOCAL'"]);
});

test("enforces const methods and const objects", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Box {
    public int x = 0;
    public int get() const { return self.x; }
    public void set(int v) { self.x = v; }
    public void bad() const { self.set(1); }
    public void worse() const { self.x = 2; }
}

const Box b = new Box();
int v = b.get();
b.set(2);
b.x = 3;

const List<int> xs = [1, 2];
xs.add(3);
int n = xs.size();
xs[0] = 9;

class Ctor {
    self _init_() const { }
}
`), [
        "cannot call non-const method 'set' on a const Box — mark the method as 'const' if it does not modify self",
        "cannot assign to 'x' inside a const method",
        "cannot call non-const method 'set' on a const Box — mark the method as 'const' if it does not modify self",
        "cannot assign to const variable 'b'",
        "cannot call mutating method 'add' on a const value",
        "cannot assign to const variable 'xs'",
        "constructor cannot be declared const",
    ]);
});

test("reports return and initializer type mismatches", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`int wrong() { return "text"; }
int missing() { int x = 1; }
void extra() { return 1; }
int bare() { return; }
int value = "text";
`), [
        "cannot return 'string' from 'wrong', which returns 'int'",
        "function 'missing' declared to return 'int' must return a value",
        "'extra' returns nothing, but a value was given",
        "'bare' must return a value of type 'int'",
        "cannot assign 'string' to 'int'",
    ]);
});

test("requires a return on every path", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`int partial(int n) {
    if (n > 0) {
        return 1;
    }
}
int loopOnly(int n) {
    while (n > 0) {
        return 1;
    }
}
int bothBranches(int n) {
    if (n > 0) {
        return 1;
    } else {
        return 2;
    }
}
int raises(int n) {
    if (n > 0) {
        return 1;
    }
    raise ValueException("boom");
}
int switchy(int n) {
    switch (n) {
        case 1:
            return 1;
        default:
            return 2;
    }
}
`), [
        "function 'partial' declared to return 'int' must return a value",
        "function 'loopOnly' declared to return 'int' must return a value",
        // The compiler does not count a fully-returning switch as an exit.
        "function 'switchy' declared to return 'int' must return a value",
    ]);
});

test("accepts numeric conversions, nullables and comparisons", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class A { }
A? make() { return new A(); }
double fromInt() { return 1; }
bool compare(int a, int b) { return a == b; }
int raised() { raise ValueException("boom"); }
`), []);
});

test("checks index expressions", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`List<int> xs = [1, 2];
int i = 0;
int ok = xs[i];
int bad = xs["a"];
int worse = xs[1.5];
int[] array = [1, 2];
int badArray = array["a"];
Dict<string, int> dict = {};
int okKey = dict["a"];
int badKey = dict[1];
string text = "abc";
char letter = text[1];
tuple<int, string> pair = (1, "a");
int okTuple = pair[0];
`), [
        "list index must be an integer, not 'string'",
        "list index must be an integer, not 'double'",
        "list index must be an integer, not 'string'",
        "dict key must be 'string', not 'int'",
    ]);
});

test("checks tuple indexes are constant", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`tuple<int, string> pair = (1, "a");
int i = 0;
int broken = pair[i];
`), ["tuple index must be a constant integer (^_^|||)"]);
});

test("checks weak fields", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Node { }
class Holder {
    public weak Node node = null;
}
class Broken {
    public weak int count = 0;
}
Holder h = new Holder();
Node n = new Node();
h.node = n;
`), ["'weak' expects a class type, but 'int' is a primitive type"]);
});

test("rejects narrowing FinalList back to List", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`FinalList<int> fin = [1, 2];
List<int> plain = fin;
List<int> alsoPlain = [1, 2];
FinalList<int> alsoFin = alsoPlain;
`), ["cannot assign 'FinalList<int>' to 'List<int>'"]);
});

test("checks Append class restrictions", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Plain {
    public int hp = 1;
}
Append class Plain {
    public void heal(int n) { }
}
CanAppend class Player {
    public int hp = 1;
}
Append class Player {
    public int mana = 0;
}
Append class Player {
    self _init_() { }
}
Append class Player {
    public void hit(int n) { }
}
Append class Player {
    public void hit(int n) { }
}
`), [
        "cannot 'Append' to class 'Plain': it is not declared as 'CanAppend'",
        "Append block cannot declare fields",
        "Append block cannot define constructor",
        "Append method 'Player.hit()' with the same signature is already defined",
    ]);
});

test("warns about unused private fields", { skip: !hasStdlib }, () => {
    assert.deepEqual(warnings(`class Player {
    private int hp = 1;
    private int mana = 2;
    private int _cached = 3;
    public int getHp() { return self.hp; }
    public void setMana(int v) { self.mana = v; }
}
`), []);
    assert.deepEqual(warnings(`class Player {
    private int hp = 1;
    private int mana = 2;
    public int getHp() { return self.hp; }
}
`), ["private field 'mana' is never used"]);
});

test("checks raise targets", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class NotAnError { }
class MyError(Exception) { }

void goodBuiltin() {
    raise ValueException("boom");
}
void goodCustom() {
    raise MyError("boom");
}
void badClass() {
    raise NotAnError("boom");
}
void badVariable() {
    string msg = "boom";
    raise msg;
}
void badCaught() {
    try {
        raise ValueException("x");
    } catch (ValueException e) {
        raise e;
    }
}
void badBare() {
    raise ValueException;
}
`), [
        "'NotAnError' is not a known exception type",
        "'msg' is not a known exception type",
        "'e' is not a known exception type",
        'raise expects a constructor call, e.g. raise ValueException("...")',
    ]);
});

test("produces no errors for the whole standard library", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const files: string[] = [];
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith(".v")) files.push(full);
        }
    };
    walk(STDLIB);
    assert.ok(files.length >= 32, `expected the stdlib, found ${files.length} files`);
    for (const filePath of files) {
        const file = project.setFile(filePath, fs.readFileSync(filePath, "utf8"));
        const errors = semanticDiagnostics(project, file)
            .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
            .map((diagnostic) => diagnostic.message);
        assert.deepEqual(errors, [], path.basename(filePath));
    }
});

test("checks override declarations against the base class", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Animal {
    public void speak(int n) { }
}
class Dog(Animal) {
    public override void speak(int n) { }
    public override void bark(int n) { }
    public override void speak(string n) { }
}
`), [
        "'bark' is marked override but no base class declares it",
        "override of 'speak' does not match the base signature (string)",
    ]);
});

test("enforces private and protected members", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Animal {
    protected int legs = 4;
    private int secret_ = 1;
    public int inside() { return self.secret_ + self.legs; }
}
class Dog(Animal) {
    public int count() { return self.legs; }
}
class Rock {
    public int count(Animal animal) { return animal.legs; }
}
int peek(Animal animal) { return animal.secret_; }
`), [
        "'legs' is protected in 'Animal' and is not accessible from 'Rock'",
        "'secret_' is private in 'Animal' and is not accessible here",
    ]);
});

test("type-checks assignment to existing variables and fields", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class A {
    public int value = 1;
}
void f(A a) {
    int x = 1;
    x = "text";
    a.value = "text";
    x = 2;
}
`), ["cannot assign 'string' to 'int'", "cannot assign 'string' to 'int'"]);
});

test("type-checks compound assignments", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`void f() {
    int n = 1;
    string s = "a";
    n += 2;
    s += "b";
    s += 'c';
    n += "x";
    s += 1;
}
`), [
        "invalid operands to '+=' ('int' and 'string')",
        "invalid operands to '+=' ('string' and 'int')",
    ]);
});

/** Warnings only, without the unused-import advice every sample would get. */
function warnings(text: string): string[] {
    return checkSeverities(text)
        .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Warning)
        .map((diagnostic) => diagnostic.message)
        .filter((message) => !message.startsWith("unused import"));
}

test("warns about nullable values that are dereferenced without a check", { skip: !hasStdlib }, () => {
    assert.deepEqual(warnings(`class A { public int x = 1; }
int unguarded(A? maybe) { return maybe.x; }
int guarded(A? maybe) {
    if (maybe != null) {
        return maybe.x;
    }
    return 0;
}
int earlyReturn(A? maybe) {
    if (maybe == null) {
        return 0;
    }
    return maybe.x;
}
int plain(A a) { return a.x; }
`), ["'maybe' is 'A?' and may be null here"]);
});

test("tracks simple null assignments before a dereference", { skip: !hasStdlib }, () => {
    assert.deepEqual(warnings(`class A { public int x = 1; }
int assigned() {
    A? a = null;
    a = new A();
    return a.x;
}
int assignedNullable(A? source) {
    A? a = new A();
    a = source;
    return a.x;
}
int conditional(bool flag) {
    A? a = null;
    if (flag) { a = new A(); }
    return a.x;
}
`), ["'a' is 'A?' and may be null here", "'a' is 'A?' and may be null here"]);
});

test("checks the return type of an override", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Animal {
    public int weight() { return 1; }
}
class Dog(Animal) {
    public override string weight() { return "x"; }
}
`), ["override of 'weight' returns 'string' but the base returns 'int'"]);
});

test("warns about unused locals", { skip: !hasStdlib }, () => {
    const messages = checkAll(`void f() {
    int unused = 1;
    int used = 2;
    used = used + 1;
    int _ignored = 3;
}
`);
    assert.deepEqual(messages, ["local 'unused' is never used"]);
});

test("warns about duplicate imports", { skip: !hasStdlib }, () => {
    const messages = checkAll(`using Code;
using Code.math;
using Code.math;
FinalList<int> xs = range(3);
double y = math.PI;
`);
    assert.ok(messages.includes("duplicate import 'Code.math'"), messages.join("\n"));
});

test("reports code after a return as unreachable", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`int f() {
    return 1;
    return 2;
}
`), ["unreachable statement"]);
    // `raise` is not terminating for this check: Vox uses `raise` + `return`.
    assert.deepEqual(check(`int f() {
    raise ValueException("boom");
    return 1;
}
`), []);
});

test("checks the arity of built-in generic types", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`List<int, string> bad = {};
Dict<string> alsoBad = {};
List<int> good = {};
Dict<string, int> alsoGood = {};
`), [
        "'List' expects 1 type argument(s), but got 2",
        "'Dict' expects 2 type argument(s), but got 1",
    ]);
});

test("checks that conditions are bool", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`void bad(int n, string s) {
    if (n) { }
    while (s) { }
}
void good(bool flag, int a, int b) {
    if (flag) { }
    if (a == b) { }
    if (a > 0 && flag) { }
}
`), [
        "condition must be 'bool', but it is 'int'",
        "condition must be 'bool', but it is 'string'",
    ]);
});

test("enforces static and instance scope", { skip: !hasStdlib }, () => {
    const messages = check(`class Counter {
    int value = 0;

    public int get() {
        return self.value;
    }

    public static int make() {
        return 1;
    }

    public static void reset() {
        self.value = 0;
        value = 0;
        get();
    }
}

Counter counter = new Counter();
int a = Counter.make();
int b = Counter.value;
int c = Counter.get();
int d = counter.make();
int e = a + d;
`).sort();
    assert.deepEqual(messages, [
        "'self' is not available in static method 'reset'",
        "instance member 'get' cannot be accessed through the class name 'Counter'",
        "instance member 'get' cannot be used in static method 'reset'",
        "instance member 'value' cannot be accessed through the class name 'Counter'",
        "instance member 'value' cannot be used in static method 'reset'",
    ].sort());
});

test("accepts static access in the shapes the compiler allows", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Counter {
    static int total = 0;
    int value = 0;

    public int get() { return value; }

    public static void bump() {
        total += 1;
        Counter.total += 1;
    }

    public static Counter make() { return new Counter(); }
}

int a = Counter.total;
Counter counter = new Counter();
int b = counter.total;
int c = counter.get();
int d = Counter.make().get();
int e = a + b + c + d;
`), []);
});

test("checks self, super, other and the entry point", { skip: !hasStdlib }, () => {
    const messages = check(`void main() { }

class Base {
    public int y = 1;
}

class Child(Base) {
    public static void s() {
        super.y = 1;
    }

    public void f() {
        other.x = 1;
        super.y = 2;
    }
}

class NoBase {
    public void f() {
        super.y = 1;
    }
}

int outside() {
    self.x = 1;
    return 0;
}
`).sort();
    assert.deepEqual(messages, [
        "'main' is a reserved entry point in Vox; top-level statements are executed automatically",
        "'other' can only be used inside an 'Append class' block",
        "'self' can only be used inside a class method",
        "'super' can only be used inside a class with a base class",
        "instance member 'y' cannot be used in static method 's'",
    ].sort());
});

test("rejects new on primitives and built-in containers", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Player {
    public int hp = 1;
}
Player good = new Player();
int bad = new int(3);
List<int> worse = new List<int>();
`), [
        "'new' expects a class name, but 'int' is a primitive type",
        "'new' expects a class name, but 'List' is a built-in container",
    ]);
});

test("compares generic type arguments", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`List<int> ints = [];
List<string> texts = ints;
Dict<string, int> counts = {};
Dict<string, string> labels = counts;
`), ["cannot assign 'List<int>' to 'List<string>'", "cannot assign 'Dict<string, int>' to 'Dict<string, string>'"]);
});

test("rejects raw built-in containers assigned to parameterized ones", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`List<int> ints = List();
Dict<string, int> counts = Dict();
`), ["cannot assign 'List' to 'List<int>'", "cannot assign 'Dict' to 'Dict<string, int>'"]);

    assert.deepEqual(
        check(`template <typename T>
class Heap {
    private List<T> _inner;
    public self _init_() {
        self._inner = List();
    }
}
`),
        ["cannot assign 'List' to 'List<T>'"],
    );
});

test("accepts explicit and literal generic containers", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`List<int> ints = List<int>();
List<int> literal = [];
Dict<string, int> counts = Dict<string, int>();

template <typename T>
class Heap {
    private List<T> _inner;
    public self _init_() {
        self._inner = List<T>();
        self._inner = [];
    }
}
`), []);
});

test("reports a generic instance returned from a self-returning method", { skip: !hasStdlib }, () => {
    const source = `using Code;

template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    private Compare _compare;

    self _init_(Compare compare) {
        self._inner = [];
        self._compare = compare;
    }

    self from_list(Compare compare, List<T> l) {
        Heap<T, Compare> heap = Heap<T, Compare>(compare);
        heap._inner = l;
        return heap;
    }
}
`;
    assert.deepEqual(check(source), [
        "cannot return 'Heap<T, Compare>' from 'from_list', which returns 'Heap'",
    ]);
    assert.deepEqual(check(source.replace("self from_list", "Heap<T, Compare> from_list")), []);
});

test("reports a List field assigned to an int", { skip: !hasStdlib }, () => {
    assert.deepEqual(
        check(`using Code;

template <typename T, typename Compare>
class Heap {
    private List<T> _inner;
    public void f() {
        int n = self._inner;
    }
}
`),
        ["cannot assign 'List<T>' to 'int'"],
    );
});

test("accepts an int result assigned to an int8", { skip: !hasStdlib }, () => {
    assert.deepEqual(
        check(`using Code;
List<int> items;
int8 n = items.size();
`),
        [],
    );
});

test("reports calling a non-callable call result", { skip: !hasStdlib }, () => {
    assert.deepEqual(
        check(`using Code;
template <typename T>
class Heap {
    private List<T> _inner;
    public void f() {
        int n = self._inner.size()();
    }
}
`),
        ["cannot call a value of type 'int'"],
    );
    assert.deepEqual(
        check(`using Code;
void f() { int n = true(); }
`),
        ["cannot call a value of type 'bool'"],
    );
});

test("reports unknown members of built-in containers", { skip: !hasStdlib }, () => {
    assert.deepEqual(
        check(`using Code;
class Box {
    private List<int> _inner;
    public void f(int i, int best) {
        self._inner.swap(i, best);
    }
}
`),
        ["type 'List' has no member 'swap'"],
    );
    assert.deepEqual(
        check(`using Code;
void f() {
    List<int> xs;
    int n = xs.at(0);
}
`),
        ["type 'List' has no member 'at'"],
    );
});

test("reports null assigned to non-nullable types", { skip: !hasStdlib }, () => {
    assert.deepEqual(
        check(`using Code;
template <typename T>
class Heap {
    private List<T> _inner;
    public void peek(ref T out) {
        if (self._inner.empty()) {
            out = null;
        }
        out = self._inner[0];
    }
}
`),
        ["cannot assign 'null' to non-nullable type 'T'. Use 'T?' instead."],
    );
    assert.deepEqual(
        check(`using Code;
int x = null;
`),
        ["cannot assign 'null' to non-nullable primitive type 'int'. Use 'int?' instead."],
    );
    assert.deepEqual(
        check(`using Code;
class Node { public int value; }
void f() { Node n = null; }
`),
        [],
    );
});

test("accepts generic shapes the compiler allows", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`List<int> a = [];
List<int> b = a;
FinalList<int> c = a;
Dict<string, int> d = {};
Dict<string, int> e = d;

class Holder {
    public List<int> items = [];
}

Holder h = new Holder();
h.items = a;
h.items = [];
int[] array = [];
array = a;
List<Holder> holders = [];
`), []);
});

test("type-checks call arguments", { skip: !hasStdlib }, () => {
    const messages = check(`class Animal { }
class Rock { }
class Dog(Animal) { }

void take(int a) { }
void takeAnimal(Animal animal) { }
void takeList(List<string> items) { }
void takeRest(*string texts) { }
void takeAny(any value) { }

List<Rock> rocks = [];

take("text");
take(1);
takeAnimal(new Dog());
takeList([]);
takeRest("a", 2);
takeAny(new Rock());
takeList(rocks);
`).sort();
    assert.deepEqual(messages, [
        "'take' argument 1 ('a') must be 'int', not 'string'",
        "'takeList' argument 1 ('items') must be 'List<string>', not 'List<Rock>'",
    ].sort());
});

test("type-checks named and constructor arguments", { skip: !hasStdlib }, () => {
    const messages = check(`class Player {
    public int hp = 1;
    self _init_(int start) { self.hp = start; }
}

void take(int a, int b = 2) { }

take(a = 1);
take(a = "x");
take(c = 1);

Player one = new Player(3);
Player two = new Player("x");
`).sort();
    assert.deepEqual(messages, [
        "'Player' argument 1 ('start') must be 'int', not 'string'",
        "'take' argument 'a' must be 'int', not 'string'",
        "'take' has no parameter named 'c'",
    ].sort());
});

test("accepts derived arguments for base parameters", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Animal { }
class Dog(Animal) { }
class Rock { }

void take(Animal animal) { }
void takeList(List<Animal> animals) { }

take(new Dog());
Dog dog = new Dog();
take(dog);
List<Dog> dogs = [];
takeList(dogs);
`), []);
});

test("checks abstract classes", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`abstract class Shape {
    public abstract int area();
}

class Circle(Shape) {
    public override int area() { return 1; }
}

class Square(Shape) {
}

Shape s = new Shape();
Circle c = new Circle();
`), [
        "cannot instantiate abstract class 'Shape'",
        "Class 'Square' must implement abstract method 'Shape.area()'",
    ]);
});

test("reports break and continue outside loops", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`void outside() {
    break;
}
void alsoOutside() {
    continue;
}
void inSwitch(int n) {
    switch (n) {
        case 1:
            break;
    }
}
void inside(int n) {
    while (n > 0) {
        if (n == 1) { break; }
        n -= 1;
        continue;
    }
}
`), [
        "'break' outside of a loop or switch",
        "'continue' outside of a loop or switch",
        "'break' is not allowed inside a Vox switch; each case is independent",
    ]);
});

test("merges Append class blocks into their host", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`CanAppend class Paintable {
    public int strokes = 0;
}

Append class Paintable {
    public void paint(int n) {
        self.strokes += n;
        other.strokes += 1;
    }
}

Append class Paintable {
    public int total() { return self.strokes; }
}

Paintable p = new Paintable();
p.paint(2);
int t = p.total();
`), []);
});

test("reports other outside an Append block only", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`class Plain {
    public int x = 1;
    public void f() { other.x = 2; }
}
`), ["'other' can only be used inside an 'Append class' block"]);
});

test("resolves members appended from another module", { skip: !hasStdlib }, () => {
    const project = new ProjectIndex({ stdlibPath: STDLIB });
    const dir = path.join(process.cwd(), "tmp", `append-${Math.random().toString(36).slice(2)}`);
    project.setFile(
        path.join(dir, "host.v"),
        `using Code;

CanAppend class Player {
    public int hp = 1;
    public int getHp() { return self.hp; }
}
`,
    );
    const extension = project.setFile(
        path.join(dir, "ext.v"),
        `using Code;
using host.*;

Append class Player {
    public void heal(int n) { other.hp += n; }
}
`,
    );
    const user = project.setFile(
        path.join(dir, "main.v"),
        `using Code;
using host.*;
using ext.*;

Player p = new Player();
p.heal(2);
int hp = p.getHp();
`,
    );
    const errors = (file: typeof extension) =>
        semanticDiagnostics(project, file)
            .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
            .map((diagnostic) => diagnostic.message);
    assert.deepEqual(errors(extension), []);
    assert.deepEqual(errors(user), []);
});

test("warns about unreachable switch cases", { skip: !hasStdlib }, () => {
    assert.deepEqual(warnings(`using Code;
int x = 2;
switch (x) {
    case 1: Debug.log("one");
    case 1: Debug.log("again");
    case 2 when x > 0: Debug.log("a");
    case 2 when x > 0: Debug.log("b");
    case 3 when x > 0: Debug.log("c");
    case 3: Debug.log("d");
    case 3 when x > 5: Debug.log("dead");
}
`), [
        "unreachable case: an earlier case already matches every value this one matches",
        "unreachable case: the same case with the same 'when' guard appears above",
        "unreachable case: an earlier case already matches every value this one matches",
    ]);
});

test("keeps switch cases that can still run", { skip: !hasStdlib }, () => {
    assert.deepEqual(warnings(`using Code;
int next() { return 1; }
int x = 2;
switch (x) {
    case 1 when x < 0: Debug.log("negative");
    case 1 when x > 0: Debug.log("positive");
    case 1: Debug.log("one");
    case 2 + 1: Debug.log("three");
    case next(): Debug.log("call");
    case next(): Debug.log("the call may return something else");
    case 4 when next() > 0: Debug.log("impure guard");
    case 4 when next() > 0: Debug.log("impure guard again");
    default: Debug.log("other");
}
`), []);
});

test("warns about duplicate switch defaults", { skip: !hasStdlib }, () => {
    assert.deepEqual(warnings(`using Code;
int x = 2;
switch (x) {
    case 1: Debug.log("one");
    default: Debug.log("first");
    default: Debug.log("second");
}
`), ["duplicate 'default': only the last one in a switch is used"]);
});

test("rejects switch case values the compiler cannot compare", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`using Code;
class Foo { public int x = 1; }
int a = 1;
switch (a) {
    case "two": Debug.log("text");
    case new Foo(): Debug.log("object");
    case 2: Debug.log("fine");
    case 'c': Debug.log("fine");
    case true: Debug.log("fine");
    case 2.5: Debug.log("fine");
}
`), [
        "cannot compare a 'string' case value with the switch expression of type 'int'",
        "cannot compare a 'Foo' case value with the switch expression of type 'int'",
    ]);
});

test("does not compare case values on non-scalar switches", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`using Code;
string s = "a";
switch (s) {
    case 1: Debug.log("number");
    case "b": Debug.log("text");
}
any value = 1;
switch (value) {
    case "text": Debug.log("text");
}
`), []);
});

test("rejects a switch on a void expression", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`using Code;
void nothing() { }
switch (nothing()) {
    case 1: Debug.log("one");
}
`), ["switch expression must have a value, but it is 'void'"]);
});

test("rejects a void case expression", { skip: !hasStdlib }, () => {
    assert.deepEqual(check(`using Code;
void nothing() { }
switch (1) {
    case nothing(): Debug.log("one");
}
`), ["case expression must have a value, but it is 'void'"]);
});
