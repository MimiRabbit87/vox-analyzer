# Zed extension for Vox

This folder is a **Zed dev extension**: it teaches Zed about the Vox language and
connects the `vox-analyzer` language server.

The language uses the **native tree-sitter-vox grammar** from `../vox-grammar`
(`grammar = "vox"` in `languages/vox/config.toml`). That grammar parses every file
in `Lib/Code` without error nodes, so highlighting, rainbow brackets, auto-indent
and the outline all follow real Vox syntax rather than an approximation.

The language server still does the real work — diagnostics, hover, go to
definition, references, completion, rename, folding and formatting. With
`"semantic_tokens": "combined"` in Zed's settings the two layers are added on top
of each other; `"full"` hides the tree-sitter colours.

## Prerequisites

- **Node 18+** and the `vox-analyzer` release, e.g.
  `D:\vox_projects\vox_analyzer\release\vox-analyzer\vox-lsp.cmd`.
- **Rust** via rustup (Zed compiles the extension itself to `wasm32-wasip2`).
- A **local clone of the grammar repository**: `[grammars.vox]` in
  `extension.toml` points at `file:///D:/vox_projects/vox_analyzer/vox-grammar`
  with a pinned `rev`, so `vox-grammar` must contain a git repository at that
  revision. Zed clones it under
  `%LOCALAPPDATA%\Zed\extensions\installed\vox\grammars\vox`.

## Build

```powershell
cd D:\vox_projects\vox_analyzer\zed-vox
.\build.ps1
```

## Install in Zed

1. Quit Zed completely, then reopen it (installed extension files are locked while
   Zed runs).
2. Make `vox-lsp` reachable: add the release folder to `PATH`, or set
   `VOX_LSP_JS` to the full path of `vox-lsp.js` in your shell (the extension runs
   it with `node`, so it must be the `.js`, not the `.cmd`).
3. Build the grammar wasm once (see `..\docs\highlighting.md`):

   ```powershell
   pwsh -File D:\vox_projects\vox_analyzer\scripts\build-grammar-wasm.ps1 -Install
   ```

   Zed skips compiling the grammar itself when that wasm is newer than
   `parser.c`, which is why the file has to be installed explicitly.
4. Zed → Extensions → **Install Dev Extension** → select this `zed-vox` folder.
5. Open `demo.vox` (in the repository root) or any `.vox` file; the status bar
   should show **Vox**.
6. If the standard library is not found automatically, add to
   `~/.config/zed/settings.json`:

```json
{
  "lsp": {
    "vox-analyzer": {
      "initialization_options": {
        "stdlibPath": "D:/VoxCompiler_2.1.0/Lib/Code"
      }
    }
  }
}
```

Check `zed: open log` if the server does not start; a grammar problem shows up as
`failed to load language Vox`.

## Notes

- `.v` is also used by Verilog/V; use `.vox` or disable the other language
  extension if the wrong language wins.
- You can test the server without Zed:
  `node release\vox-analyzer\vox-lsp.js --check demo.vox`.
- After changing the grammar, run `tree-sitter generate` in `vox-grammar`, commit
  the result, update `rev` in `extension.toml`, rebuild the wasm and restart Zed.

## Publishing

This folder is set up for local development (`file:///` grammar, local server path).
To publish it in the Zed extension registry the grammar needs a public repository, the
server must be downloadable at runtime, and the `rev` has to be repinned — the exact
steps are in [../docs/engineering.md](../docs/engineering.md#zed-extension).
