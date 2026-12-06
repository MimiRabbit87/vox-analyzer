$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

Push-Location $root
try {
    cargo build --release --target wasm32-wasip2
    $wasm = Join-Path $root "target\wasm32-wasip2\release\vox.wasm"
    if (Test-Path $wasm) {
        Copy-Item $wasm (Join-Path $root "extension.wasm") -Force
        Write-Host "==> extension.wasm ready"
    } else {
        Write-Warning "wasm artifact not found at $wasm"
    }
}
finally {
    Pop-Location
}

Write-Host ""
Write-Host "Done. In Zed: Extensions -> Install Dev Extension -> select:"
Write-Host "  $root"
Write-Host "Make sure vox-lsp is on PATH or VOX_LSP_PATH points at vox-lsp.cmd."
