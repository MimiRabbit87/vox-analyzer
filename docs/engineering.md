# Engineering

How the project is built, tested, released and published.

## Requirements

| Tool | Version | Needed for |
| --- | --- | --- |
| Node.js | 18+ (CI: 20 and 22) | everything |
| npm | ships with Node | dependencies (`package-lock.json` is committed) |
| Rust + `wasm32-wasip2` target | current stable | `zed-vox` only |
| Vox compiler | 2.1.0 | optional: `vox.exe` ground-truth probes, `VOX_STDLIB` |

The standard library is **vendored** in `test/fixtures/Lib/Code`, so a clean checkout runs the
whole suite without a Vox install. Set `VOX_STDLIB` to use a local compiler instead. See
[test/fixtures/README.md](../test/fixtures/README.md).

## Commands

| Command | What it does |
| --- | --- |
| `npm ci` | reproducible install from the lockfile |
| `npm run build` | `tsc` into `dist/` (also the type check) |
| `npm test` | build, then run every `dist/test/*.test.js` |
| `npm run lsp-smoke` | starts the real server over stdio and exercises the protocol |
| `npm run check:grammar` | parses the samples + stdlib with `vox-grammar/vox.wasm`, compiles the Zed queries |
| `npm run release` | bundles `release/vox-analyzer/vox-lsp.js` with esbuild (+ launchers and editor configs) |
| `npm run verify` | build + tests + grammar check (the pre-release gate) |

`scripts/run-tests.mjs` collects the test files itself; adding `src/test/foo.test.ts` is enough,
no script edit needed.

## Repository layout

```
.github/workflows/   CI and release automation
docs/                language notes, formatter rules, diagnostics, this file
scripts/             build/release/grammar/test helpers
src/                 the server (see README for the module map)
test/fixtures/       vendored Vox 2.1.0 standard library (.v files only)
zed-vox/             Zed extension: language config + extension.wasm
vox-grammar/         separate git repository (grammar + queries), not tracked here
```

`vox-grammar/` is its own repository, so it is listed in `.gitignore`. Clone it next to this
project to run `npm run check:grammar`:

```powershell
git clone https://github.com/<owner>/vox-grammar vox-grammar
```

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request:

1. `npm ci`, `npm run build`
2. `npm test` (163 tests) on **Ubuntu and Windows**, Node **20 and 22**
3. `npm run lsp-smoke` — the real server over stdio
4. `npm run release`, then `vox-lsp.js --version` to prove the bundle boots

A second `grammar` job runs `npm run check:grammar` only when `vox-grammar/vox.wasm` exists in
the checkout (it is skipped on a plain clone, because the grammar is a separate repository).

Everything the tests need is committed, including the standard library snapshot, so CI is
hermetic and does not download a compiler.

## Versioning

The version lives in **two** places and both must be bumped together:

- `package.json` → `version`
- `src/server.ts` → `const VERSION`

`--version`, the LSP `serverInfo` and the release archive name all read from those. Versions are
plain semver (`0.21.0`); pre-1.0 means the LSP capability surface is still moving.

## Releasing

The bundle is `release/vox-analyzer/`: a single `vox-lsp.js` (no `node_modules`), `vox-lsp.cmd`,
`vox-lsp.sh`, `zed-settings.json`, `nvim.lua` and `README.txt`.

Local release:

```powershell
# bump both version fields first
npm run verify
npm run release
node release/vox-analyzer/vox-lsp.js --check demo.vox
```

Tagged release (recommended):

```powershell
git tag v0.21.0
git push origin v0.21.0
```

`.github/workflows/release.yml` then runs the tests, builds the bundle, zips it and attaches
`vox-analyzer-v0.21.0.zip` to the GitHub release (`workflow_dispatch` can also take a tag).

## Publishing

### npm (not done yet)

`package.json` is still `"private": true`. To publish the server to npm:

1. remove `"private": true`, add `"repository"`, `"homepage"`, `"bugs"`;
2. add a `"files": ["dist", "release"]` entry (or publish the bundled `vox-lsp.js` only);
3. `npm publish --access public`.

The `bin` entry (`vox-lsp` → `dist/server.js`) already works for a global install.

### Zed extension

The extension is currently a **development extension**: `zed-vox/extension.toml` points at the
grammar through `file:///` and `src/lib.rs` falls back to the local release bundle
(`D:\vox_projects\vox_analyzer\release\vox-analyzer\vox-lsp.js`, override with `VOX_LSP_JS`).

To publish it in the Zed extension registry:

1. Push `vox-grammar` to a **public** repository (it needs `grammar.js`, `queries/`,
   `tree-sitter.json`, `src/parser.c`).
2. Point `zed-vox/extension.toml` at it and pin the commit:

   ```toml
   [grammars.vox]
   repository = "https://github.com/<owner>/vox-grammar"
   rev = "<40-character commit sha>"
   ```

   Bump `rev` whenever the grammar changes (the old rev must stay reachable in history).
3. Make the language server downloadable from the extension: a published extension cannot
   contain `vox-lsp.js` inside `extension.wasm`, so `src/lib.rs` must fetch it from a release
   asset (for example `https://github.com/<owner>/vox-analyzer/releases/latest/download/vox-lsp.js`)
   with `zed_extension_api::download_file`, cache it in the extension's working directory and
   launch it with `node`. Until that is implemented the extension only works on this machine.
4. Build `extension.wasm` (`cd zed-vox; .\build.ps1`), install it with
   `zed: install dev extension` to verify, then add the extension to
   [zed-industries/extensions](https://github.com/zed-industries/extensions) through a pull
   request (`extensions.toml` entry + a git submodule for the extension repository).

Until steps 1–3 are done, install a dev extension instead:

```powershell
cd zed-vox
.\build.ps1
# Zed: Extensions -> Install Dev Extension -> select this folder
```

### Grammar

`vox-grammar` is generated by tree-sitter and validated by the main repository's
`npm run check:grammar` (34 files, 0 problems). Rebuild the WASM used by Zed and by the checker
with `scripts/build-grammar-wasm.ps1 -Install`; the script copies it into the installed Zed
extension as well.

## Notes

- `dist/` and `release/` are build output and are ignored by git.
- The formatter has its own rule document: [formatting.md](formatting.md).
- Diagnostics messages and their quick fixes: [diagnostics.md](diagnostics.md).
- Grammar coverage and samples: [grammar-spec.md](grammar-spec.md).
