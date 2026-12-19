[CmdletBinding()]
param(
    [string]$BluetoothName,
    [ValidatePattern('^COM[0-9]+$')]
    [string]$Port,
    [ValidateSet('Auto', 'esp32c6', 'esp32s3')]
    [string]$Chip = 'Auto',
    [ValidateSet('Auto', 'Native', 'Docker')]
    [string]$BuildBackend = 'Auto',
    [string]$DockerImage = 'velxio-local-mosfet:latest',
    # For a box with the D2 and D5 wires exchanged.
    [switch]$SwapD2D5,
    [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
$defaultName = 'DataLens Controller'
$maxNameBytes = 20
$utf8 = [Text.UTF8Encoding]::new($false, $true)
do {
    if (-not $PSBoundParameters.ContainsKey('BluetoothName')) {
        $BluetoothName = Read-Host "Bluetooth device name [$defaultName]"
    }
    if ([string]::IsNullOrWhiteSpace($BluetoothName)) {
        $BluetoothName = $defaultName
    }
    $BluetoothName = $BluetoothName.Trim()
    $validName = $BluetoothName -notmatch '\p{Cc}' -and $utf8.GetByteCount($BluetoothName) -le $maxNameBytes
    if (-not $validName) {
        $nameError = "Use a Bluetooth name of at most $maxNameBytes UTF-8 bytes without control characters."
        if ($PSBoundParameters.ContainsKey('BluetoothName')) { throw $nameError }
        Write-Warning $nameError
    }
} until ($validName)

if (-not (Get-Command espflash -ErrorAction SilentlyContinue)) {
    throw 'espflash is required to produce the firmware image.'
}
if (-not $BuildOnly) {
    if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
        throw 'uv is required to run esptool for USB flashing.'
    }
    if (-not $Port) {
        $ports = @(
            Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue |
                Where-Object { $_.InstanceId -like 'USB\VID_303A&PID_1001*' } |
                ForEach-Object {
                    if ($_.FriendlyName -match '\((COM[0-9]+)\)') { $Matches[1] }
                } | Sort-Object -Unique
        )
        if ($ports.Count -ne 1) {
            throw 'Connect one XIAO ESP32-C6 or ESP32-S3 over USB, or specify its COM port with -Port.'
        }
        $Port = $ports[0]
    }
    Write-Host "Detecting the board on $Port..."
    $chipInfo = (& uv tool run --from esptool==5.7.0 esptool --chip auto --port $Port chip-id) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        Write-Host $chipInfo
        throw "Could not read the chip on $Port. Close serial monitors and check the USB connection."
    }
    if ($chipInfo -notmatch 'Chip type:\s+(ESP32-[A-Z][0-9]+)') { throw "Could not identify the chip on $Port." }
    $detected = $Matches[1].ToLowerInvariant() -replace '-', ''
    if ($detected -notin 'esp32c6', 'esp32s3') { throw "The controller firmware does not support $detected." }
    if ($Chip -ne 'Auto' -and $Chip -ne $detected) { throw "$Port has $detected, not $Chip." }
    $Chip = $detected
} elseif ($Chip -eq 'Auto') {
    throw 'Choose the chip for -BuildOnly with -Chip esp32c6 or -Chip esp32s3.'
}

if ($Chip -eq 'esp32c6') {
    $chipName = 'ESP32-C6'
    $cargoArgs = @('c6-build')
    $rustTarget = 'riscv32imac-unknown-none-elf'
    $flashSize = '4mb'
} else {
    $chipName = 'ESP32-S3'
    $cargoArgs = @('+esp', 's3-build')
    $rustTarget = 'xtensa-esp32s3-none-elf'
    $flashSize = '16mb'
}

if ($BuildBackend -eq 'Auto' -and $Chip -eq 'esp32c6') {
    # The C6 is RISC-V: stock Rust builds it, with no Espressif toolchain.
    $BuildBackend = if (Get-Command cargo -ErrorAction SilentlyContinue) { 'Native' } else { 'Docker' }
} elseif ($BuildBackend -eq 'Auto') {
    $hasEsp = (Get-Command rustup -ErrorAction SilentlyContinue) -and
        (@(& rustup toolchain list) -match '^esp(?:\s|$)')
    $hasLinker = Get-Command xtensa-esp32s3-elf-gcc -ErrorAction SilentlyContinue
    $BuildBackend = if ($hasEsp -and $hasLinker) { 'Native' } else { 'Docker' }
}

$projectPath = Join-Path $PSScriptRoot 'datalens-controller-v3.vlx'
$buildDir = Join-Path $PSScriptRoot 'target/controller-flash'
$null = New-Item -ItemType Directory -Path $buildDir -Force
$buildLock = [IO.File]::Open((Join-Path $buildDir 'build.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$previousName = $env:DATALENS_BLE_NAME
$previousSwap = $env:DATALENS_SWAP_D2_D5
$sourceFolder = 'source-' + [guid]::NewGuid().ToString('N')
$sourceDir = Join-Path $buildDir $sourceFolder
try {
    # The v3 export contains the complete firmware project. Refresh it each build.
    $project = Get-Content -LiteralPath $projectPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $board = @($project.boards | Where-Object { $_.id -eq $project.activeBoardId })
    if ($board.Count -ne 1 -or $board[0].boardKind -ne 'xiao-esp32-s3') {
        throw 'The v3 project must have an active XIAO ESP32-S3 board.'
    }
    $group = $project.fileGroups.PSObject.Properties[$board[0].activeFileGroupId]
    if (-not $group -or -not ($group.Value.name -contains 'Cargo.toml')) {
        throw 'The v3 project is missing its Rust firmware sources.'
    }
    foreach ($file in $group.Value) {
        if ($file.name -notmatch '^(?:Cargo\.toml|Cargo\.lock|build\.rs|rust-toolchain\.toml|\.clippy\.toml|\.gitignore|\.cargo/[\w.-]+\.toml|src/(?:[\w-]+/)*[\w-]+\.rs)$') {
            throw "Invalid firmware file path in the v3 project: $($file.name)"
        }
        $destination = Join-Path $sourceDir $file.name
        $null = New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force
        [IO.File]::WriteAllText($destination, $file.content, $utf8)
    }

    $env:DATALENS_BLE_NAME = $BluetoothName
    $env:DATALENS_SWAP_D2_D5 = if ($SwapD2D5) { '1' } else { $null }
    if ($SwapD2D5) { Write-Host 'Building for a box with D2 and D5 swapped.' }
    Write-Host "Building $chipName firmware for '$BluetoothName' using $BuildBackend..."
    Push-Location -LiteralPath $sourceDir
    try {
        if ($BuildBackend -eq 'Native') {
            $targetDir = 'native-target'
            & cargo @cargoArgs --locked --target-dir (Join-Path $buildDir $targetDir)
        } else {
            if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
                throw 'Install the native ESP Rust toolchain or make the Velxio Docker image available.'
            }
            $targetDir = 'docker-target'
            $cacheArgs = @()
            $running = & docker ps --filter 'name=^/velxio-esp32$' --format '{{.Names}}'
            if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop or use the native ESP Rust toolchain.' }
            if ($running -contains 'velxio-esp32') { $cacheArgs = @('--volumes-from', 'velxio-esp32') }
            & docker run --rm @cacheArgs --mount "type=bind,source=$buildDir,target=/workspace" `
                --workdir "/workspace/$sourceFolder" --env DATALENS_BLE_NAME --env DATALENS_SWAP_D2_D5 --entrypoint bash $DockerImage `
                -c "export PATH=/opt/rust/cargo/bin:/opt/xtensa-esp-elf/bin:`$PATH; cargo $cargoArgs --locked --target-dir /workspace/docker-target"
        }
        if ($LASTEXITCODE -ne 0) { throw "The $chipName firmware build failed." }
    } finally {
        Pop-Location
    }

    $elf = Join-Path $buildDir "$targetDir/$rustTarget/release/velxio_rust"
    $image = Join-Path $buildDir 'controller.bin'
    & espflash save-image --chip $Chip --flash-size $flashSize $elf $image
    if ($LASTEXITCODE -ne 0) { throw "Could not generate the $chipName application image." }
    if ($BuildOnly) {
        Write-Host "Built $image"
        return
    }

    $esptool = @('tool', 'run', '--from', 'esptool==5.7.0', 'esptool', '--chip', $Chip, '--port', $Port)
    $tablePath = Join-Path $buildDir 'partition-table.bin'
    & uv @esptool read-flash 0x8000 0x1000 $tablePath
    if ($LASTEXITCODE -ne 0) { throw "Could not read the partition table on $Port." }
    $table = [IO.File]::ReadAllBytes($tablePath)
    $factorySize = 0
    $compatibleNvs = $false
    for ($i = 0; $i + 32 -le $table.Length -and $table[$i] -eq 0xAA -and $table[$i + 1] -eq 0x50; $i += 32) {
        $offset = [BitConverter]::ToUInt32($table, $i + 4)
        $size = [BitConverter]::ToUInt32($table, $i + 8)
        if ($table[$i + 2] -eq 0 -and $table[$i + 3] -eq 0 -and $offset -eq 0x10000) {
            $factorySize = $size
        }
        if ($table[$i + 2] -eq 1 -and $table[$i + 3] -eq 2 -and $offset -le 0xC000 -and ($offset + $size) -ge 0xF000) {
            $compatibleNvs = $true
        }
    }
    if (-not $compatibleNvs -or $factorySize -lt (Get-Item -LiteralPath $image).Length) {
        throw 'This board needs the v3 bootloader and partition layout before it can be updated.'
    }

    Write-Host "Flashing '$BluetoothName' on $Port..."
    & uv @esptool write-flash 0x10000 $image
    if ($LASTEXITCODE -ne 0) { throw "Flashing failed on $Port. Close serial monitors and check the USB connection." }
    Write-Host "Flash verified. Bluetooth name: $BluetoothName"
} finally {
    $env:DATALENS_BLE_NAME = $previousName
    $env:DATALENS_SWAP_D2_D5 = $previousSwap
    $buildLock.Dispose()
    $source = Get-Item -LiteralPath $sourceDir -ErrorAction SilentlyContinue
    if ($source -and $source.Parent.FullName -eq (Get-Item -LiteralPath $buildDir).FullName -and
        $source.Name -eq $sourceFolder -and -not ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $source.FullName -Recurse -Force
    }
}
