[CmdletBinding()]
param(
    [ValidatePattern('^COM[0-9]+$')]
    [string]$Port,
    [switch]$ListPorts,
    [switch]$Rebuild,
    [string]$DockerImage = 'velxio-local-mosfet:latest'
)

$ErrorActionPreference = 'Stop'

$devices = @(Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue)
$serialPorts = @(
    foreach ($device in $devices) {
        $deviceParameters = "HKLM:\SYSTEM\CurrentControlSet\Enum\$($device.InstanceId)\Device Parameters"
        $name = Get-ItemPropertyValue -LiteralPath $deviceParameters -Name PortName -ErrorAction SilentlyContinue
        if (-not $name -and $device.FriendlyName -match '\((COM[0-9]+)\)') {
            $name = $Matches[1]
        }
        if ($name -match '^COM[0-9]+$') {
            [pscustomobject]@{
                Port = $name
                Name = $device.FriendlyName
                IsEspressif = $device.InstanceId -like 'USB\VID_303A&PID_1001*'
            }
        }
    }
)
foreach ($name in [IO.Ports.SerialPort]::GetPortNames()) {
    if ($name -notin $serialPorts.Port) {
        $serialPorts += [pscustomobject]@{ Port = $name; Name = 'Serial port'; IsEspressif = $false }
    }
}

function Show-SerialPorts {
    if ($serialPorts.Count -eq 0) {
        Write-Host 'Windows sees no COM ports.'
        return
    }
    Write-Host 'Available COM ports'
    foreach ($device in ($serialPorts | Sort-Object { [int]($_.Port -replace '^COM') })) {
        $label = if ($device.IsEspressif) { 'Espressif USB Serial/JTAG' } else { $device.Name }
        Write-Host "  $($device.Port)  $label"
    }
}

if ($ListPorts) {
    Show-SerialPorts
    return
}
if ($Port) {
    if ($Port -notin $serialPorts.Port) {
        Write-Host "$Port is not available." -ForegroundColor Yellow
        Show-SerialPorts
        exit 1
    }
} else {
    $candidates = @($serialPorts | Where-Object IsEspressif)
    if ($candidates.Count -ne 1) {
        if ($candidates.Count -eq 0) {
            Write-Host 'No XIAO USB serial port found. Connect the board with a USB data cable and rerun.' -ForegroundColor Yellow
        } else {
            Write-Host 'Multiple Espressif boards found. Rerun with -Port and the COM port for your XIAO.' -ForegroundColor Yellow
        }
        Show-SerialPorts
        exit 1
    }
    $Port = $candidates[0].Port
}

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    throw 'uv is required to run esptool. Install uv and run this script again.'
}

Write-Host "Detecting the board on $Port..."
$chipInfo = (& uv run --no-project --with esptool==4.11.0 python -m esptool --chip auto --port $Port chip_id) -join "`n"
if ($LASTEXITCODE -ne 0) {
    Write-Host $chipInfo
    throw "Could not read the chip on $Port. Close other serial monitors and check the USB connection."
}
if ($chipInfo -notmatch '(?m)^Chip is (ESP32-[A-Z][0-9]+)') {
    throw "Could not identify the chip on $Port."
}
$chipName = $Matches[1]
$chip = $chipName.ToLowerInvariant() -replace '-', ''
if ($chip -notin 'esp32s3', 'esp32c6') {
    throw "The pin test supports the XIAO ESP32-S3 and XIAO ESP32-C6, but $Port has $chipName."
}
Write-Host "Found $chipName."

$project = Join-Path $PSScriptRoot 'pin-test'
$buildName = "board-test-$chip"
$build = Join-Path $project "build/$buildName"
$stamp = Join-Path $build 'source-hashes.txt'
$flashConfig = Join-Path $build 'flasher_args.json'

$sources = @('CMakeLists.txt', 'sdkconfig.defaults', "sdkconfig.defaults.$chip", 'main/CMakeLists.txt', 'main/pin_test.c')
$sourceHashes = foreach ($source in $sources) {
    $hash = (Get-FileHash -LiteralPath (Join-Path $project $source)).Hash
    "$source $hash"
}
$fingerprint = $sourceHashes -join "`n"
$cached = (Test-Path -LiteralPath $stamp) -and (Test-Path -LiteralPath $flashConfig) -and
    ((Get-Content -LiteralPath $stamp -Raw).TrimEnd() -eq $fingerprint)
if ($cached) {
    $config = Get-Content -LiteralPath $flashConfig -Raw | ConvertFrom-Json
    $cached = $null -ne $config.flash_files
    if ($cached) {
        foreach ($file in $config.flash_files.PSObject.Properties.Value) {
            $cached = $cached -and (Test-Path -LiteralPath (Join-Path $build $file) -PathType Leaf)
        }
    }
}

if ($Rebuild -or -not $cached) {
    Write-Host "Building the pin-test firmware for $chipName..."
    New-Item -ItemType Directory -Path $build -Force | Out-Null
    Set-Content -LiteralPath $stamp -Value ''
    if (Get-Command idf.py -ErrorAction SilentlyContinue) {
        $nativeBuild = Join-Path $project "build/native-$chip"
        if ($Rebuild -and (Test-Path -LiteralPath (Join-Path $nativeBuild 'CMakeCache.txt'))) {
            & idf.py -C $project -B $nativeBuild "-DIDF_TARGET=$chip" fullclean
            if ($LASTEXITCODE -ne 0) { throw 'Could not clean the native ESP-IDF build.' }
        }
        & idf.py -C $project -B $nativeBuild "-DIDF_TARGET=$chip" "-DSDKCONFIG=$nativeBuild/sdkconfig" build
        if ($LASTEXITCODE -eq 0) {
            $nativeConfig = Get-Content -LiteralPath (Join-Path $nativeBuild 'flasher_args.json') -Raw | ConvertFrom-Json
            foreach ($file in $nativeConfig.flash_files.PSObject.Properties.Value) {
                $destination = Join-Path $build $file
                New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
                Copy-Item -LiteralPath (Join-Path $nativeBuild $file) -Destination $destination -Force
            }
            Copy-Item -LiteralPath (Join-Path $nativeBuild 'flasher_args.json') -Destination $flashConfig -Force
        }
    } elseif (Get-Command docker -ErrorAction SilentlyContinue) {
        & docker run --rm --mount "type=bind,source=$project,target=/pin-test" --workdir /pin-test `
            --entrypoint bash $DockerImage -lc "source /opt/esp-idf-v5/export.sh && mkdir /tmp/pin-test && cp -r CMakeLists.txt sdkconfig.defaults sdkconfig.defaults.$chip main /tmp/pin-test && idf.py -C /tmp/pin-test -DIDF_TARGET=$chip build && cd /tmp/pin-test/build && cp --parents flasher_args.json datalens_pin_test.bin bootloader/bootloader.bin partition_table/partition-table.bin /pin-test/build/$buildName"
    } else {
        throw 'Open an ESP-IDF 5.5 terminal or start Docker Desktop with the Velxio image installed.'
    }
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $flashConfig)) {
        throw 'The pin-test build failed. Check the build output above.'
    }
    Set-Content -LiteralPath $stamp -Value $fingerprint
    $config = Get-Content -LiteralPath $flashConfig -Raw | ConvertFrom-Json
} else {
    Write-Host 'Using the existing pin-test build.'
}

$flashFiles = foreach ($entry in $config.flash_files.PSObject.Properties) {
    $entry.Name
    $entry.Value
}
Write-Host "Flashing the pin-test firmware on $Port..."
Push-Location -LiteralPath $build
try {
    & uv run --no-project --with esptool==4.11.0 python -m esptool --chip $chip --port $Port `
        write_flash $config.write_flash_args @flashFiles
    if ($LASTEXITCODE -ne 0) {
        throw "Flashing failed on $Port. Close other serial monitors and check the USB connection."
    }
} finally {
    Pop-Location
}

Write-Host 'Running the pin test...'
$watch = [Diagnostics.Stopwatch]::StartNew()
$result = $null
while ($watch.Elapsed.TotalSeconds -lt 20 -and -not $result) {
    $serial = [IO.Ports.SerialPort]::new($Port, 115200)
    $serial.WriteTimeout = 500
    try {
        $serial.Open()
        $buffer = ''
        $nextRequest = 0
        while ($watch.Elapsed.TotalSeconds -lt 20) {
            if ($watch.ElapsedMilliseconds -ge $nextRequest) {
                $serial.Write('t')
                $nextRequest = $watch.ElapsedMilliseconds + 1000
            }
            Start-Sleep -Milliseconds 100
            $buffer += $serial.ReadExisting()
            $report = [regex]::Match($buffer, '(?ms)^RAILTEST start\r?\n(.+?)^RAILTEST end\r?\n')
            if ($report.Success) {
                $result = $report.Groups[1].Value.Trim()
                break
            }
        }
    } catch [IO.IOException], [UnauthorizedAccessException], [TimeoutException] {
        Start-Sleep -Milliseconds 250
    } finally {
        $serial.Dispose()
    }
}
if (-not $result) {
    throw "Flashing succeeded, but no complete test report arrived on $Port. Close any serial monitor and check the USB connection."
}
$result
