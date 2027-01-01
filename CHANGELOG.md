# Changelog

All notable changes to `vox-analyzer`. The LSP reports its own version through
`vox-lsp --version` and `serverInfo`, so this file follows the same numbers.

## 0.24.5 — 2027-01-01

- Formatting now removes blank lines between a `template <...>` header and the declaration
  it applies to, even when those blank lines are already present in the source. 0.24.4
  stopped the formatter from inserting them; this makes the layout mandatory.
- 206 tests.

## 0.24.4 — 2027-01-01

- Type checking now reports the compiler's error when a raw built-in container
  constructor is assigned to a parameterized one, e.g. `self._inner = List();` where
  `_inner` is `List<T>`: `cannot assign 'List' to 'List<T>'`. `List<T>()`, `List<int>()`
  and the list literal `[]` remain accepted.
- Type inference now handles type spellings used as expressions (`List()`, `List<T>()`)
  and keeps generic arguments on `new` expressions (`new Box<int>()`).
- Generic and template brackets no longer keep spaces at their inner edges:
  `template < typename T >` formats as `template <typename T>` and `List < int >` as
  `List<int>`. Comparison operators such as `a < b` are unchanged.
- 205 tests.

## 0.24.3 — 2027-01-01

- Completion is no longer offered inside comments (`//`, `/- ... -/`, `/* ... */`).
- Every completion item now carries an explicit `textEdit` range. Accepting a word that is
  already typed replaces it instead of appending another copy (`class` no longer becomes
  `classclass`); partially typed member names and module imports are replaced too.
- The completion list now includes `typename` and the other missing keywords: `friend`,
  `modify`, `ref`, `weak`, `CanAppend`, `Append`.
- Class-member completion offers the compiler's magic methods (`_init_`, `_new_`, `_del_`,
  conversions, operators, `_startWith_`/`_endWith_`, and the `_begin_`/`_done_`/`_next_`/
  `_current_` iterator protocol) unless the class already declares them. They are not offered
  inside a method body.
- The formatter refuses to format documents or ranges that contain lex or parse errors, and
  never emits output that fails to parse. A malformed `template <>` header is therefore left
  untouched; its parser now reports the compiler's
  `Expected 'typename' in template parameter list`.
- A valid `template <typename T>` prefix is formatted as part of the following declaration:
  `template` gets a space before `<` and no blank line is inserted between it and `class`.
- 202 tests.

## 0.24.2 — 2026-12-26

- Auto-detects the standard library of a Vox compiler checkout before falling back to an
  installed compiler: `<workspace>/third_party/Lib/Code`, `<workspace>/Lib/Code`, or a stdlib
  directory found by walking up from the workspace. Previously an older install on `PATH`
  (`VoxCompiler_2.1.0`) won, so 2.4.1 stdlib files opened from the source checkout were not
  recognised as vendor code and got spurious diagnostics.
- `using Code;` is no longer reported as an unused import: the compiler requires it at the top
  of every top-level program and never warns about imports.
- 192 tests.

## 0.24.1 — 2026-12-26

- LSP-only warning fix: C++-header imports such as `using voxPathFor;` are no longer reported as
  unused imports. The Vox compiler has no unused-import warning; this check is our own, and a
  header import pulls in a generated C++ header rather than any Vox symbols.
- 190 tests.

## 0.24.0 — 2026-12-26

Vox **2.4.1** support: everything the language gained from 2.2.0 through 2.4.1.

- Lexer/parser: `from`, `delete`, `async`, `await`, `tuple` are keywords. Parsed syntax now
  includes top-level `private` declarations and `private namespace` (2.2.0), function types as
  generic arguments (`List<void(Window)>`), expression-bodied functions (`int f(int x) return
  x + 1;`, 2.3.0), generic `new Box<int>()` / `new Box<>()`, `async` functions, `await`, `delete`,
  `from <module> using a, b;` imports (parentheses, `*`, `/` separators, relative paths),
  `read`/`write` accessors with custom bodies (2.4.0), `friend hp : read;` / `friend * : write;`
  permissions (2.4.0) and list comprehensions including the 2.4.0 typed assignment clauses.
- Module resolution: relative `from` imports (`.`, `..`, `..GameNode`, `../sub`) follow the
  compiler's lookup order; named `from` imports expose only the selected public symbols; a module
  alias without `using` (as `Code.window.animation` uses `window.*`) resolves to the enclosing
  package; unresolved `from` imports report the compiler's `Cannot import module '…'` message.
- New diagnostics, with the compiler's wording:
  `variable 'x' is read-only: cannot assign to it`,
  `variable 'x' is write-only: cannot read it`,
  `friend 'hp' is read-only: cannot assign to 'hp' inside Append method 'damage'`,
  `magic method '_init_' must be public`,
  `'await' can only be used inside an 'async' function.`
- Standard library fixtures are re-vendored from Vox 2.4.1 (36 files); the whole library parses
  and produces **zero** semantic diagnostics.
- Tree-sitter grammar updated for the same syntax (`vox-grammar` b343510).
- The 2.2.0 intrinsic `isHasAttr` and the runtime generic types `Task`, `Reactive`, `Set` are
  recognised as builtins.
- 189 tests.

## 0.23.0 — 2026-12-12

Robustness audit release: no new features, but the server can no longer be made to crash, hang
or corrupt a file by the code it is looking at.

- Crash: a dot target inside an assignment expression (`f( .a = 1; y );`) threw `TypeError:
  Cannot read properties of undefined (reading 'start')`.
- Crash: recursive descent had no depth limit, so nested `(`, `{`, `class`, generic or `else if`
  input overflowed the JavaScript stack (roughly 300–10 000 levels). Parsing now stops with
  `Code is nested more than 300 levels deep`; `else if` chains are parsed iteratively.
- Crash: `walkAst`, `nodeAtOffset` and `collectUsing` recursed once per AST level, so a 5 000-term
  expression (`a + a + …`) parsed and then threw inside every feature. All three are iterative now.
- Crash: an invalid URI (`URI.parse` throws) or a virtual document (`untitled:`, `git:`) could reach
  the debounced validation timer, which runs outside the JSON-RPC wrapper and would end the process.
  Validation is guarded and virtual documents get a stable index key.
- Hang: `references` and document highlights resolved every identifier by scanning the whole tree,
  and looked up the enclosing member access the same way — 28 s for a field used 2 000 times. The
  same query now takes 115 ms: node lookup descends with a binary search over ordered children and
  token-to-node lookup walks up the parent chain.
- Hang: diagnostic de-duplication was linear in the number of errors; 40 000 stray `]` took 1.7 s
  and now takes 74 ms.
- Corruption: **Remove unused import** deleted the entire line, so `using A; using B;` lost the live
  import as well. It now cuts just the statement, and the line only when nothing else is on it.
- Corruption: formatting rewrote CRLF files to LF (a whole-file diff on every save on Windows).
  Line endings are preserved for whole-document and range formatting, and the `\r` of a CRLF line
  ending is no longer part of a line comment's text.
- Rename: the 2 000-occurrence cap could produce a partial rename, and `self` could be renamed into
  the class name. Both are refused now, as is renaming a symbol declared outside the workspace
  (its uses elsewhere could not be updated).
- Workspace: only an absolute `file:` URI is accepted as a root — `file://` used to make the index
  scan an entire drive. Call-hierarchy payload paths are checked against the indexed roots, and code
  actions no longer rewrite the compiler's own sources.
- Completion after a local's dot works again: `p.` listed nothing because name resolution was handed
  no start node.
- `src/test/hardening.test.ts` covers the depth limit, the iterative walk, CRLF formatting, the
  one-line import case, local-dot completion and the `self` rename refusal.

## 0.22.0 — 2026-12-06

Engineering release; the language server behaviour is unchanged.

- Added a git repository with `.gitignore`, `.gitattributes`, `.editorconfig` and an MIT `LICENSE`.
- GitHub Actions: CI (Ubuntu + Windows × Node 20/22, unit + integration tests, LSP smoke test,
  bundle boot check) and a tag-driven release workflow that attaches the zipped bundle.
- Vendored the Vox 2.1.0 standard library under `test/fixtures/Lib/Code` (32 `.v` files, MIT), so
  the whole suite runs without a compiler install; `VOX_STDLIB` still takes precedence.
- Tests are discovered by `scripts/run-tests.mjs` instead of a hard-coded file list.
- TypeScript now enforces `noUnusedLocals`, `noUnusedParameters` and `noFallthroughCasesInSwitch`.
- Documented the release and publishing flow in [docs/engineering.md](docs/engineering.md).
- Fixed the handshake failing when the configured compiler/stdlib path does not exist (the
  Linux CI run exposed it): `initialize` now logs and continues without a standard library.
- Split the Zed extension into [`vox-zed`](https://github.com/MimiRabbit87/vox-zed); releases now
  also publish a standalone `vox-lsp.js` for it.

## 0.21.0 — 2026-12-06

- Quick fixes for switch labels: **Remove unreachable case** and **Remove dead 'default'**
  (deletes the label with its body, inline cases keep their surrounding statements).
- A dead `default` is now reported on the first label instead of the live last one.
- Diagnostics for switch labels appear in source order.

## 0.20.0 — 2026-12-06

- New `switch` diagnostics: unreachable cases (duplicate value, or the same `when` guard),
  duplicate `default`, case values the compiler cannot compare with the switch expression
  (`int == "text"`, `int == new Foo()`), and `void` switch/case expressions.
- Labels containing a call are never compared, because a call may return a different value each
  time it is evaluated.

## 0.19.0 — 2026-12-06

- `Append class` rules: fields and constructors are rejected, the host must be `CanAppend`, and
  appending the same signature twice is reported.
- Unused private fields are warned about (`CanAppend` classes are exempt, `_name` is exempt).
- Narrowing `FinalList`/`FinalDict` back to `List`/`Dict` is rejected, matching the compiler.
