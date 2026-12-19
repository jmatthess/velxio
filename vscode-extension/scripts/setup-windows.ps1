# Velxio backend provisioning for native Windows: Arduino and Pico boards.
# (ESP32 and Rust need the WSL backend: setup-wsl.sh.)
#
#   powershell -ExecutionPolicy Bypass -File setup-windows.ps1 -BackendDir <dir>
#
# Puts a Python venv and arduino-cli in %USERPROFILE%\.velxio (VELXIO_HOME
# overrides); the cores go to arduino-cli's own data folder. Re-running is
# safe: finished steps are skipped. Keep this file ASCII: PowerShell 5.1 reads
# scripts without a BOM in the system code page.
param([Parameter(Mandatory = $true)][string]$BackendDir)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # makes Invoke-WebRequest fast
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$CliVersion = '1.6.1'
$CliSha256 = 'af2575009a30a0e7963985322857c8ec2439f8ed026c06f293219ee314f99d87'
$BoardUrls = @(
    'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
    'http://drazzy.com/package_drazzy.com_index.json'
)

if ($env:VELXIO_HOME) { $VelxioHome = $env:VELXIO_HOME } else { $VelxioHome = Join-Path $env:USERPROFILE '.velxio' }
$Bin = Join-Path $VelxioHome 'bin'
$VenvPython = Join-Path $VelxioHome 'venv\Scripts\python.exe'
$Cli = Join-Path $Bin 'arduino-cli.exe'

function Write-Step([string]$Text) { Write-Host "`n[velxio-setup] $Text" -ForegroundColor Cyan }

function Invoke-Native([string]$Exe, [string[]]$Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe $($Arguments -join ' ') failed (exit code $LASTEXITCODE)" }
}

# The path of a Python 3.10+, or nothing. The Microsoft Store's python.exe stub
# and old versions both fail the probe.
function Find-Python {
    $probe = 'import sys, venv; print(sys.executable) if sys.version_info >= (3, 10) else sys.exit(1)'
    foreach ($candidate in @(@('py', '-3'), @('python'), @('python3'))) {
        if (-not (Get-Command $candidate[0] -ErrorAction SilentlyContinue)) { continue }
        $ErrorActionPreference = 'Continue'   # 5.1 turns redirected stderr into errors
        $found = & $candidate[0] @($candidate | Select-Object -Skip 1) -c $probe 2>$null
        if ($LASTEXITCODE -eq 0 -and $found) { return $found }
    }
}

function Install-Velxio {
    if (-not (Test-Path (Join-Path $BackendDir 'app\main.py'))) { throw "No Velxio backend in $BackendDir" }
    New-Item -ItemType Directory -Force $Bin | Out-Null

    Write-Step "Python packages in $VelxioHome\venv"
    $venvWorks = $false
    if (Test-Path $VenvPython) {
        $ErrorActionPreference = 'Continue'
        & $VenvPython -m pip --version 2>$null | Out-Null
        $venvWorks = $LASTEXITCODE -eq 0
        $ErrorActionPreference = 'Stop'
    }
    if (-not $venvWorks) {
        $python = Find-Python
        if (-not $python) {
            throw 'Python 3.10 or newer was not found. Install it from https://www.python.org/downloads/ and run "Velxio: Set Up" again.'
        }
        Write-Host "Using $python"
        Invoke-Native $python @('-m', 'venv', '--clear', (Join-Path $VelxioHome 'venv'))
    }
    Invoke-Native $VenvPython @('-m', 'pip', 'install', '--quiet', '--disable-pip-version-check',
        '-r', (Join-Path $BackendDir 'requirements.txt'))

    Write-Step "arduino-cli $CliVersion"
    $installed = ''
    if (Test-Path $Cli) { $installed = (& $Cli version) -join ' ' }
    if ($installed -notmatch "Version: $([regex]::Escape($CliVersion))\b") {
        $zip = Join-Path $VelxioHome 'arduino-cli.zip'
        Invoke-WebRequest -UseBasicParsing -OutFile $zip `
            "https://github.com/arduino/arduino-cli/releases/download/v$CliVersion/arduino-cli_${CliVersion}_Windows_64bit.zip"
        $hash = (Get-FileHash -Algorithm SHA256 $zip).Hash
        if ($hash -ne $CliSha256) { Remove-Item $zip; throw "arduino-cli download has the wrong checksum ($hash)" }
        Expand-Archive -Force $zip $Bin
        Remove-Item $zip
    }
    Invoke-Native $Cli @('version')

    Write-Step 'Arduino and Pico cores (a few hundred MB the first time)'
    $config = (& $Cli config dump --json | Out-String | ConvertFrom-Json).config
    $known = @()
    if ($config.board_manager) { $known = @($config.board_manager.additional_urls) }
    foreach ($url in $BoardUrls) {
        if ($known -notcontains $url) { Invoke-Native $Cli @('config', 'add', 'board_manager.additional_urls', $url) }
    }
    # The ATtiny index host is often down, so start from the bundled copy.
    $data = (& $Cli config get directories.data | Out-String).Trim()
    New-Item -ItemType Directory -Force $data | Out-Null
    foreach ($seed in Get-ChildItem (Join-Path $BackendDir 'board-indexes') -Filter 'package_*.json') {
        $copy = Join-Path $data $seed.Name
        if (-not (Test-Path $copy)) { Copy-Item $seed.FullName $copy }
    }
    & $Cli core update-index
    if ($LASTEXITCODE -ne 0) { Write-Warning 'A board index could not be updated. Continuing with the ones that were.' }
    Invoke-Native $Cli @('core', 'install', 'arduino:avr')
    Invoke-Native $Cli @('core', 'install', 'rp2040:rp2040')
    & $Cli core install 'ATTinyCore:avr@1.4.1'
    if ($LASTEXITCODE -ne 0) { Write-Warning 'ATTinyCore did not install. Only ATtiny85 sketches need it.' }
}

try {
    Install-Velxio
} catch {
    Write-Host "`n[velxio-setup] FAILED: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
Write-Step 'Done. Open a sketch and run "Velxio: Run Simulation". You can close this terminal.'
exit 0
