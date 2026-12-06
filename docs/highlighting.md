# Highlighting

Vox highlighting has two sources, and they are layered:

1. **LSP semantic tokens** from `vox-analyzer` — precise, Vox-aware, works in any editor.
2. **tree-sitter queries** shipped by the Zed extension — the native tree-sitter-vox grammar, which
   also drives brackets, indentation and the outline.

## Semantic tokens

The server advertises `textDocument/semanticTokens/full` with this legend:

| Token type | Used for |
| --- | --- |
| `namespace` | `using Code.math` aliases, namespaces |
| `type` | user types in type position, `List`/`Dict`/`FinalList`/`FinalDict` |
| `class` `struct` `interface` `enum` `enumMember` | declarations |
| `typeParameter` | template parameters |
| `parameter` | function and constructor parameters |
| `variable` | locals and unresolved names |
| `property` | fields, including `self.field` |
| `event` | `signal` declarations |
| `function` / `method` / `constructor` | declarations and calls |
| `keyword` | Vox keywords (`if`, `return`, `self`, `when`, ...) |
| `modifier` | `public`, `private`, `protected`, `static`, `override`, `abstract`, `const`, `extern`, `friend`, `ref` |
| `decorator` | `@attribute` names |
| `operator` | arithmetic, comparison, logical, assignment, `->`, `=>`, `??`, `?` |
| `comment` | `//`, `/* */`, `/- -/` |
| `string` | `"..."`, `'c'`, `$"..."`, `@"..."` |
| `number` | integer and float literals |

Modifiers on declarations (`declaration`, `definition`, `readonly`, `static`, `abstract`) are
emitted where they apply; built-in types carry `defaultLibrary`.

Two implementation details matter for editors:

- **A token never crosses a line.** Multi-line comments and strings are emitted one token per
  line. Zed computes `end = start_offset + length`, so a token whose length spans a line break
  bleeds into the following tokens (this used to swallow the first token after every doc comment
  on CRLF files).
- Token positions are UTF-16 line/character positions, so CRLF and LF documents behave the same.

### Editor mode

Zed's `semantic_tokens` setting decides how the two layers combine:

| Setting | Behaviour |
| --- | --- |
| `"off"` | no LSP tokens |
| `"combined"` | tree-sitter highlighting *and* semantic tokens (recommended) |
| `"full"` | semantic tokens only, replacing tree-sitter |

With `"combined"` the punctuation and anything the queries still handle keep their colour, and
the semantic tokens refine identifiers, keywords, comments and strings. With `"full"` the
colouring is entirely the token list above; punctuation is drawn with the editor's default
colour.

## Zed extension queries

The Zed extension now uses the **native tree-sitter-vox grammar** (`grammar = "vox"` in
`languages/vox/config.toml`, grammar source in `vox-grammar/`). The queries live in
`vox-grammar/queries/` and are copied into `zed-vox/languages/vox/`:

| File | Purpose |
| --- | --- |
| `highlights.scm` | comments, strings, numbers, types, functions, properties, keywords, modifiers, operators, punctuation |
| `brackets.scm` | bracket pairs for Zed's rainbow brackets and matching |
| `indents.scm` | blocks, argument/parameter lists, type arguments, literals |
| `outline.scm` | classes, enums, namespaces and functions for the outline panel |

The grammar parses `demo.vox` and all 32 files of `Lib/Code` with **zero** `ERROR`/`MISSING`
nodes, which is the acceptance criterion for the queries to be reliable: an error node anywhere
in a construct breaks the query matches inside it.

### Native grammar

`vox-grammar/grammar.js` is generated with `tree-sitter generate`. It is deliberately permissive
about expressions (the language server owns semantic validation) but complete enough for Vox
declaration syntax:

- multi-modifier declarations (`public static`), `modify`/`CanAppend`/`Append` prefixes,
  `template <typename T>`, base lists `class X(Base)`, `const` methods
- fields and locals share one `variable_declaration` node — Vox has no syntactic difference
- `{}` collection literals, `[]` array literals and `int[]` array *types* both work
- parameter markers `*` (variadic), `/` (prefix) and `&` (reference), `void(T)` function types,
  `tuple[A, B]` types, `T name -> Constraint["a", "b"]` constraints
- `foreach (type name; name in xs)`, `switch ... when Type`, `signal`, `extern` blocks
- dotted type names (`window.Window`) and conversion calls (`int(x)`)

### Building the grammar wasm

Zed loads grammars as WASI *reactor* shared modules: memory and the indirect function table are
imported from the host, and the module exports `tree_sitter_vox`, `_initialize` and
`__wasm_apply_data_relocs`. Run

```
pwsh -File scripts/build-grammar-wasm.ps1 [-Install]
```

to compile `parser.c` with `zig cc -c -fPIC` and link it with the `wasm-ld` that ships in the Rust
toolchain (`--shared --experimental-pic --import-memory`). zig's own linker driver rejects
`--experimental-pic`, which is why the build is split in two steps.

`-Install` copies the result to
`%LOCALAPPDATA%\Zed\extensions\installed\vox\grammars\vox.wasm`. Zed skips recompiling a grammar
whose wasm is newer than `parser.c`, so the copy also gets a fresh timestamp.

The machine has no wasi-sdk, so `%LOCALAPPDATA%\Zed\extensions\build\wasi-sdk` holds a small
`clang.exe` shim (`scripts/wasi-clang-shim.c`) that forwards to `zig cc` with `-target
wasm32-wasi -mexec-model=reactor` and drops `-Wl,--max-memory=...` (zig cannot parse it). It is
only used if the prebuilt wasm is stale.

### Validating without an editor

`tmp/wasmcheck/check.cjs` loads the wasm through `web-tree-sitter`, parses files and runs all four
queries:

```
node tmp/wasmcheck/check.cjs demo.vox
node tmp/wasmcheck/check.cjs (Get-ChildItem D:\VoxCompiler_2.1.0\Lib\Code -Recurse -Filter *.v).FullName
```

It reports the node count, `ERROR`/`MISSING` count and how many capture names matched.

