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

Three repositories, each with one job:

| Repository | Contains |
| --- | --- |
| [`vox-analyzer`](https://github.com/MimiRabbit87/vox-analyzer) | the language server (this checkout) |
| [`vox-grammar`](https://github.com/MimiRabbit87/vox-grammar) | tree-sitter grammar + editor queries |
| [`vox-zed`](https://github.com/MimiRabbit87/vox-zed) | the Zed extension (`extension.toml`, `src/lib.rs`, language config) |

Inside this checkout:

```
.github/workflows/   CI and release automation
docs/                language notes, formatter rules, diagnostics, this file
scripts/             build/release/grammar/test helpers
src/                 the server (see README for the module map)
test/fixtures/       vendored Vox 2.1.0 standard library (.v files only)
vox-grammar/         clone of the grammar repository (git-ignored here)
zed-vox/             clone of the extension repository (git-ignored here)
```

Both siblings are git-ignored, so cloning them next to the server is safe. Clone them to run the
grammar check or to work on the editor side:

```powershell
git clone https://github.com/MimiRabbit87/vox-grammar vox-grammar
git clone https://github.com/MimiRabbit87/vox-zed zed-vox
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
git tag v0.22.0
git push origin v0.22.0
```

`.github/workflows/release.yml` then runs the tests, builds the bundle, and attaches two assets to
the GitHub release (`workflow_dispatch` can also take a tag):

| Asset | Used by |
| --- | --- |
| `vox-analyzer-v0.22.0.zip` | manual installs (the full bundle) |
| `vox-lsp.js` | the Zed extension, always from `releases/latest/download/vox-lsp.js` |

## Publishing

### npm (not done yet)

`package.json` is still `"private": true`. To publish the server to npm:

1. remove `"private": true`;
2. add a `"files": ["dist", "release"]` entry (or publish the bundled `vox-lsp.js` only);
3. `npm publish --access public`.

The `bin` entry (`vox-lsp` → `dist/server.js`) already works for a global install.

### Zed extension

[`vox-zed`](https://github.com/MimiRabbit87/vox-zed) is a complete extension repository:

- `extension.toml` pins the public grammar with `rev = 0bd12e8…`;
- `src/lib.rs` resolves the server as `VOX_LSP_JS` → local checkout → **download from
  `https://github.com/MimiRabbit87/vox-analyzer/releases/latest/download/vox-lsp.js`** into
  `vox-lsp/<version>/vox-lsp.js` in the extension working directory (relative paths returned from
  `language_server_command` are resolved there by Zed);
- it runs that script with `zed::node_binary_path()` (Zed's Node), falling back to `node` on
  `PATH`.

Releasing the extension:

```powershell
cd zed-vox
.\build.ps1                 # cargo build + copy extension.wasm
# bump `version` in extension.toml, repin [grammars.vox].rev, bump SERVER_VERSION in src/lib.rs
git tag v0.3.0
git push --tags
```

Published versions are immutable, so every change needs a new `version`. To get it into the
registry, open a pull request against
[zed-industries/extensions](https://github.com/zed-industries/extensions) that adds a submodule
for `vox-zed` plus an `extensions.toml` entry (`id = "vox"`, `submodule = "vox-zed"`,
`version = "0.3.0"`).

Before submitting, verify the local build with **Extensions → Install Dev Extension**.

### Grammar

`vox-grammar` is generated by tree-sitter and validated by the server repository's
`npm run check:grammar` (34 files, 0 problems). Rebuild the WASM used by Zed and by the checker
with `scripts/build-grammar-wasm.ps1 -Install`; the script copies it into the installed Zed
extension as well. After a grammar change, repin `rev` in `vox-zed/extension.toml`.

## Notes

- `dist/` and `release/` are build output and are ignored by git.
- The formatter has its own rule document: [formatting.md](formatting.md).
- Diagnostics messages and their quick fixes: [diagnostics.md](diagnostics.md).
- Grammar coverage and samples: [grammar-spec.md](grammar-spec.md).
