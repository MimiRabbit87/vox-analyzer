import { build } from "esbuild";
import * as fs from "node:fs";
import * as path from "node:path";

const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
const releaseDir = path.join("release", "vox-analyzer");

fs.rmSync("release", { recursive: true, force: true });
fs.mkdirSync(releaseDir, { recursive: true });

await build({
    entryPoints: ["src/server.ts"],
    bundle: true,
    platform: "node",
    target: "node18",
    outfile: path.join(releaseDir, "vox-lsp.js"),
    sourcemap: false,
    legalComments: "none",
});

const serverPath = path.join(releaseDir, "vox-lsp.js").replace(/\\/g, "/");

fs.writeFileSync(
    path.join(releaseDir, "vox-lsp.cmd"),
    `@echo off\r\nnode "%~dp0vox-lsp.js" %*\r\n`,
    "utf8",
);
fs.writeFileSync(
    path.join(releaseDir, "vox-lsp.sh"),
    `#!/usr/bin/env sh\nexec node "$(dirname "$0")/vox-lsp.js" "$@"\n`,
    "utf8",
);

fs.writeFileSync(
    path.join(releaseDir, "zed-settings.json"),
    `${JSON.stringify(
        {
            semantic_tokens: "combined",
            lsp: {
                "vox-analyzer": {
                    binary: {
                        path: serverPath,
                        arguments: ["--stdio"],
                    },
                    initialization_options: {
                        stdlibPath: "D:/VoxCompiler_2.1.0/Lib/Code",
                    },
                },
            },
        },
        null,
        2,
    )}\n`,
    "utf8",
);

fs.writeFileSync(
    path.join(releaseDir, "nvim.lua"),
    `-- Neovim 0.10+ (drop-in ~/.config/nvim/lua/vox.lua and require it)
vim.filetype.add({ extension = { v = "vox", vox = "vox", voxs = "vox" } })

vim.lsp.config("vox_analyzer", {
  cmd = { ${JSON.stringify(path.resolve(releaseDir, "vox-lsp.cmd"))} },
  filetypes = { "vox" },
  root_markers = { ".git", "vox.json" },
  init_options = {
    stdlibPath = "D:/VoxCompiler_2.1.0/Lib/Code",
  },
})

vim.lsp.enable("vox_analyzer")
`,
    "utf8",
);

fs.writeFileSync(
    path.join(releaseDir, "README.txt"),
    `Vox language server ${version}
=========================================

Contents
  vox-lsp.js     bundled server (needs Node.js 18+)
  vox-lsp.cmd    Windows launcher (stdio)
  vox-lsp.sh     POSIX launcher
  zed-settings.json / nvim.lua   editor configuration snippets

Features
  diagnostics   syntax, unresolved imports, unknown names/members, call arity
  hover         signatures + bilingual doc comments from the standard library
  definition    cross-file, including into Lib/Code; type definition (value -> type)
  completion    using modules, alias., self., locals, keywords
  references / document highlight / rename (stdlib is protected)
  signature help, workspace symbols, call hierarchy, quick fixes (did-you-mean, imports)
  semantic tokens for the whole document and for a range
  document symbols, folding, selection ranges
  formatting    canonical spacing, 120-column wrap, normalised blocks, range formatting
  inlay hints   parameter names at call sites (disable with "inlayHints": false)
  imports       "Organize imports" source action: sorts and de-duplicates using
                declarations without touching the rest of the file

Quick check (no editor needed)
  node vox-lsp.js --check path\\to\\file.v
  -> prints diagnostics and exits non-zero on errors

Server protocol
  node vox-lsp.js --stdio
  Settings arrive as LSP initializationOptions:
    {
      "stdlibPath": "...\\\\Lib\\\\Code",
      "compilerPath": "...\\\\vox.exe",
      "semanticDiagnostics": true,
      "inlayHints": true,
      "formatWidth": 120,
      "formatForceOneLine": 80,
      "formatIndentWidth": 4
    }
  If omitted, the server looks for vox on PATH and the usual install dirs
  (D:\\VoxCompiler_2.1.0, ...\\Lib\\Code).

Zed
  Paste the "lsp" object from zed-settings.json into ~/.config/zed/settings.json.
  Zed only starts a language server for a language it already knows, so a Vox
  language extension (tree-sitter grammar + language id) must be installed or
  built first. Once that exists, add:
    "languages": { "Vox": { "language_servers": ["vox-analyzer"] } }

Neovim
  Use nvim.lua (Neovim 0.10+ with vim.lsp.config) or adapt the cmd for your
  plugin manager.
`,
    "utf8",
);

console.log(`release written to ${releaseDir}`);
console.log(fs.readdirSync(releaseDir).join("\n"));
