# Copies the extension in this repository into the Zed "installed extensions"
# directory. Zed must be closed, otherwise the installed files are locked.
#
#   pwsh -File scripts/install-zed-extension.ps1
#
# The script fails loudly instead of leaving a half-copied extension behind.

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root "zed-vox"
$target = Join-Path $env:LOCALAPPDATA "Zed\extensions\installed\vox"

if (-not (Test-Path $source)) {
    throw "extension source not found: $source"
}

$running = Get-Process Zed -ErrorAction SilentlyContinue
if ($running) {
    throw "Zed is running (pid $($running.Id -join ', ')). Quit Zed and run again."
}

if (Test-Path $target) {
    Remove-Item $target -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $target | Out-Null

Copy-Item (Join-Path $source "extension.toml") $target
Copy-Item (Join-Path $source "extension.wasm") $target
Copy-Item (Join-Path $source "languages") $target -Recurse

# Cargo build artefacts are huge and irrelevant to Zed's extension loading.
if (Test-Path (Join-Path $source "target")) {
    Write-Host "skipping Rust build artefacts (target/)"
}

Get-ChildItem $target -Recurse -File | ForEach-Object {
    Write-Host ("  {0}" -f $_.FullName.Substring($target.Length + 1))
}
Write-Host "installed to $target"
