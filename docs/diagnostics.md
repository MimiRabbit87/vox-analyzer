# Diagnostics

Every diagnostic comes from the language server (`vox-analyzer`), so any LSP client shows the same
set. The compiler's own messages are used where they exist; the rest are worded like them.

Severity: `error` for anything the compiler would reject, `warning` for advice (unused imports).

## Syntax

| Message | Meaning |
| --- | --- |
| lexer/parser messages (`Expected ';'`, `Unterminated string`, ...) | the file does not parse; a single error usually implies the rest of the file is skipped |
| `Cannot find module 'Code.math'` | a `using` path does not resolve to a file or directory module |

When a file has parse errors, the semantic checks are skipped: a broken tree would produce noise.

## Names and members

| Message | Example |
| --- | --- |
| `name 'rnage' is not defined` | unknown function, variable, type parameter |
| `class 'Player' has no member 'nope'` | member access on a known class type |
| `module 'math' has no member 'sqr'` | member access on an imported module |
| `'heal' expects 1 argument(s), but got 0` | call arity (overloads considered) |
| `class 'Player' has no constructor taking 0 argument(s)` | `new` without a matching `_init_` |
| `'take' argument 1 ('a') must be 'int', not 'string'` | positional argument type |
| `'take' argument 'a' must be 'int', not 'string'` | named argument type (`take(a = "x")`) |
| `'take' has no parameter named 'c'` | named argument that no candidate declares |
| `'take' parameter 'a' is given twice` | the same named argument twice |
| `no overload of 'f' matches the supplied arguments` | every candidate was ruled out |
| `'new' expects a class name, but 'List' is a built-in container` | `new List<int>()` — containers are made with `[]`/`{}` |
| `'new' expects a class name, but 'int' is a primitive type` | `new int(3)` |

Arguments are checked against every overload: one fitting candidate silences the check, a single
candidate reports the concrete problem, several candidates only report when all of them are ruled
out. `ref` and named-only positional arguments are left alone, and a `*string` rest parameter
accepts anything because Vox stringifies its arguments (`Debug.log(1)` compiles).

## Static and instance scope

| Message | Example |
| --- | --- |
| `instance member 'get' cannot be accessed through the class name 'Counter'` | `Counter.get()` / `Counter.value` for a non-static member |
| `instance member 'value' cannot be used in static method 'reset'` | unqualified instance member inside a `static` method |
| `'self' is not available in static method 'reset'` | `self` inside a `static` method |
| `'self' can only be used inside a class method` | `self` in a free function or at top level |
| `'super' can only be used inside a class with a base class` | `super.x` in a class without bases |
| `'other' can only be used inside an 'Append class' block` | the second instance of an append block used elsewhere |
| `'main' is a reserved entry point in Vox; top-level statements are executed automatically` | `void main()` at top level |

The reverse directions are legal and stay quiet: a static member through the class name, a static
member through an instance, and unqualified static members inside static methods.

## Appendable classes

`CanAppend class X` declares a class that other files may extend, and every
`Append class X` block contributes methods to it. The analyzer folds the blocks of a file into
one class, and when resolving `x.method()` it also looks at `Append class X` blocks of the imported
modules, so appended methods complete, hover and check like real members. Inside an `Append class`
block, `other` is typed as the host class and `self` as the block, so `other.hp` and `self.helper()`
both resolve. `Append class X` is not a second declaration of `X`, so it does not trigger
`duplicate type`.

The structural rules are enforced with the compiler's messages:

| Message | Example |
| --- | --- |
| `Append block cannot declare fields` | a field inside `Append class X` |
| `Append block cannot define constructor` | `self _init_()` inside an append block |
| `cannot 'Append' to class 'Player': it is not declared as 'CanAppend'` | extending a plain class |
| `Append method 'Player.hit()' with the same signature is already defined` | two append blocks add the same signature |

## Types

| Message | Example |
| --- | --- |
| `unknown type 'Playr'` | a type name that does not resolve to a class, enum, builtin, template parameter or `self` |
| `cannot assign 'string' to 'int'` | initializer of a variable or field |
| `cannot assign 'List<int>' to 'List<string>'` | generic type arguments must agree |
| `cannot assign 'FinalList<int>' to 'List<int>'` | a read-only view cannot become mutable (`List` → `FinalList` is fine) |
| `cannot return 'string' from 'f', which returns 'int'` | `return` value |
| `function 'f' declared to return 'int' must return a value` | a path through the function never returns or raises |
| `'f' must return a value of type 'int'` | bare `return;` in a non-void function |
| `'f' returns nothing, but a value was given` | `return value;` in a `void` function |
| `condition must be 'bool', but it is 'int'` | `if (n)` / `while (s)` on a non-boolean |
| `'List' expects 1 type argument(s), but got 2` | built-in container arity (`List`, `FinalList` take 1; `Dict`, `FinalDict` take 2) |
| `list index must be an integer, not 'string'` | `xs["a"]` on a `List` or array |
| `dict key must be 'string', not 'int'` | `d[1]` on a `Dict<string, ...>` |
| `tuple index must be a constant integer (^_^|||)` | `pair[i]` — tuple indexes must be literals |
| `'weak' expects a class type, but 'int' is a primitive type` | `public weak int x = 0;` |

`weak` fields are supported end to end (parser, formatter, highlighting, completion); they only
make sense for class-typed fields, since primitives have no reference count to weaken. Index
rules follow the compiler: list/array indexes must be integers, dict keys must be strings (when
the dict is declared `Dict<string, V>`), tuple indexes must be integer literals, and `string[i]`
is always fine.

The type checks only fire when both sides can be read as a *certain* type: a plain name (`int`,
`Player`, `Player?`), an array (`int[]`), or a built-in container (`List<int>`, `Dict<string,
Player>`, `tuple[int, string]`). The expression itself must have a directly known type (literal,
`new`, cast, identifier, call); binary, ternary and unary expressions are skipped because the
lightweight inference reports the operand type there.

What is accepted:

- numeric types convert implicitly (`int` → `double`, `int` → `int64`, ...), `char` widens to
  `string`, and `Foo?` accepts `Foo`;
- a class derives from its bases, so `Dog` is accepted where `Animal` is expected — including
  inside containers (`List<Dog>` → `List<Animal>`);
- `any` and template parameters (`T`) accept everything;
- container type arguments must agree recursively, so `Dict<string, List<int>>` is not
  `Dict<string, List<string>>`;
- `List<T>`/`FinalList<T>` (and `Dict`/`FinalDict`) conversions are left alone, as are
  module-qualified names.

The "must return a value" check follows the compiler's own flow analysis, which is deliberately
simple: a path counts as returning only when it ends in `return` or `raise`, an `if` counts only
with an `else` whose branches both return, and a `switch` never counts (even with a `default` that
returns in every branch). Functions that contain `try`/`catch` are left alone, because that control
flow is not modelled.

## Declarations

| Message | Example |
| --- | --- |
| `duplicate parameter 'a'` | `void f(int a, int a)` |
| `duplicate local 'x'` | two `int x` in the same block (nested blocks may shadow) |
| `duplicate field 'x'` | two fields with the same name in one class |
| `duplicate method 'f' with the same parameters` | a real overload needs different parameter types |
| `duplicate type 'A'` | two classes or enums with the same name |
| `duplicate enum member 'A'` | `enum E { A, A }` |
| `duplicate import 'Code.math'` | warning — the same module imported twice |
| `cannot assign to const variable 'MAX'` | writing to a `const` local or parameter |
| `unreachable statement` | code after `return` / `break` / `continue` in the same block |
| `'break' outside of a loop or switch` | `break` in a free function body |
| `'break' is not allowed inside a Vox switch; each case is independent` | `break` in a switch that no loop encloses |
| `'continue' outside of a loop or switch` | `continue` in a free function body |
| `local 'x' is never used` | warning — a local that nothing references (`_name` is exempt) |
| `private field 'x' is never used` | warning — a private field the file never reads or writes (`_name` is exempt, `CanAppend` classes are skipped) |

## switch

Vox lowers a `switch` into an independent `if / else if` chain, so every case is evaluated in
source order and the first match wins. That makes some labels provably dead:

| Message | Severity | Example |
| --- | --- | --- |
| `unreachable case: an earlier case already matches every value this one matches` | warning | `case 1:` followed by another `case 1:` (or by `case 1 when ...`) |
| `unreachable case: the same case with the same 'when' guard appears above` | warning | two `case 1 when x > 0:` |
| `duplicate 'default': only the last one in a switch is used` | warning | two `default:` labels — the lowering keeps the last body only |
| `cannot compare a 'string' case value with the switch expression of type 'int'` | error | `case "text":` on an `int` switch |
| `cannot compare a 'Foo' case value with the switch expression of type 'int'` | error | `case new Foo():` on an `int` switch |
| `switch expression must have a value, but it is 'void'` | error | `switch (nothing())` where `nothing` returns `void` |
| `case expression must have a value, but it is 'void'` | error | `case nothing():` |

Case values are compared by their tokens, so `case 1 + 1:` and `case 1+1:` count as the same
value while `case "a":` and `case "b":` do not. Guards `when x > 0` must match exactly as well;
a bare type guard (`case v when int:`) participates too. A label that contains a call is never
compared, because `case next():` may return a different value each time it is evaluated.

Things the compiler truly accepts are left alone:

- `case 1 when x > 0:` together with `case 1 when x < 0:` (different guards);
- a `case` after a `default` — the compiler pulls the default out of order and evaluates it last;
- a numeric case value on a `string` switch (`case 97:` compares the character code);
- `char`, `bool` and `double` case values on an `int` switch, which C++ converts.

The type comparison only runs when the switch expression has a known scalar type and the case
value has a known type; `any`, template parameters and unknown expressions are skipped.

## const

The 2.1.0 `const` rules are enforced with the compiler's own messages:

| Message | Example |
| --- | --- |
| `cannot assign to const variable 'answer'` | `const int answer = 42; answer = 0;` |
| `cannot assign to const variable 'b'` | writing a field or element through a `const` object: `b.x = 1`, `xs[0] = 9` |
| `cannot assign to const field 'Box.MAX'` | writing a field declared `const` (through `self` or an object) |
| `cannot assign to 'x' inside a const method` | `self.x = 1;` in a method marked `const` |
| `cannot call non-const method 'set' on a const Box — mark the method as 'const' if it does not modify self` | a `const` object, or the `self` of a `const` method, calling a mutating method |
| `cannot call mutating method 'add' on a const value` | `add` / `append` / `push` / `insert` / `remove` / `erase` / `clear` / `sort` on a `const` container |
| `constructor cannot be declared const` | `self _init_() const { ... }` |

Reading is untouched: `b.get()` and `xs.size()` are fine on `const` values when the method is
marked `const`. Static methods are exempt too.

## Inheritance

| Message | Example |
| --- | --- |
| `'f' is marked override but no base class declares it` | `override` with no matching method in any base |
| `override of 'f' does not match the base signature (int)` | the name exists in a base, the parameter types do not |
| `override of 'f' returns 'string' but the base returns 'int'` | the signature matches, the return type does not |
| `Class 'Circle' must implement abstract method 'Shape.area()'` | a concrete subclass misses an `abstract` member it inherits |
| `cannot instantiate abstract class 'Shape'` | `new Shape()` where `Shape` is `abstract` |
| `'x' is private in 'A' and is not accessible from 'B'` | private member reached through another class |
| `'x' is protected in 'A' and is not accessible from 'B'` | protected member reached from an unrelated class |
| `'x' is private in 'A' and is not accessible here` | private member reached from free code |

Same-class access (`self.x`, `other.x` inside the owning class) is allowed, and a subclass may use
`protected` members of its bases. `override` is optional in Vox, so a method that overrides a base
method without the keyword is *not* reported.

## Assignments

| Message | Example |
| --- | --- |
| `cannot assign 'string' to 'int'` | `x = "text";` on a declared `int`, or `a.field = "text"` |
| `invalid operands to '+=' ('int' and 'string')` | `n += "x";` — numeric operators need numeric operands, `+=` on a `string` takes a `string` or `char` |
| `'value' is 'Foo?' and may be null here` | **warning** — `value.field` where `value` is `Foo?` and nothing checks it |

Only `=` and the compound operators are checked. Simple assignments use the same comparison as
initializers (plain names, arrays, built-in containers and class hierarchies — see Types);
compound operators additionally require both sides to be plain names.

The nullability warning is analyzer-only: the compiler accepts `p.field` on a `Foo?` and generates
an unchecked dereference, so this is reported as a warning rather than an error. A value counts as
checked when:

- an enclosing `if`/`while` condition mentions it (`if (p != null) { p.field }`);
- an earlier `if (p == null) { return; }` style guard leaves the block;
- the same block assigns it a non-null value first (`p = new Foo(); p.field`), while assigning a
  nullable value (`p = maybe`) or assigning inside a branch keeps the warning.

Field chains (`holder.item.field`) and call results (`make().field`) are not tracked.

## Exceptions

| Message | Example |
| --- | --- |
| `'NotAnError' is not a known exception type` | `raise NotAnError("x")` where the class is no exception |
| `'msg' is not a known exception type` | `raise msg` — Vox only raises exception constructors |
| `'e' is not a known exception type` | re-raising a caught variable; Vox has no `raise e` |
| `raise expects a constructor call, e.g. raise ValueException("...")` | `raise ValueException;` |

A raise target is accepted when it is one of the builtin exceptions (`ValueException`,
`FileNotFoundException`, ...) or a class that derives from one:
`class MyError(Exception) { }` then `raise MyError("boom")`. Classes whose bases the analyzer
cannot resolve are left alone.

## Imports

| Message | Severity |
| --- | --- |
| `unused import 'Code.math'` | warning — nothing the import provides is mentioned in the file |

Only files in the workspace are checked; the compiler install (`Lib/Code`) is never annotated.

## Quick fixes

| Diagnostic | Fix |
| --- | --- |
| unknown name | `Change to '<closest name>'`, `Import 'using X.*;'` when the name is declared in another module |
| unknown member | `Change to '<closest member>'` |
| unknown type | `Change to '<closest type>'` |
| unused import | `Remove unused import '...'` |
| unreachable switch case | `Remove unreachable case` (deletes the label and its body, leaving the rest of the switch intact) |
| duplicate `default` | `Remove dead 'default'` (the earlier default is the one that never runs) |
| — | `Organize imports` (`source.organizeImports`, sorts and de-duplicates the `using` block) |

## Performance

Semantic checks are debounced by 120 ms while typing (diagnostics always describe the latest text),
and the unused-local check is name based rather than resolution based. On the largest standard
library file (3,200 lines, 100 KB) the whole set takes ~0.6 s once warm (~1.2 s on the very first
run); a typical file is a few milliseconds.

## Limitations

- No full type inference: `var`-less Vox makes most types explicit, but expressions are only
  typed shallowly (literals, `new`, casts, identifiers, calls). Binary, ternary and unary
  expressions are skipped because the lightweight inference reports the operand type there, and so
  are field/index reads used as call arguments.
- Argument types are only compared when both the parameter and the argument have a known type;
  `ref` arguments, lambdas, index expressions and named-only parameters are skipped.
- `Append class` blocks are merged per file and from imported modules; an `Append` block that is
  reachable without being imported is not considered.
- Nullability is checked for direct dereferences of a `Foo?` variable, with the guard and
  assignment shapes above; values reached through call results or fields are not tracked.
- Inherited members are resolved through the base-class chain, including `protected` access and
  abstract contracts, but `override` is only checked for existence and parameter types (not return
  types or visibility). Note that the compiler's own name lookup does *not* traverse bases: it
  rejects `dog.legs` and even `self.legs` for a member declared only in `Animal`, so Vox code reaches
  inherited members through `super` or by re-declaring them. The analyzer stays lenient here (it
  resolves inherited members, which keeps completion and navigation useful) instead of reporting an
  error the compiler gives.
- Cross-file resolution follows the import graph, so a name that is only reachable through an
  unused import shadowing another one may be reported oddly.
- The compiler install (`Lib/Code`) is verified to produce zero diagnostics; that sweep is a test,
  so a new check that misfires on real code fails the build. Rules whose exact semantics were in
  doubt were confirmed by compiling probe programs with `vox.exe`, and the check was dropped (or
  relaxed) when the compiler accepted them.
