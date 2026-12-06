# Builds the tree-sitter-vox WebAssembly grammar.
#
#   pwsh -File scripts/build-grammar-wasm.ps1 [-Install]
#
# Zed loads grammars as WASI *reactor* shared modules: memory and the indirect
# function table are imported from the host, the module exports
# `tree_sitter_vox`, `_initialize` and `__wasm_apply_data_relocs`. That shape
# comes from linking position-independent objects with `wasm-ld
# --experimental-pic --import-memory`, exactly like `wasi-sdk`'s clang does for
# `clang -fPIC -shared`.
#
# zig's own linker driver refuses `--experimental-pic`, so this script compiles
# with `zig cc -c` and links with the `wasm-ld` that ships with the Rust
# toolchain. With `-Install` the result is copied next to the installed Zed
# extension, where its timestamp makes Zed skip recompiling the parser.

param(
    [switch]$Install
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$grammar = Join-Path $root "vox-grammar"
$src = Join-Path $grammar "src"
$out = Join-Path $grammar "vox.wasm"
$work = Join-Path $root "tmp\wasm-build"

function Find-Tool([string[]]$candidates, [string]$name) {
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) {
            return $candidate
        }
    }
    $command = Get-Command $name -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }
    throw "cannot find $name; pass it via the environment or install it"
}

$zig = Find-Tool @(
    $env:VOX_ZIG,
    (Join-Path $env:LOCALAPPDATA "Zed\extensions\build\wasi-sdk\bin\zig.exe"),
    (Join-Path $root "tmp\zigcheck\node_modules\@oven\zig-win32-x64\zig.exe")
) "zig"

$wasmLd = Find-Tool @(
    $env:VOX_WASM_LD,
    (Join-Path (rustc --print sysroot) "lib\rustlib\x86_64-pc-windows-gnu\bin\gcc-ld\wasm-ld.exe")
) "wasm-ld"

New-Item -ItemType Directory -Force -Path $work | Out-Null

$parserObject = Join-Path $work "parser.o"
$reactorObject = Join-Path $work "reactor.o"

Write-Host "compiling parser.c"
& $zig cc -target wasm32-wasi -fPIC -O2 -c (Join-Path $src "parser.c") -o $parserObject
if ($LASTEXITCODE -ne 0) { throw "zig cc failed for parser.c" }

Write-Host "compiling reactor shim"
& $zig cc -target wasm32-wasi -fPIC -O2 -c (Join-Path $PSScriptRoot "grammar-reactor.c") -o $reactorObject
if ($LASTEXITCODE -ne 0) { throw "zig cc failed for grammar-reactor.c" }

Write-Host "linking $out"
& $wasmLd --shared --experimental-pic --import-memory --no-entry --allow-undefined `
    "--export=tree_sitter_vox" `
    "--export=__wasm_apply_data_relocs" `
    "--export=_initialize" `
    -o $out $parserObject $reactorObject
if ($LASTEXITCODE -ne 0) { throw "wasm-ld failed" }

Write-Host ("built {0:N0} bytes" -f (Get-Item $out).Length)

if ($Install) {
    $target = Join-Path $env:LOCALAPPDATA "Zed\extensions\installed\vox\grammars"
    if (-not (Test-Path $target)) {
        throw "Zed extension is not installed at $target"
    }
    $destination = Join-Path $target "vox.wasm"
    Copy-Item $out $destination -Force
    # Zed skips recompiling when the wasm is newer than parser.c.
    (Get-Item $destination).LastWriteTime = Get-Date
    Write-Host "installed $destination"
}
