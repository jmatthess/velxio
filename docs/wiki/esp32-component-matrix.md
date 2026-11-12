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

The sketches use only the core API, and the DHT library that the backend
image installs. Third-party drivers such as Adafruit_SSD1306 or ESP32Servo are
not used: the matrix tests the emulator, not library availability.

## Support table (2026-11-12, libqemu-riscv32 6e37a973, libqemu-xtensa 138bc5a7)

| Row | esp32 | esp32-s3 | esp32-c3 | esp32-c6 |
|---|---|---|---|---|
| gpio_button | pass | pass | pass | pass |
| ledc_servo | pass | xfail (1) | xfail (2) | xfail: pending LEDC model (pass on parity build 7a2abc02) |
| i2c_ssd1306 | pass | pass | pass | xfail: pending I2C model (pass on 7a2abc02) |
| i2c_bmp280 | pass | pass | pass | xfail: pending I2C model (pass on 7a2abc02) |
| spi_ili9341 | pass | pass | xfail (3) | xfail: pending GPSPI2 model |
| rmt_ws2812 | pass | xfail (4) | xfail (5) | xfail: pending RMT model |
| adc_pot | pass | pass | pass | pass |
| dht22_line | pass | pass | pass | pass |

1. **S3 LEDC routing.** The worker sends `ledc_duty` with the exact duty on
   channel 0. However, it announces the pad as signal 73, the S3's
   `LEDC_LS_SIG_OUT0`, and the frontend mirror reads 73 as classic HS
   channel 2. The duty therefore lands on no pad. `ledc_route_signal` in
   `esp32_signals.py` applies the classic 71-86 window unchanged on the S3.
2. **C3 LEDC routing.** The worker sends `ledc_duty` with the exact duty, but
   the C3's LEDC outputs are signals 45-50, which fall outside the classic
   window. No `gpio_routing` is sent at all.
3. **C3 SPI.** In the C3 picsimlab machine, GP-SPI2 is an unimplemented
   device: there is no picsimlab_spi shim and the CS handler is commented out.
4. **S3 RMT.** The S3 machine has no RMT model.
5. **C3 RMT.** In the C3 picsimlab machine, RMT is an unimplemented device.

Rows 1 and 2 would be fixed by applying `LEDC_SIG_OUT_IDX_BY_CHIP` to the S3
and the C3, the way it is already applied to the C6. That change alters S3
and C3 behaviour, so it is left for a separate change. The C6's LEDC routing
already uses the C6 table: without an LEDC model, the C6 run already announces
`gpio_routing {gpio 21, signal 71}` for the servo pad.

## Expectations: xfail and skip

**C6 cells that wait for a QEMU model** (`pending_q2(key, label)` in the row's
`expect`) follow the library under test. The cell is expected to pass when
`libqemu-riscv32` exports `velxio_cap_c6_<key>` (`ledc`, `i2c`, `spi`, `rmt`),
and it is a strict xfail otherwise. The same file is therefore right on the
library in `/app/lib` and on a newer build that `VELXIO_LIBQEMU_RISCV32`
points at. For a build without the markers, `VELXIO_MATRIX_C6_HAS=ledc,i2c`
declares the set by hand. The parity build `7a2abc02` predates the markers,
and with `VELXIO_MATRIX_C6_HAS=ledc,i2c` it passes the C6 LEDC and both I2C
rows; its C3 column is unchanged.

- **`xfail(strict=True, reason=...)`** marks a cell the emulator genuinely does
  not support today. The reason must say what is missing, concretely enough
  that the reader knows what to build. Because the marker is **strict**, an
  unexpected pass *fails* the run (`XPASS(strict)`), and that failure is the
  signal to flip the cell. When a library starts carrying a model, delete the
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
| `VELXIO_LIBQEMU_XTENSA` / `VELXIO_LIBQEMU_RISCV32` | The library to test, with the chip ROM beside it. Default: `/app/lib`, then `backend/app/services`. Point `VELXIO_LIBQEMU_RISCV32` at a new C3/C6 build. |
| `VELXIO_ESP32_WORKER` | Worker script under test. Default: the repo's, then `/app/app/services`. |
| `VELXIO_MATRIX_STRICT` | `1`: every skip is a failure. |
| `VELXIO_MATRIX_C6_HAS` | Comma list (`ledc,i2c,spi,rmt`) overriding the `velxio_cap_c6_*` markers read from the C6 library. |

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
