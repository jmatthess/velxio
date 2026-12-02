# ESP32 component compatibility matrix

`test/backend/integration/test_esp32_component_matrix.py` checks that the
components people actually wire to an ESP32 work on **every** ESP32 family
Velxio emulates in QEMU. When a component works on one chip, the matrix shows
whether it also works on the others, and adding a component checks it on all
four chips at once.

- **Rows**: one representative component per bus. Each row names the example
  in `frontend/src/data/examples*.ts` that its sketch mirrors, and the part in
  `components-metadata.json` it stands for. A test checks that both exist, so
  a renamed example or part fails the run.
- **Columns**: the four board families: `esp32`, `esp32-s3`, `esp32-c3` and
  `esp32-c6`. The C6 column compiles for the XIAO ESP32-C6
  (`esp32:esp32:XIAO_ESP32C6`), the C6 board Velxio ships. Its `Serial` is
  HWCDC on the USB Serial/JTAG (uart 16).
- **Cell**: compile the row's sketch for the family's FQBN and run it headless
  through the production worker (`backend/app/services/esp32_worker.py`, the
  process the backend starts for each browser tab). The cell then waits for
  the sketch's `MATRIX READY` line and plays the host side: a button press, a
  pot voltage, or a sensor record on the wire. It passes on the **first**
  worker event that shows the component reacted, which is the same event the
  frontend draws the part from.

## What each row asserts

| Row | Part (example) | Bus | Passes when the worker emits |
|---|---|---|---|
| `gpio_button` | `wokwi-pushbutton` + LED (`esp32-blink-led`) | GPIO + interrupt | `gpio_change` on the LED pad, and a FALLING ISR count of exactly 1 after one press (serial) |
| `ledc_servo` | `wokwi-servo` (`esp32-servo`) | LEDC PWM | `gpio_routing` for the servo pad, and `ledc_duty` of about 7.5 % on the channel that routing names, which is what the frontend uses to move the horn |
| `i2c_ssd1306` | `wokwi-ssd1306` (`esp32-oled`) | I2C write | `i2c_transaction {addr 0x3C, data: the init bytes}` and `endTransmission() == 0` |
| `i2c_bmp280` | `bmp280` (`esp32-bmp280`) | I2C register read | chip id `0x58` read back with a repeated start (serial) |
| `spi_ili9341` | `wokwi-ili9341` (`esp32s3-ili9341-hello`) | SPI | `spi_batch` stream containing CASET, its 4 data bytes, RAMWR and a 64-byte bulk pixel write |
| `rmt_ws2812` | `wokwi-neopixel` (`esp32-neopixel-colours`) | RMT | `ws2812_update {pin: the DIN pad, pixels: [the colour]}` |
| `adc_pot` | `wokwi-potentiometer` (`esp32-joystick`) | ADC1 | `set_adc` 1650 mV makes `analogRead()` return about 2048 (serial) |
| `dht22_line` | `wokwi-dht22` (`esp32-dht22`) | single-wire line model | Adafruit DHT prints `T=23.4 H=56.7`, the record's values |
| `hcsr04_line` | `wokwi-hc-sr04` (`esp32-hcsr04`) | echo line model | `pulseIn()` of the echo for a 40 cm target reads 38-42 cm (serial) |
| `uart_loop` (T1) | jumper (probe row) | UART1 over a same-board net | `Serial1` at 115200 sends `HELLO` on its TX pad and reads all 5 bytes back on the jumpered RX pad within 50 ms (`board_nets`) |
| `hw_timer_free` (T2a) | none (probe row) | hardware timer time base | the free-running 1 MHz counter (`timerRead`) advances 1000 +-1 % counts per ms of `millis()`, median of three windows |
| `hw_timer` (T2) | none (probe row) | hardware timer alarm | a 1 kHz auto-reload `timerAlarm` fires 1000 +-2 % times per 1000 ms of `millis()`, median of three windows |
| `spi_idf` (T3) | `wokwi-ili9341` (probe row) | IDF `spi_master` | an interrupt-driven `spi_device_transmit` of 4 bytes full duplex returns `ESP_OK` with the read bytes, and the bytes are in `spi_batch` |
| `ledc_pulse` (T4) | jumper (probe row) | LEDC pad waveform | `ledcReadFreq` = 1000 Hz and `pulseIn` on the jumpered input measures 950-1050 Hz at 23-27 % |

Probe rows (T1-T4, from the 2026-11-12 review) have no gallery example; they
check what a component row cannot see: UART RX at a real baud rate, time
against the virtual clock, interrupt-driven SPI with a read, and the LEDC
level on the pad.

The sketches use only the core API, and the DHT library that the backend
image installs. Third-party drivers such as Adafruit_SSD1306 or ESP32Servo are
not used: the matrix tests the emulator, not library availability.

## Support table (2026-11-13, libqemu-riscv32 72183438 = C6 revision 3, libqemu-xtensa 138bc5a7)

| Row | esp32 | esp32-s3 | esp32-c3 | esp32-c6 |
|---|---|---|---|---|
| gpio_button | pass | pass | pass | pass |
| ledc_servo | pass | pass | pass | pass |
| i2c_ssd1306 | pass | pass | pass | pass |
| i2c_bmp280 | pass | pass | pass | pass |
| spi_ili9341 | pass | pass | xfail (1) | pass |
| rmt_ws2812 | pass | xfail (2) | xfail (3) | pass |
| adc_pot | pass | pass | pass | pass |
| dht22_line | pass | pass | pass | pass |
| hcsr04_line | pass | xfail (4) | xfail (5) | pass |
| uart_loop (T1) | pass | pass | pass | pass |
| hw_timer (T2) | xfail (6) | xfail (7) | xfail (7) | xfail (7) |
| spi_idf (T3) | xfail (8) | xfail (8) | xfail (1) | pass |
| ledc_pulse (T4) | xfail (9) | xfail (9) | xfail (9) | pass |

1. **C3 SPI.** In the C3 picsimlab machine, GP-SPI2 is an unimplemented
   device: there is no picsimlab_spi shim and the CS handler is commented out.
2. **S3 RMT.** The S3 machine has no RMT model.
3. **C3 RMT.** In the C3 picsimlab machine, RMT is an unimplemented device.
4. **S3 HC-SR04.** A 40 cm echo reads about 1200 us (20 cm). The S3's Arduino
   run is on host time while the echo model times the pulse on the guest clock.
5. **C3 HC-SR04.** A 40 cm echo reads 4640 us (80 cm). This predates the C6
   work: the 5933928 baseline reads the same.
6. **ESP32 hardware timer.** `timerAlarm()` never fires (0 ticks). The classic
   machine does not raise the timer-group alarm interrupt that the
   arduino-esp32 3.x GPTimer driver uses.
7. **Hardware timer alarm rate on the S3, C3 and C6.** 965-978 alarms per
   1000 ms (-2.5 %). On silicon the auto-reload happens in the counter at the
   alarm instant, so a 1 kHz alarm counts exactly 1000. The timer-group model
   reloads only when the ISR re-arms the alarm, so every period gains the
   interrupt latency (~25 us); Q2 confirmed this. The time base is correct:
   the free-running counter row (`hw_timer_free`) is within 1 %.
8. **ESP32/S3 IDF `spi_master`.** Init succeeds, but `spi_device_transmit()`
   never returns: the GP-SPI2 model raises no transaction-done interrupt. The
   Arduino `SPIClass` polls, which is why `spi_ili9341` passes. The C6 passes
   on 72183438.
9. **LEDC pad waveform.** The ESP32, S3 and C3 LEDC models report the duty
   (`ledc_duty`) but drive no level on the pad, so `pulseIn` times out. Only
   the C6 LEDC drives its pad, from C6 revision 3 on.

C6 cells follow the library's revision:
- **Revision 1** (6e37a973): the LEDC, I2C, SPI and RMT cells are expected
  failures.
- **Revision 2** (ce614559): `uart_loop` and `ledc_pulse` are expected
  failures. The UART RX timeout was decoded with the C3 layout, and the LEDC
  drove no pad.

**LEDC routing on every chip.** The servo row used to fail on the S3 and the
C3. `ledc_route_signal` in `esp32_signals.py` applied the classic 71-86
window to both chips, so their LEDC pads were announced under the wrong
channel:

- **S3:** `LEDC_LS_SIG_OUT0` is signal 73, which the window read as HS
  channel 2. The duty landed on no pad.
- **C3:** `LEDC_LS_SIG_OUT0-5` are signals 45-50, outside the window, so no
  pad was ever routed.

It now translates each chip's own row of `LEDC_SIG_OUT_IDX_BY_CHIP` to the
classic id of the channel, as it already did for the C6. The same switch stops
three other misreads: the S3's SPI3_CS0/1 (71, 72) and RMT_SIG_OUT0 (81), and
the C3's FSPICS3-5 (71-73), were all read as LEDC before.

## Expectations: xfail and skip

**C3 SPI cells follow the loaded library.** `velxio_cap_c3_spi >= 1` removes
its historical SPI expected failures. The unreleased shared SPI/GDMA draft
passes the display-write and interrupt-driven IDF cells on both C3 and C6;
the historical support table above still describes its recorded build.
See [the current candidate status](../ESP32C6_CHARACTERISATION.md#shared-c3c6-spi--gdma-draft).

**C6 cells that wait for a QEMU model** (`pending_q2(key, label)` in the row's
`expect`) follow the library under test. They are expected to pass when
`libqemu-riscv32`'s `velxio_cap_c6` is 2 or more, which means the LEDC,
I2C_EXT0, GPSPI2 and RMT models (docs/qemu-patches 0010-0013) are present.
Otherwise they are expected failures. The revision is read in a child
process, so libqemu is never loaded into the pytest process. The same file is
therefore right on an older library and on a newer one.
`VELXIO_MATRIX_C6_HAS=ledc,i2c,...` overrides the set by hand, for a build in
between.

- **xfail** marks a cell the emulator genuinely does not support today: the
  row's `expect` gives the family a reason. The reason must say what is
  missing, concretely enough that the reader knows what to build. The cell
  still has to get as far as the sketch's READY line, so a missing library, a
  failed compile or a boot that never gets there is never hidden behind an
  expected failure. Only then, if the component check fails, does the test
  call `pytest.xfail(reason)`. If the check passes, the test **fails** and
  says to flip the cell. When a library starts carrying a model, delete the
  family from the row's `expect` and update the table above.
- **`skip`** means the cell could not run on this host. That happens when
  libqemu, the chip ROM or the worker is missing, when there is no image and
  no backend to compile one, or when the backend reports a missing Arduino
  header. A skip says nothing about support. Set `VELXIO_MATRIX_STRICT=1` on
  a host that is expected to run everything; every skip then becomes a
  failure.

## Adding a component

Add one `Case(...)` to `CASES` with these fields:

1. **`sketch`**: a `str.format` template. Literal braces are doubled. It
   prints `MATRIX READY` at the end of `setup()` and then exercises the part
   in `loop()`, so that the first matching event can arrive at any time. Use
   only core APIs or libraries the backend image installs.
2. **`pins`**: one dict per family, for all four. Use pads that exist on that
   board. For the C6, use the XIAO pads D0-D10 = GPIO 0, 1, 2, 21, 22, 23, 16,
   17, 19, 20, 18; avoid 12/13 (USB) and 16/17 (UART0). For the C3, avoid
   18/19 and 20/21.
3. **`check(run, pins)`**: the worker event that proves the part reacted,
   read with `run.of('<event type>')`, `run.pin_changes(gpio)`,
   `run.spi_stream()` or `run.after_ready()` (serial lines from all UARTs,
   the C6's USB port included). Assert on what the frontend consumes.
4. Optionally:
   - **`sensors(pins)`**: the worker sensor records, shaped as the tab sends
     them (`sensor_type`, `pin`, `addr`, values).
   - **`actions(pins)`**: `[(seconds_after_ready, worker_command)]`, for
     example `set_pin` or `set_adc`.
   - **`run_s`**: how long the cell may run after the ready line.
5. **`example`** and **`component`**: the example id and the metadata tag the
   row stands for.
6. **`expect`**: `{family: reason}` for every family that does not support
   the part yet. Omit families that should pass.

Run the new row on all four families. Then fix the sketch, or record the
reason, until every cell is either `pass` or a concrete `xfail`.

## Running it

The matrix needs the ESP-IDF / arduino-esp32 toolchain (through the backend)
and the QEMU libraries with their ROMs, which means the Docker image:

```bash
docker exec velxio-dev mkdir -p /tmp/m/repo/test/backend/integration
docker cp test/backend/integration/test_esp32_component_matrix.py velxio-dev:/tmp/m/repo/test/backend/integration/
docker cp test/backend/integration/conftest.py velxio-dev:/tmp/m/repo/test/backend/integration/
docker exec -w /tmp/m/repo velxio-dev python -m pytest -v -rxXs -p no:cacheprovider \
    test/backend/integration/test_esp32_component_matrix.py
# one column or one row:  -k esp32-c6     -k rmt_ws2812
```

(`pip install pytest` first if the image has none. With Git Bash on Windows,
prefix docker commands with `MSYS_NO_PATHCONV=1`.)

| Variable | Meaning |
|---|---|
| `VELXIO_API_BASE` | Backend that compiles the sketches (`POST /api/compile/`). Default: `http://127.0.0.1:80`, then `:3080`. |
| `VELXIO_MATRIX_CACHE` | Hash-keyed image cache, written on compile. Default: `<tmp>/velxio-matrix-cache`. |
| `VELXIO_MATRIX_PREBUILT` | Read-only directory of prebuilt images, looked at first. Use it to skip compiling entirely. |
| `VELXIO_LIBQEMU_XTENSA` / `VELXIO_LIBQEMU_RISCV32` | The library to test, with the chip ROM beside it. Default: `/app/lib`, then `backend/app/services`. Point `VELXIO_LIBQEMU_RISCV32` at a new C3/C6 build. An explicit path with a missing library or ROM fails prerequisites instead of falling back to an installed build. |
| `VELXIO_ESP32_WORKER` | Worker script under test. Default: the repo's, then `/app/app/services`. |
| `VELXIO_MATRIX_STRICT` | `1`: every skip is a failure. |
| `VELXIO_MATRIX_C6_HAS` | Comma list (`ledc,i2c,spi,rmt`) overriding what `velxio_cap_c6 >= 2` says about the C6 library. |

Image files are named `<row>__<family>__<sha256(fqbn, sketch)[:16]>.bin`. An
edited sketch therefore compiles again by itself, and a stale image is never
reused. To fill a cache without running anything:

```bash
docker exec -w /tmp/m/repo/test/backend/integration velxio-dev \
    env VELXIO_MATRIX_CACHE=/tmp/m/cache python test_esp32_component_matrix.py --prebuild [family ...]
```

A full run with prebuilt images takes about 3 minutes (32 cells). On a warm
backend, compiling everything takes a few minutes more. Each family's first
build is a cold IDF build, and so is any sketch that pulls in a library.

## Running it in CI

No workflow runs the matrix today. A runner needs the patched
`libqemu-riscv32.so`, whose QEMU source is licence-gated
(docs/BUILD-QEMU.md section 7), so adding a workflow that builds it is not
possible. A job that would work, once a pinned library is available to CI as
a private artifact:

1. **Container.** Use the published Docker image, which has the toolchains,
   the ROMs and `libqemu-xtensa.so`, plus `pip install pytest`.
2. **Pinned library.** Fetch it from the private artifact store into
   `/opt/velxio-qemu/`, check it against the pinned sha256 (the
   `qemu-backup/SHA256SUMS` hash of the library under test, 72183438...
   today), and put `esp32c3-rom.bin` and `esp32c6-rom.bin` beside it. Export
   `VELXIO_LIBQEMU_RISCV32=/opt/velxio-qemu/libqemu-riscv32.so`.
3. **Prebuilt images.** Fetch the matrix images (the 52 files in
   `velxio-shared/matrix-images`, hash-named) into a directory and export
   `VELXIO_MATRIX_PREBUILT` to it. No compiling is needed. An edited sketch
   changes its hash, so its image is missing and the cell fails under strict
   mode: rebuild the images with `--prebuild` and upload them with the
   change.
4. **Run.** Run with `VELXIO_MATRIX_STRICT=1`, so any skip is a failure:
   `python -m pytest -rxXs test/backend/integration/test_esp32_component_matrix.py test/backend/integration/test_esp32c6_hw_loopback.py`.
   Then run the C3/C6 gate suites with `VELXIO_REQUIRE_C6=1`.
5. **Library bumps.** Bumping the pinned library is a one-line hash change.
   The strict expectations, including revision-gated C6 cells and the
   `pytest.fail` on an unexpected pass, report every cell that changed state.

The full matrix takes about 3 minutes on prebuilt images, and the C3/C6 gates
about 6 minutes.

## Worker-level unit tests for the C6 buses

`test/backend/unit/test_esp32c6_bus_events.py` drives the worker on the
board-buses rig, with libqemu replaced at the ctypes boundary. It feeds the
callbacks the way the C6 QEMU models will. These tests prove that once a model
exists, its events leave the worker in the same shape as on the classic
ESP32: `gpio_routing` with the classic id 71+n plus `ledc_duty`, I2C by
I2CEXT0_SDA 46, an SPI CS on FSPICS0 68 / FSPICS1-5 101-105 as `spi_event`
`{bus: 2}`, `ws2812_update` carrying the pad routed to RMT_SIG_OUT0 71+ch,
and `set_adc` reaching `set_apin(ch)`. The rig needs POSIX `pass_fds`, so it
runs on Linux or in the container.
