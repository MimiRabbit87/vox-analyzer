# Changelog

All notable changes to `vox-analyzer`. The LSP reports its own version through
`vox-lsp --version` and `serverInfo`, so this file follows the same numbers.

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
