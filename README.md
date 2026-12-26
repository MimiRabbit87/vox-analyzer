# vox-analyzer

[![CI](https://github.com/MimiRabbit87/vox-analyzer/actions/workflows/ci.yml/badge.svg)](https://github.com/MimiRabbit87/vox-analyzer/actions/workflows/ci.yml)

A Language Server Protocol implementation for **Vox** (compiler 2.4.1), written in TypeScript.

The server speaks LSP over stdio and is designed to work with any editor that supports LSP
(VS Code, Neovim, Helix, Zed, Emacs `lsp-mode`, ...).

> [!IMPORTANT]
> **AI-assisted project.** The code and documentation were written with AI coding agents
> (DeepSeek Harness + a deepseek model), with every diagnostic rule verified against the real
> Vox compiler. Expect AI-typical rough edges — issues and pull requests are welcome.

## Status

**Milestones 1–3 done:** language core, semantic layer, and the editing features built on it.

| Capability | State |
| --- | --- |
| Incremental document sync | ✅ |
| Diagnostics: lexer + parser | ✅ |
| Diagnostics: unresolved `using` modules | ✅ |
| Document symbols (outline) | ✅ |
| Folding ranges (blocks, types, comments) | ✅ |
| Selection ranges | ✅ |
| Module resolution (`using Code.math`, `.*`, user modules) | ✅ |
| Hover with bilingual stdlib docs | ✅ |
| Go to definition (cross-file, into the stdlib) | ✅ |
| Go to type definition | ✅ |
| Completion: `using`, `alias.`, `self.`, locals, keywords | ✅ |
| References (workspace-wide), document highlights | ✅ |
| Rename (local + workspace symbols, stdlib protected) | ✅ |
| Signature help (functions and constructors) | ✅ |
| Semantic diagnostics (unknown names, members, arity, types) | ✅ |
| Workspace symbols (project-wide search) | ✅ |
| Quick fixes ("did you mean ...", add/remove import) | ✅ |
| Unused import warnings | ✅ |
| Call hierarchy (incoming / outgoing calls) | ✅ |
| Semantic tokens (Vox-aware highlighting) | ✅ |
| Semantic tokens: full document and ranges | ✅ |
| Formatting (whole file + selection, 120-column wrap, block normalisation) | ✅ |
| Inlay hints (parameter names at call sites) | ✅ |
| Organize imports (`source.organizeImports`) | ✅ |
| Native Vox tree-sitter grammar (Zed) | ✅ |

The parser accepts the **entire Vox 2.4.1 standard library** (36 files, ~720 KB of Vox)
with zero errors, and is error tolerant: incomplete code never crashes or hangs the server.

Semantic resolution follows the compiler (see `docs/stdlib-notes.md`): a module is a file,
`using Code.math` binds the alias `math` (not flattened), `using Code;` is a flat import,
and directory imports resolve `_init_.v` first.

### Formatting

The formatter is opinionated and idempotent: 4-space indentation, canonical token spacing, one
blank line between declarations, and a 120-column limit. Blocks have exactly two legal shapes:

```vox
void heal(int amount) { self.hp = self.hp + amount; }

void heal(int amount) {
    self.hp = self.hp + amount;
}
```

A block collapses to the inline form when its body is a short list of simple statements that
fits on one line; otherwise `{` must end the header line and `}` must get a line of its own.
User-written hybrids (`{` followed by body text, or `}` trailing a body line) and
leading-brace-on-its-own-line style are normalised to those two shapes.

Line breaks are the author's call, with three zones:

| Width of the statement on one line | Behaviour |
| --- | --- |
| ≤ 80 columns | always joined onto one line |
| 81–120 columns | the author's line breaks are kept exactly as written |
| > 120 columns | wrapped at the wrap rules' break points; a line with nowhere to break is left long |

Blocks and bracket groups follow the same layout once they are broken: nothing after the opening
token, nothing before the closing token, and the contents indented one level per open token.

```vox
Debug.log(
    1
);

public void heal(
    int amount
) {
    self.hp = self.hp + amount;
}
```

A block the author wrote expanded stays expanded; only a hybrid block (`{` followed by body text
on the same line) is folded onto one line, and only when it holds a single statement that fits in
80 columns. Two statements of the same scope never share a line; a nested single-line scope is
fine (`if (a) { if (b) { c(); } }`), because each scope holds one statement.

A declaration header the author left broken across lines is joined back when the joined line fits
in 80 columns:

```vox
self                    self _init_(int hp) {
_init_(int hp) {    →       ...
}                       }
```

Breaks *inside* parentheses are kept (that is argument layout, handled by the bracket rules), and
a header that would exceed 80 columns keeps the author's breaks.

Formatting is available for the whole document and for a selection
(`textDocument/rangeFormatting`). Width, the force-one-line threshold and the indent width are
configurable:

| Option | Default | Meaning |
| --- | --- | --- |
| `formatWidth` | `120` | hard line width |
| `formatForceOneLine` | `80` | statements at or below this width stay on one line |
| `formatIndentWidth` | `4` | indentation width in spaces |

The full rule set, including how blocks, bracket groups, `case` bodies and multi-line strings are
handled, is in [docs/formatting.md](docs/formatting.md).

### Highlighting

Semantic tokens are the primary colour source: identifiers, members, types, keywords, modifiers
(`public`, `static`, ...), attributes, operators, comments, strings and numbers. The token model,
the recommended editor mode and the tree-sitter grammar are described in
[docs/highlighting.md](docs/highlighting.md).

### Diagnostics

Beyond syntax errors, the server reports unresolved imports and `using` paths, unknown names and
members, call arity and argument types (positional, named and rest), unknown types, duplicate
declarations, writes to `const`, unused imports and locals, unreachable code, `break`/`continue`
outside loops (and `break` inside a Vox `switch`), non-boolean conditions, built-in generic arity,
`raise` targets, `const` correctness (variables, fields, const methods and containers), index/key types, `weak` fields, nullable
dereferences (warnings), return-path and
return/initializer/assignment type mismatches, override mismatches, private/protected access, and
static/instance scope errors (`Counter.get()`, `self` in a static method, `super` without a base,
`other` outside an `Append class` block, `new` on a primitive or container). Abstract classes are
enforced too: instantiating one and leaving an abstract method unimplemented are both errors.
`CanAppend`/`Append` blocks are merged into their host class, so appended methods resolve from
imported modules just like real members.

`switch` labels get their own pass: duplicate and shadowed cases, a second `default:` (the lowering
only keeps the last one), case values the compiler cannot compare with the switch expression, and a
switch on a `void` call are all reported. Case values are compared by token, so `1 + 1` and `1+1`
are the same label while different string literals are not.

The type checks compare plain names, arrays, built-in containers (`List<int>` vs `List<string>`) and
class hierarchies (a `Dog` is accepted where an `Animal` is expected), and they only fire when both
sides are known —so the standard library produces **zero** diagnostics, which is a regression
test. `raise` targets are checked too: only builtin exceptions and classes deriving from them can
be raised, and re-raising a caught variable is rejected the way the compiler rejects it.

The full list of messages and their quick fixes is in [docs/diagnostics.md](docs/diagnostics.md).

### Inlay hints and imports

`textDocument/inlayHint` shows the **parameter name** before positional call arguments, which is
what makes calls like `Debug.log(value, 2, true)` readable:

```vox
Player p = new Player(hp: 50);
int total = add(left: 1, right: 2);
```

Hints are skipped for named arguments (`sep = " "`) and when the argument already spells the
parameter name (`add(left, 3)`). They are off in files with parse errors, and can be disabled with
`"inlayHints": false`.

`source.organizeImports` sorts the leading block of `using` declarations and removes duplicates.
The action only touches a contiguous run at the top of the file (a blank line or a comment ends
it), keeps the author's spelling (`using Code;` vs `using Code.*;`) and preserves CRLF line
endings.

Two more import-related fixes come from the diagnostics:

| Situation | Quick fix |
| --- | --- |
| `name 'sqrt' is not defined`, declared in `Code.math` | `Import 'using Code.math.*;'` |
| `name 'helperFunction' is not defined`, declared in a sibling file | `Import 'using helper.*;'` |
| `unused import 'Code.math'` (warning) | `Remove unused import 'Code.math'` |
| `unknown type 'Playr'` | `Change to 'Player'` |

Vox imports are binding-based: `using Code.math;` binds the alias `math` (so `math.sqrt` works),
while a flat import needs the star (`using Code.math.*;` makes `sqrt` visible). `using Code;` is
the flat form of the root module.

### Type definition

`textDocument/typeDefinition` jumps from a value to the class it is declared with: `Player p` goes
to `class Player`, a call goes to its return type, and a field access goes to the field's type.
Primitive types have no declaration and return nothing.

### Call hierarchy

`textDocument/prepareCallHierarchy` works on a function, method or `_init_` (at its declaration
or at any call site). `callHierarchy/incomingCalls` scans the workspace for callers, and
`callHierarchy/outgoingCalls` walks the body for callees —including ones declared in other files,
resolved through the import graph.


## Layout

The project is three repositories:

| Repository | Contents |
| --- | --- |
| [`vox-analyzer`](https://github.com/MimiRabbit87/vox-analyzer) | this language server |
| [`vox-grammar`](https://github.com/MimiRabbit87/vox-grammar) | tree-sitter grammar + editor queries |
| [`vox-zed`](https://github.com/MimiRabbit87/vox-zed) | Zed extension |

```
src/
  lexer/        token kinds + error-tolerant lexer + line index
    token.ts    TokenKind enum mirroring the compiler's tokenType.h
    lexer.ts    Vox lexer: strings, raw strings, $"interp", comments, numbers
  parser/       recursive-descent parser
    ast.ts      AST with source ranges and parent links
    parser.ts   permissive parser tuned against Parser.h (compiler v1.7.0)
  index/        workspace model
    declarations.ts   AST -> declaration/class/enum tables with docs
    module-resolver.ts  the compiler's `using` search algorithm
    project.ts        file cache, stdlib index, import graph
  analysis/     views over the parsed document
    analyzer.ts     cached lex+parse per document version
    diagnostics.ts  lexer/parser errors -> LSP diagnostics
    symbols.ts      document symbols (outline)
    navigation.ts   folding + selection ranges
    resolve.ts      scopes, member lookup, lightweight type inference
  features/     LSP providers
    hover.ts / definition.ts / completion.ts
    inlay-hints.ts     parameter-name hints at call sites
    organize-imports.ts  sorted, duplicate-free `using` block
    format.ts     whole-file and range formatting (rules: docs/formatting.md)
  tools/
    parse-stdlib.ts  dev harness: parse every .v under a directory
    try-features.ts  dev harness: print hover/definition/completion
  test/         node:test suites + a real LSP stdio client
  server.ts     LSP entry point
```

## Run

```bash
npm ci                               # installs from package-lock.json
npm run build
node dist/server.js --stdio          # editor launches this
node dist/test/smoke.js              # end-to-end LSP check
npm test                             # full suite (188 tests)
npm run verify                       # build + tests + grammar check
node dist/tools/parse-stdlib.js "I:\cpp_code\VoxLanguageCompiler\third_party\Lib\Code"
```

The Vox standard library is vendored under `test/fixtures/Lib/Code` (36 `.v` files, MIT), so
the suite runs on any machine; point `VOX_STDLIB` at a real compiler install to test against it.
CI runs the suite on Linux and Windows with Node 20 and 22 and builds the bundle —
see [docs/engineering.md](docs/engineering.md) for the release and publishing flow.

Server settings are passed as LSP `initializationOptions` and can be changed at runtime with
`workspace/didChangeConfiguration` —no restart needed; changing a path rebuilds the index:

```jsonc
{
  "stdlibPath": "I:\\cpp_code\\VoxLanguageCompiler\\third_party\\Lib\\Code",  // optional: auto-detected
  "compilerPath": "I:\\cpp_code\\VoxLanguageCompiler\\vox.exe", // optional
  "semanticDiagnostics": true,                       // unknown names/members/arity
  "diagnosticLanguage": "en",                        // "en" | "zh-CN"
  "inlayHints": true,                                // parameter-name hints
  "formatWidth": 120,                                // formatter: hard width
  "formatForceOneLine": 80,                          // formatter: one-line limit
  "formatIndentWidth": 4                             // formatter: indent width
}
```

Without `stdlibPath` the server looks for `vox` on `PATH` and the usual install
dirs (`D:\VoxCompiler_2.1.0`, `<root>\Lib\Code`).

## Distributable build

`npm run release` bundles the server into `release/vox-analyzer/`:

| File | Purpose |
| --- | --- |
| `vox-lsp.js` | single-file server (Node 18+), no `node_modules` needed |
| `vox-lsp.cmd` / `vox-lsp.sh` | stdio launchers |
| `zed-settings.json` | Zed `lsp` snippet |
| `nvim.lua` | Neovim 0.10+ config |
| `README.txt` | quick start |

Verify an installation without an editor:

```bash
node release/vox-analyzer/vox-lsp.js --check path\to\file.v
```

## Zed extension

[`vox-zed`](https://github.com/MimiRabbit87/vox-zed) registers the Vox language in Zed and starts
`vox-analyzer` for it. In a clean setup it downloads `vox-lsp.js` from this repository's latest
release on first use, so nothing has to be installed by hand beyond Node.

```powershell
git clone https://github.com/MimiRabbit87/vox-zed zed-vox
cd zed-vox
.\build.ps1          # cargo build + copy extension.wasm
```

Then in Zed: **Extensions → Install Dev Extension → select `zed-vox`**. For local development the
extension prefers `VOX_LSP_JS` (absolute path to a `vox-lsp.js`) and then a checkout at
`D:\vox_projects\vox_analyzer\release\vox-analyzer\vox-lsp.js`.

The language uses the **tree-sitter-vox** grammar from
[`vox-grammar`](https://github.com/MimiRabbit87/vox-grammar), pinned by `rev` in `extension.toml`.
It parses every file in `Lib/Code` without error nodes, so highlighting, rainbow brackets,
auto-indent and the outline follow real Vox syntax; the language server still does all the
semantic work. See [docs/highlighting.md](docs/highlighting.md).

## Design notes

- The reference compiler's `Lexer`/`Parser` are the source of truth; the TypeScript
  implementation follows them, including unusual constructs (`$"..."` interpolation,
  `T name -> Cls[args]` constraints, `switch ... when Type`, `tuple[A, B]`, `/` and `*`
  parameter separators, `Append`/`CanAppend` blocks).
- The parser never throws: it records diagnostics and recovers at statement and member
  boundaries, because a language server must work on code the user is still typing.
- A hard token-consumption budget guarantees the server cannot spin forever on malformed
  input.
