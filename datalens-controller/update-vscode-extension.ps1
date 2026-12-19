# Installs the current Velxio VSIX in the default VS Code profile.
# Use -Build to rebuild and package the extension before installing.
[CmdletBinding()]
param(
    [switch]$Build
)

$ErrorActionPreference = 'Stop'
$extensionDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'vscode-extension'
$manifest = Get-Content -LiteralPath (Join-Path $extensionDir 'package.json') -Raw | ConvertFrom-Json
$vsix = Join-Path $extensionDir "$($manifest.name)-$($manifest.version).vsix"
$expectedExtension = "$($manifest.publisher).$($manifest.name)@$($manifest.version)"
$code = Get-Command code.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $code) {
    throw 'VS Code CLI (code.cmd) was not found on PATH.'
}

if ($Build -or -not (Test-Path -LiteralPath $vsix -PathType Leaf)) {
    $npm = Get-Command npm.cmd -CommandType Application | Select-Object -First 1
    & $npm.Source --prefix $extensionDir run package
    if ($LASTEXITCODE -ne 0) {
        throw "Velxio packaging failed (exit code $LASTEXITCODE)."
    }
    if (-not (Test-Path -LiteralPath $vsix -PathType Leaf)) {
        throw "Packaging did not create $vsix."
    }
}

& $code.Source --install-extension $vsix --force
if ($LASTEXITCODE -ne 0) {
    throw "VS Code could not install $vsix (exit code $LASTEXITCODE)."
}

$installed = & $code.Source --list-extensions --show-versions
if ($LASTEXITCODE -ne 0 -or $installed -notcontains $expectedExtension) {
    throw "Could not verify $expectedExtension in the default VS Code profile."
}

Write-Host "Installed $expectedExtension. If VS Code is open, run Developer: Reload Window."
