# ESP32-C6 characterisation status

Validated on 13 November 2026 against the recorded three-run XIAO ESP32-C6
hardware logs in `../velxio-shared/hw-tests/characterise`. The emulator runs
the same firmware through `esp32_worker.py`, with GPIO nets 0–1, 2–21 and
16–17. A fresh UART capture on the connected XIAO C6 reproduced the recorded
bit widths in all three runs. Its original 4 MB flash was backed up, restored
after the probe, and verified by a matching full-flash MD5 checksum.

Current local library: `libqemu-riscv32.so`, SHA-256
`c070440ca3ee476b4e2adc04fcce287ce7a880d56564762bd872ee3d612868ca`,
capability revision 12, QEMU patches 0001–0040. The prebuilt and running
development container both use this binary. All six Rust SPI cases and
the C3/C6 compile-to-WebSocket smoke test passed on this build.
The installed binary also passed all ten I2C, SPI timing and GDMA
register integration checks in one run.
A fresh standalone image (`sha256:a7710cc9bdab7492751bafe13bcbfccb8bfd92cd249d50935cff473d6aa8f97c`)
packaged the same 0040 library and passed the expanded Rust smoke test.
Both native builds booted and reported LED GPIO transitions and both
button presses. The C6 download override produced a valid C6 image.
The clean source replay exposed duplicate 0039 hunks in the original
0040 patch file. The corrected 0040 applies after 0039 and reproduces
the tested DMA sources. The stock build from that replay produced
`860e917e3ca242f8b20861e26c58928011b67f5b014523bde337ac9420cb743e`
and also passed all ten integration checks.

The earlier revision 11 library has SHA-256
`39513ee34fe70f610364df750f1e49aca6640f85c64cff245492728b77aabefe`,
QEMU patches 0001–0039. When installed locally, this library passed
the FIFO and SPI timing checks, Rust I2C and the C3/C6 compile-to-WebSocket
smoke test.

The earlier revision 10 build has SHA-256
`81435b21fd84d29b18cfa2a26a952dff98be2ddf9b7adcee320bbf0445896756`,
QEMU patches 0001–0038. Rust I2C and the C3/C6 compile-to-WebSocket smoke
test passed using that build when installed locally.
A fresh standalone Docker image also packaged this exact checksum and
passed the compile-to-WebSocket smoke test for both chips.
On the earlier revision 9 build (`c546bb1a`), the standalone Docker
`qemu-provider` stage picked up this local library and both RISC-V ROMs.
The local Compose service was rebuilt for that revision, and all seven C6
Rust template runtime checks passed using the installed worker and library.
The running service also compiled the Rust starter through
`/api/compile/start` for XIAO C3, XIAO C6 and a C3 board with the C6 chip
override. All three responses marked the firmware as Rust. The merged
images contained the expected bootloader, partition table and application
headers, and the application chip IDs matched the requested targets.
The service accepted both native board images over its simulation WebSocket
with the compile response's `firmware_kind`. Each simulation streamed its
chip-specific Rust boot message and both LED states before being stopped.
The earlier revision 8 build (`2bfc1cea`) remains the reference for SPI
and the 27 boot, interrupt,
USB-serial and loopback gates were measured on this build; fresh RMT checks
found no new failures. UART was measured on revision 7,
`e07317dfee55f2c606aa7c7450a12dec314103440e9593172718055b10d0f860`.

The other peripheral measurements, including the completed PCNT rerun, use
`58c5d5729d1d4c66eee9ebbdf4d7a4b6e27bd144fa4581ea5249e21fd39650cb`,
capability revision 6, QEMU patches 0001–0033.
PCNT was not rerun a second time on revision 7; patch 0034 changes UART and
its machine wiring, not the PCNT model. Revision 6 alone does not identify
all fixes in its patch series; revision 7 identifies the UART follow-up.

## Local ESP32-C6 Rust plan

The goal is to develop ESP32-C6 Rust projects in VS Code using the local
Velxio Docker simulator. Public release work is outside this plan. The
irrigation project is a future use case.

1. **On resume, verify Rust ADC and servo PWM.** Use a small Cargo project
   in VS Code that reads a simulated battery voltage through ADC and
   commands a servo using LEDC. Export the project and run it in local
   Velxio. Verify that a normal reading produces the intended open pulse
   and that a low reading changes it to the closed pulse. Check the PWM
   output as well as the firmware log. If it fails, isolate the Rust driver
   or emulator behavior before expanding the test scope.
   The packaged AMD64 revision 16 emulator passed the focused integration
   test using esp-hal ADC1 and LEDC. At 1800 mV the firmware logged OPEN
   and drove 10% duty on GPIO21. At 350 mV it logged CLOSED and returned
   to 5% duty. The test observed the worker duty events. Browser servo
   movement for this probe is still to be checked.
2. **Keep simulation inside VS Code as a separate milestone.** The
   verified workflow uses VS Code for editing and export, with simulation
   in the browser. For an in-editor workflow, the acceptance check is to
   open a Cargo workspace, start the C6 simulation from VS Code, and see
   serial output and the servo command in the editor.
3. **Defer broader parity until hardware selection.** A known timing
   difference only becomes a priority if it affects a selected driver or
   prevents a meaningful control or safety test. Once the actuator and
   power system are selected, use the bench to check reliable valve closure
   at low battery, actuator startup current and brownouts, and battery
   runtime with the intended charging and duty cycle.

## Results and remaining work

Patch 0044 pauses C6 UART TX while its peripheral clock is gated.
All five focused UART cases passed on AMD64 and under ARM64 emulation,
including the active-frame clock-gating regression. All 25 UART
characterisation cases also passed against the recorded board captures
on each packaged library. The ARM64
revision 16 library SHA-256 is
`22dc1b32bf35a15b2ffe2dbdc3a7969c59439e5e882f04600a6e44cc46e4ceed`.
The standalone AMD64 image
`sha256:d4f501e37e1282e0c0d7e3c8f203cd16901661276239edaa7e0a3135f41ed8f0`
passed the combined Rust starter, C6 download override, SPI and I2C
suite with the packaged revision 16 library and C6 ROM verified by
checksum.

The packaged AMD64 library also passed all 18 strict Arduino fixture checks
for queued UART, I2C wire timing, SPI timing and SPI pad interrupts. The
development backend compiled the fixtures.

Against the saved board captures, the packaged AMD64 SPI and I2C timing
characterisation passed 73 cases with eight expected differences and no
unexpected failures.

The standalone ARM64 image
`sha256:31e0ad015f28632b338c0876b7e318424e4386c347e56f94d024b470a28439c5`
also passed the Rust starter checks for both chips, the C6 download override,
all six SPI cases and the C6 I2C case under Docker ARM64 emulation on AMD64.
The packaged revision 16 library and C6 ROM were verified by checksum.
The packaged ARM64 library also passed all 18 strict Arduino fixture
checks for the same UART, I2C and SPI coverage, using the development
backend to compile fixtures.
The SPI and I2C timing comparison against the saved board captures
also matched AMD64: 73 passed and eight expected differences.

Patch 0041 uses the measured fractional divider cycle placement for C6
UART TX pad edges. On the local AMD64 revision 13 build (RISC-V library
SHA-256 `4416f7a05b06d39de6e226851e81e088493c2e7ef5b7b4def2d0e3cb30efd5fe`),
all 25 UART characterisation checks and eight comparator unit tests
passed. The 921600-baud 8N1 and 8E1 waveform checks use the same tolerance
as before and are required to pass on revision 13. Frame completion and
inter-frame gap scheduling still use the previous timing model.
The ARM64 revision 13 library also passed all 33 checks under Docker
ARM64 emulation on AMD64. Its RISC-V library SHA-256 is
`b34f951ce3d0388d6f7ea0f7ad9623b16ac8af7ef88930d5915ac633a9768525`.

Patch 0042 adds the measured two-cycle delay between queued UART
frames. At 9600 baud, AMD64 and ARM64 match the board's stop-to-start
intervals of 8340 ticks in 8N1, 8344 in 8E1, and 16676 in 8N2.
The ARM64 revision 14
library also passed all 25 existing UART checks under Docker emulation
on AMD64. Its SHA-256 is
`6d35781569f93e22d904cce7dd538d40c1f20d68467b36af1f24bd8360e92010`.

Patch 0043 uses the fractional bit widths for TX_DONE with whole stop
bits. The completion probe and all three queued-frame cases passed
on AMD64 and under ARM64 emulation. The emulated ARM64 probe needed a
45-second host result window. Its guest timeout and timing assertions
are unchanged. The ARM64 revision 15 library SHA-256 is
`8ff3284c1c56829cec21643f92aae16d06a243a54cfa80e6c2c63861645ab23d`.
Both staged revision 15 libraries loaded in their matching standalone
containers and reported C3 interrupt and SPI capability 1 and C6
capability 15. The staged AMD64 library also passed all seven Rust SPI
and I2C probes and the Rust starter smoke through the standalone
compile and simulation APIs. Both starters booted, toggled the expected
GPIO, and responded to both button interrupts. The C6 download override
from a C3 board selection also passed. The staged ARM64 library passed
the same starter smoke and all seven Rust SPI and I2C probes under
Docker emulation on AMD64. The physical
board was absent from both the Windows
serial and USB JTAG device lists when the active clock-gating probe
was first scheduled. The probe ran successfully after the board was
moved to a working USB-C port.

A fresh standalone AMD64 image packaged the revision 15 library
with both QEMU and C6 ROM checksum enforcement enabled. The combined
starter, download override, SPI and I2C checks passed on image
`sha256:f01d10c44b954c5f4719ac80b13235083ea131229f1be98bae6f7bef37164393`.
That image also passed all 29 UART integration checks using its packaged
revision 15 library and the development server to compile test fixtures.
All 13 strict Arduino I2C wire, SPI timing and SPI pad integration cases
also passed on the packaged AMD64 revision 15 library.
The corresponding fresh ARM64 build also passed both checksum checks.
Reading the installed files from image
`sha256:6c5bcccd635653618a3d65c0386d5613d1d1540d3a7f10bacb6fb4cb70dfd15a`
confirmed the staged revision 15 library and C6 ROM. The new package
passed both Rust starter checks, the C6 download override and all
seven Rust SPI and I2C cases under Docker ARM64 emulation on AMD64.
It also passed all 29 UART integration checks against the packaged
revision 15 library, using the development server to compile fixtures.
All 13 strict Arduino I2C wire, SPI timing and SPI pad cases passed
under the same ARM64 emulation setup.

The patch 0040 AMD64 library passed all 13 strict Arduino integration
cases in the I2C wire, SPI timing and SPI pad suites. This covered FIFO
bursts, repeated starts, ACK/NACK, SPI clock-source switching and GDMA
FIFO counts, pad interrupts and held chip select. The SPI clock case
returned serial output from the I2C ACK fixture on an earlier run.
The SPI case passed in isolation and the full suite passed on the next
run. The source of the unexpected firmware is unverified.
The same compiler API correctly returned both fixture images in 12
alternating requests, with the expected serial marker present and the
other marker absent in each binary before simulation. A second run
submitted 24 distinct same-board sketches with four concurrent clients.
Every returned binary contained its request's unique marker.

Each row counts named hardware comparisons, covering all three recorded runs.
Every completed area reaches IDLE. Known differences remain explicit expected
failures; tolerances were not relaxed to clear them.
ADC, GPIO, RMT and PCNT were rerun after the worker settling fix. Other
revision-6 area results come from the initial validation before that fix.
UART's availability comparator now applies the documented +/-30 us tolerance
to FIFO-full=1 and compares persisted timeout settings separately; the
150–300 us limit still applies to a fresh default. Pulse-width tolerances
were not relaxed for the remaining 921600-baud differences.

| Area | Within comparison tolerances | Remaining work |
|---|---:|---|
| Timers | 27/28 | `delayMicroseconds(100)` returns about 0.2 µs early |
| RMT | 16/17 on 0040 | Carrier's first pulse is 87 ticks versus 83 in run 1, and runs 2 and 3 capture 12 symbols versus 11 on the board |
| SPI | 64/71 | Capture limits and IDF setup gap remain; fractional SCLK half periods and RMT edge timestamps are fixed |
| UART | 24/24 on 0041 | The 921600-baud pad waveform matches. Queued frame completion timing remains open. The historical intermittent first receive at 9600 baud did not occur in the revision 13 run. |
| I2C timing | 7/8 on 0040 | The 100 and 400 kHz captures match. The 1 MHz SCL high phase is 24 ticks in the emulator versus 47–48 on the board. Open-drain rise time and SCL feedback remain unmodelled |
| GPIO electrical | 13/13 | No observed differences in this set |
| ADC | 21/23 | Measured pull-down/floating noise distribution; the emulator returns ideal zero |
| Miscellaneous | 9/9 | No observed differences in this set |
| MCPWM | 1/10 | Peripheral model missing |
| TWAI | 1/10 | Peripheral model missing; driver installation fails |
| I2S | 0/7 | Peripheral model missing; reads time out |
| PCNT | 18/18 | Full three-run sequence reaches IDLE in 990.9 s, including event/overflow/underflow rows after the event-latch fix |

## Fixes confirmed

- RMT completes all three runs without the run-2 panic. Pattern capture and
  full WS2812 output now match the board.
- I2C general-call NACK and the following `requestFrom` now match.
- ADC attenuation, calibration, conversion timing and PWM sampling match.
- PCNT's complete comparison set passes on the 0033 build, including the
  event-latch follow-up. The full check took 990.9 seconds.
- QEMU patch 0034 drives watched UART TX edges through the GPIO matrix and
  internal nets, restoring idle after the host direction callback. RMT now
  captures complete frames at 9600, 115200 and 2M baud. At 921600 baud the
  fractional divider distributes 86/88-tick pulses in a different order
  from the board; both precise comparisons remain expected failures.
- C6 CONF1 FIFO thresholds now reset to 96, as on hardware. A 130-byte write
  returns at about 2.7 ms instead of 11 ms; all availability comparisons pass.
- The worker now settles an undriven net when a pull changes or an output is
  released. Previously ADC reads retained the preceding pull-up's 3296 mV
  because settling waited for a GPIO_IN read. The same firmware now reads
  0 mV for pull-down and floating cases. Dedicated integration checks reject
  a stale high level even while the separate noise comparisons remain xfailed.

The new library passed 27 C6 boot, interrupt, USB-serial and loopback gates.
Ten fresh emulator boots of the 9600-baud receive probe passed, three transfers
per boot. The historical intermittent flag remains because those successful
boots alone do not prove the original intermittent failure is eliminated.
The related net/pad/report/comparator unit suites pass all 108 tests,
including the new I2C and SPI comparison guards.

## Current work in progress

At 1 MHz the board's SCL low time overlaps the emulator's 56 capture
ticks. The high phase alone grows from 24 to 47–48 ticks, an extra
288–300 ns at the 80 MHz capture clock. The wire sequencer currently
subtracts the configured filter delay from the combined high and
wait-high periods and adds it to the low phase. It never observes the
routed SCL input before ending the high phase. The existing capture
shows where that fixed-duration model diverges. It does not isolate
pad rise time from the controller's wait-high behavior. A controlled
comparison can keep the wiring fixed and sweep the internal pull-up
setting and the wait-high register independently, with SDA released
and the same address and receiver settings.

A RAM-only JTAG probe held the programmed high period at 12 cycles
and swept wait-high through 4, 8 and 12 cycles. It captured 17
GPIO21 edges per case, giving eight high and eight low intervals.
Removing the GPIO21 pull-up while retaining the GPIO2 pull-up raised
the average low duration from roughly 108–114 to 143–144 CPU cycles.
High duration stayed roughly 91–103 cycles across both pull-up
settings and showed no consistent dependence on wait-high in this
sweep. These results characterize the probe configuration and do
not account for the original high-phase discrepancy. The raw capture
and source are saved as `scl-wait-high-ram.log` and
`scl-wait-high-ram.c` in the shared I2C timing directory.

The Arduino driver selects a glitch filter threshold of 7. With the
RAM probe's pull-ups fixed and wait-high at 8, sweeping filter requests
0, 1, 3, 5, 7 and 9 produced mean high intervals of approximately
61, 61, 78–84, 84, 90 and 96 CPU cycles across two captures. Each row
captured 17 edges. The hardware high interval grew with filtering in
this setup, while the existing model subtracts filter cycles from the
high phase. The probe has not established a timing formula that also
preserves the matching 100 and 400 kHz captures. Source and raw output
are in `scl-filter-ram.c` and `scl-filter-ram.log`.

The same probe swept those six filter settings at 100 and 400 kHz,
using the ESP-IDF timing calculation at each rate. All 12 cases
captured 17 edges. Mean high intervals stayed within 762.5–768 CPU
cycles at 100 kHz and 156–156.5 cycles at 400 kHz, with no monotonic
increase. The low-rate sweep used the same two enabled pull-ups as the
1 MHz filter sweep. This argues against applying the measured 1 MHz
filter effect uniformly across speeds. Raw samples and source are in
`scl-filter-low-ram.log` and `scl-filter-low-ram.c`.

A Wire firmware readback on installed 0040 reported low/high register
pairs `0xc7/0xc466`, `0x31/0x2e1b` and `0x13/0x100c` at 100, 400
and 1000 kHz. All three used filter register `0x377` and PCR clock
`0x400000`. The high/wait-high words agree with the RAM sweeps at all
three frequencies. The emulator readback used successful OLED writes,
whereas the hardware sweeps sent one address byte with SDA released.
This verifies the programmed timing inputs in the emulator and rules
out different high/wait-high words between those two probes. The
original hardware Wire capture did not log its register values.

A RAM-only follow-up kept the 1 MHz timing, filter and pull-ups fixed
and compared three address-only commands with three commands containing
the same address and a queued data byte. The address was NACKed in all
six cases. Each row captured 17 SCL edges. Mean high intervals ranged
from 87.5 to 104 CPU cycles for address-only and 71 to 93 cycles with
the extra byte queued. The ranges overlap, so this capture does not
establish a repeatable timing change from the queued byte. The shared
`scl-write-length-ram.c` and matching log preserve the results.

A crossed sweep at 1 MHz used wait-high settings 4, 8 and 12, each
with filter requests 0, 3, 7 and 9. The mean high interval was 60 CPU
cycles with the filter disabled at all three wait-high settings. At
filter 9 it was 98.5, 104.5 and 98.5 cycles respectively. Thus the
filter effect reproduced across all three settings. The data do not
show a monotonic wait-high effect over this range. All cases captured
17 edges. The shared `scl-filter-wait-ram.c` and matching log record
the register values and durations.

Evaluating the current sequencer formula against those 12 register
combinations gives the following mean high intervals in 40 MHz source
cycles (board / model). The board conversion uses eight measured high
intervals per case and a 160 MHz CPU counter.

| Wait-high cycles | Filter off | Filter 3 | Filter 7 | Filter 9 |
|---:|---:|---:|---:|---:|
| 4 | 15.00 / 16 | 19.12 / 12 | 21.88 / 8 | 24.62 / 6 |
| 8 | 15.00 / 20 | 17.75 / 16 | 21.88 / 12 | 26.12 / 10 |
| 12 | 15.00 / 24 | 20.62 / 20 | 20.50 / 16 | 24.62 / 14 |

Adding a fixed 1 MHz delay would leave the model's opposite slopes
intact. A timing change needs to explain both the flat wait-high response
with filtering disabled and the positive filter response in this sweep.

With wait-high fixed at 8, a RAM-only sweep varied the programmed
high period. All 12 cases captured 17 edges. Mean observed high times
in 40 MHz source cycles were:

| Programmed high cycles | Filter off | Filter 3 | Filter 7 | Filter 9 |
|---:|---:|---:|---:|---:|
| 12 | 15.00 | 17.75 | 21.88 | 26.00 |
| 24 | 27.38 | 31.50 | 34.25 | 37.12 |
| 36 | 39.75 | 42.62 | 45.25 | 49.38 |

The unfiltered high interval increases nearly one-for-one with the
programmed high period in this setup. The filter adds roughly 6–7
source cycles at threshold 7 across the three settings. This separates
the programmed high period from wait-high in the measured range. A
replacement timing model still needs to explain the different filter
response in the 100 and 400 kHz captures. Source and samples are in
`scl-high-period-ram.c` and `scl-high-period-ram.log`.

At the 400 kHz low-period setting, with wait-high fixed at 23,
the measured high phase was about 27, 39 and 51 cycles for programmed
high periods of 15, 27 and 39. The filter had little effect at
programmed high periods 27 and 39. A separate sweep held the high
period at 27 and found that increasing wait-high from 23 to 40
increased observed high time from 40.6 to 57 cycles, with either
filter setting. At lower wait settings some intervals varied more.
This shows that the flat wait-high response seen at 1 MHz does not
generalise. The RAM probe sources and capture logs use the prefixes
`scl-high-period-400k-ram` and `scl-wait-400k-ram`.

With high period 12 and wait-high 8 fixed, the RAM probe varied
the low period from 20 to 35 to 50 cycles. Filter setting 9 still
increased the measured high interval relative to filter off at all
three low settings (by about 10.4, 3.0 and 8.9 source cycles).
Thus a 400 kHz-style low period alone does not remove the filter
effect when the high and wait-high periods retain their 1 MHz values.
All 12 cases captured 17 edges. Source and measurements are in
`scl-low-period-ram.c` and `scl-low-period-ram.log`.

A wider sweep held the programmed low period at 50 cycles and the high
period at 12. With wait-high 0, 4, 8 and 12, the measured high interval
was 15–18 source cycles without filtering and 22.5–24.1 with filter 7.
At wait-high 23 the means were 25.6 and 27.1 cycles. At wait-high 40
both were 51 cycles. This shows a transition from a filter-sensitive
high interval at low wait-high settings to a wait-high-sensitive
interval at larger settings in the same configuration. All 12 rows
captured 17 edges. Source and raw results use `scl-wait-wide-ram`.

An exploratory high-phase formula, `HIGH + max(3 + filter_threshold,
WAIT_HIGH - 11)`, approximates the two regimes. Across 72 rows from
six saved RAM sweeps its mean absolute error was about 1.45 source
cycles, compared with 6.96 for the installed formula. Here a disabled
filter contributes zero to the threshold term. The constants were
chosen from the existing measurements. This is a fit to the captures,
and a worst-case error of 10 cycles remains on the wide wait-high
sweep. For the original Wire settings at 100, 400 and 1000 kHz it
predicts 189, 39 and 22 source cycles, compared with board means near
192, 42 and 24. The improvement supports testing a model with competing
timing limits, but does not establish the underlying hardware rule.

On 24 saved rows excluded from the fit, the new formula reduced mean
absolute error from 7.28 to 2.03 source cycles in the low-period sweep,
from 12.31 to 2.31 in the pull-up sweep and from 10.56 to 2.02 in the
write-length sweep. An isolated emulator build (`b1d68f1a`) raised the
1 MHz high phase from 24 to 44 capture ticks (board 47–48).
It regressed the 400 kHz waveform to 78 ticks (board 83–84) and added
about 14 capture ticks to the filter-disabled fractional-clock probe.
That run had 13 passes, two failures and one expected failure.
Keep the fitted formula out of the numbered series.

Before revision 9 was installed locally, the separate I2C draft was
rebased after SPI patch 0035 and assigned capability revision 9. Its
candidate SHA-256 is
`d076176022a42cf794a679f4250169931ca0778bd2ace7308c51a7e081951c8b`.
The draft is saved in
`../velxio-shared/qemu-patches-next/0036-esp32c6-i2c-wire-sequencer.WIP.patch`;
it was initially tested separately from the local prebuilt. Reverse-apply checking passes.
The rebased candidate passes the C3/C6 Arduino I2C burst probes and the SPI
clock regression; the Rust I2C probe still fails at the ACK-status check.
The I2C characterisation gate requires revision 9 to avoid mistaking the
stable SPI build for the I2C prototype.

- The candidate sequences START, data, ACK and STOP in virtual time. SCL at
  100/400 kHz matches the captures; scans take 140 us/address versus the
  board's 139.5. All three captured frequencies are now checked, exposing the
  remaining 1 MHz rise-time difference that the old comparator ignored.
- Arduino probes pass on C3 and C6 for a 96-byte OLED write, register
  write/read-back, a 64-byte read compared with smaller reads, repeated starts
  and an absent-device NACK. Existing OLED/BMP280 matrix cases also pass.
- A real esp-hal probe found that reading back the write-only FSM-reset
  strobe reset the peripheral between FIFO chunks. Clearing the strobe fixes
  that defect. The probe still fails with `AcknowledgeCheckFailed(Data)`
  because `SR.RESP_REC` is unmodelled and its documented polarity conflicts
  with the driver's check. Measure the real bit before choosing semantics.
- The physical measurement probe uses the existing GPIO0–1 and GPIO2–21
  jumpers as an open-drain ACK responder, with no rewiring. COM5 stopped
  accepting connections before the probe could be flashed. The original
  firmware remains installed (full-flash MD5 was verified immediately
  beforehand); USB reconnection has been requested.

The I2C wire sequencer is now available as
`docs/qemu-patches/0037-esp32c6-i2c-wire-sequencer.patch` on top of 0036.
The rebuilt RISC-V library (`c546bb1a`) passed 14 I2C wire and board-comparison
checks, with the 1 MHz timing case still an expected failure. The experimental
ACK polarity remains in the separate patch described below.
Replaying all 37 numbered patches on the original archive reproduced the
tested source diff exactly. On `c546bb1a`, all six C3/C6 Rust SPI cases
and 127 backend, worker-net and bus-event unit checks passed.

### Shared C3/C6 SPI / GDMA and combined builds

The combined SPI/GDMA and I2C candidate is saved as
`../velxio-shared/qemu-patches-next/combined-spi-gdma-i2c-0f8e6faf.WIP.patch`.
Library SHA-256 is
`0f8e6faf9d06ae17f700bd014b31de0d847ed5c18e685ba568ac3da2c4a1f3ab`.
The combined firmware run passes 14 checks, covering SPI pads and held chip
selects on both chips, Arduino I2C bursts, and the C6 I2C timing comparisons.
The 1 MHz I2C timing difference remains an expected failure. An extended
Arduino C6 probe passed at 1 MHz for an absent-device NACK, a 96-byte OLED
write, and a 64-byte repeated-start read. The Rust I2C probe on this same
build still reports `AcknowledgeCheckFailed(Data)` on the 100 kHz OLED write.
The COM5 USB reset and board-info handshake failed again.

An isolated ACK-polarity experiment on top of `89b8a426` latches bit 0 of
`SR` high when a slave acknowledges an address or write byte, and low
on NACK. This is the polarity esp-hal 1.2.2 expects on transaction complete.
The ESP-IDF C6 register header describes the opposite polarity. With this
change, the real Rust probe passed at 100 and 400 kHz, including the
absent-device error, 96-byte OLED write and 64-byte repeated-start read.
The six Arduino I2C wire checks also passed on the same build.
The Rust probe now checks that a missing device after a successful write
returns an acknowledgement error and that the next transfer succeeds on
the same controller. This passed at both speeds on `95e16e2e`. The same
probe on `89b8a426` fails at the first OLED write, before the missing-device
transaction, confirming that the original failure does not require a prior NACK.
On the same `95e16e2e` binary, the combined Rust regression run passed
all 11 checks: SPI across all three DMA channels on each chip, C6 I2C,
the C3 and C6 seed builds, the C6 download image built from a C3 board
selection, and standalone C3 ELF conversion. The frontend seed also
matched the backend template.
The C6 Rust template emulation suite passed all seven checks on the same
binary, covering boot output, LED timing, the button interrupt, interrupt
storm detection and reset-loop detection.
The experiment is saved separately as
`../velxio-shared/qemu-patches-next/combined-spi-gdma-i2c-ack-95e16e2e.WIP.patch`
pending the board register capture. The read-only COM5 probe opened the
port but failed to complete the bootloader handshake.
Windows also exposes the board's built-in USB JTAG interface through WinUSB.
Espressif OpenOCD `v0.12.0-esp32-20251215` connected with
`board/esp32c6-builtin.cfg`, identified the C6 TAP and reported the target
running. This check used `init; targets; shutdown` without halting the
target or writing flash. JTAG is available for a separate register probe.
The first RAM-only ACK probe reached its completion marker and returned
the I2C status, raw interrupts and command words over JTAG. It counted
zero SCL pulses, so the capture establishes neither an ACK nor its polarity.
The probe source and raw capture are in the shared `i2c_timing` directory
as `resp-rec-ram.c` and `resp-rec-ram.log`. OpenOCD reset the target back
to its normal boot path and reported it running. No flash was written.
The next RAM probe tested the GPIO path before selecting the I2C matrix
functions. Raw `GPIO_IN` stayed identical across release, GPIO2 pull-low,
GPIO1 pull-low and final release, even with software output-enable
selection. In the final run it read `0x77dfa368` for all four samples.
The standalone GPIO drive/read test must succeed before the probe's
I2C status words can be interpreted as a polarity measurement.
An additional run explicitly disabled per-pad hold, released global
HP pad hold and enabled the GPIO clock. The four GPIO samples were
`77dfa368, 77dfa368, 77df9368, 77dfa368`. GPIO12 and GPIO13 changed
in the third sample. The expected GPIO0/1 SDA and GPIO2/21 SCL bits
still showed no transitions, and the I2C clock count remained zero.
The RAM-only internal-matrix test selected constant high for SCL feedback
and alternated constant low and high for SDA with arbitration disabled.
All eight cases started but none raised transfer complete or NACK, and
neither WRITE nor STOP reported completion. Constant feedback therefore
did not produce a valid transaction in this setup. The shared
`resp-rec-matrix-ram.c` and `resp-rec-matrix-ram.log` preserve the
experiment. The target resumed its normal boot path after the test.
With a 5 ms delay before sampling, SDA input selector readback alternated
between `0xbc` (constant low) and `0xb8` (constant high). Every case still
read raw interrupt status `0x202` (transfer start and TX FIFO watermark),
with no completion or NACK. The readback confirms that the route was
programmed and rules out the original short poll as the sole cause.
The shared `resp-rec-matrix-delay-ram.c` and matching log record this run.
Running the same GPIO probe through the ESP-IDF RAM application's startup
entry point with an explicit stack and a one-second observation window
produced valid transfers in two captures. An address-only ACK
(9 clocks, SDA low on the ninth, transaction complete) and an address
plus data ACK (18 clocks, both ninth bits low, transaction complete)
both read `SR=0x6600c001`. Address and data NACK cases raised the raw NACK
interrupt and read `SR=0x3600c010`. Some later cases had missing or partial
clocks and are excluded from this conclusion. This confirms bit 0 high
on completed ACK writes and low on the observed NACKs, matching esp-hal.
The shared `resp-rec-idf-start-ram.c` and matching log record the probe.
Patch 0038 latches the received response at the ninth write clock and
exports C6 capability revision 10. The rebuilt library (`81435b21`)
passed the esp-hal I2C test and all six Arduino I2C wire checks.
A direct register regression also passed on the installed 0038 library.
It checks that a successful address write sets `SR.RESP_REC`, a subsequent
missing-device NACK clears it, and a successful address-plus-data write
sets it again. The guest reads the raw status before driver cleanup.
With the capability gate bypassed for a baseline run, the same firmware
reported `RESP_REC=0` on both successful writes with patch 0037.
All 38 numbered patches also applied to a fresh copy of the original source.
The stock build script produced a new RISC-V library with SHA-256
`0bbb886bce02069db8c31054109bada53f0a49fc6a0ef1cf850b8250f9f0cd7c`.
That clean build passed all eight Rust and Arduino I2C integration checks.

For a clean rebuild of the combined experiment, apply only the numbered
patches through 0035 to
`qemu-source-83a944ce` using the procedure in [BUILD-QEMU.md](BUILD-QEMU.md),
then apply the experimental patch with the same dry run and apply steps.
The replay produced the same source diff as the saved patch. The stock
`build_libqemu-esp32.sh` built both libraries in WSL Ubuntu 22.04. The clean
RISC-V library had SHA-256
`f6231ef8a5beb3859c7e66668881cc09c3efbe886ceb3cd0adb89aedbcea6bf5`
and passed the Rust I2C probe and all six Arduino I2C checks.

Candidate `9bda743a` sequences repeated START by releasing SDA while SCL
is low, waiting out the low phase, and raising SCL before the START setup
delay. This avoids the false STOP that the previous SCL-first release could
produce after an ACK. The existing combined checks passed again (14 passes,
one expected failure). The direct repeated-START test monitors the SDA and
SCL jumper inputs during a BMP280 register read. The old build reports
START–STOP–START–STOP. The corrected build reports START–START–STOP and
returns the expected chip ID. The source snapshot is
`../velxio-shared/qemu-patches-next/combined-spi-gdma-i2c-9bda743a.WIP.patch`.
The edge test covers both an empty probe and a one-byte write to the absent
address `0x3C`. Each produces one START and one STOP. The empty probe returns
Wire code 2, consistent with the recorded address scan. The one-byte write
returns code 4, matching the recorded board sketch's `Wire.write(0x00)` at
100 kHz, 400 kHz and 1 MHz in all three runs. The edge test exercises those
return codes at 10 kHz so the GPIO interrupt handler can observe each edge.

Candidate `89b8a426` schedules I2C phases in source-clock cycles and carries
fractional nanoseconds between phase deadlines. This avoids truncating the
period of each cycle when the selected clock does not divide 1 GHz evenly.
The combined I2C suite passed 13 tests with the existing 1 MHz waveform
expected failure. A separate firmware regression selects the modeled
17.5 MHz RC_FAST clock and captures nine 400-cycle high phases over the SCL
jumper. The previous build averages 1824 RMT ticks per phase and fails. The
corrected build is within one tick of the expected 1828.57-tick average.
All six I2C wire tests pass. The source snapshot is
`../velxio-shared/qemu-patches-next/combined-spi-gdma-i2c-89b8a426.WIP.patch`.
The same candidate passed all six Rust SPI chip/channel cases. On both chips
the first byte read back as `0xFF` with MISO disconnected and `0x96` with the
MOSI-to-MISO jumper, followed by the existing FIFO and DMA transfer checks.
Fresh GPIO electrical and RMT comparisons on `89b8a426` passed 30 checks
with one expected failure for carrier startup. The recorded board starts
with an 83-tick high pulse in run 1 and an 87-tick pulse in runs 2 and 3.
Reporting every mismatched occurrence revealed a second difference in the
same test. Runs 2 and 3 capture 23 durations in the emulator and 21 on the
board. The cause of the run-dependent capture length is unverified.
The installed 0040 library reproduced these three mismatches, with
17 RMT checks passing and one expected failure. The emulator schedules
carrier transitions from the symbol start using the programmed high
and low intervals, while the board reports 86–87 high ticks and
176–177 low ticks after the first pulse. The recurring one-tick
variation is consistent with sampling at 10 MHz. That quantisation
alone does not explain the shorter first pulse or the missing cycle.
An isolated RMT RX experiment (`822872a5`) converted each edge timestamp
to a receiver tick before subtracting successive timestamps. It produced
the board's alternating 86/87 high and 176/177 low widths, with a
different phase. The first pulse still measured 87 ticks and capture
lengths still differed. The candidate passed 17 RMT checks, retained
one expected carrier failure and passed both SPI timing/DMA checks.
The installed IDF uses an 80 MHz source and programs 694 high and
1411 low source cycles for this carrier. Testing all eight source-cycle
phases against the 10 MHz receiver reproduced every recorded duration
in runs 2 and 3 at phase 7. In run 1 no phase reproduced the whole
sequence, but phase 2 reproduced all 22 durations after the first high.
The 300 µs mark spans 11 full periods plus 845 source cycles. The
comparison isolates the remaining discrepancy to the start and number
of captured pulses, while the steady-state widths fit the programmed
divider and receiver sampling.
The UART suite on `89b8a426` passed 23 checks including IDLE. The two
921600-baud waveform cases remained expected failures across all three
occurrences. The historical first 9600-baud receive case passed this run.
The ADC and timer suites on the same build passed 52 checks with three
expected failures. The two ADC noise cases still read zero on released nets.
All three occurrences of `delayMicroseconds(100)` fall below 100 µs in the
cycle-counter measurement, with minima of 99.819, 99.812 and 99.781 µs.
The timer-only rerun on the same build passed 28 checks with one expected
failure and measured minima of 99.737, 99.812 and 99.819 µs.
The installed Arduino implementation sets its deadline by adding the requested
delay to an integer-microsecond `esp_timer_get_time()` sample. The initial
sample can land late within a microsecond, so reaching that deadline can take
up to almost 1 µs less than the requested interval before polling and function
overhead. Both the board and emulator measure approximately 160 MHz against
the timer over 100 ms and 1 s busy loops. The short-delay result is consistent
with timestamp quantisation and differences in polling overhead. The board
still meets the cycle-counter minimum in all three captures, so the
characterisation retains that minimum and tracks the emulator discrepancy.

At 921600 baud with a 40 MHz UART source, the installed ESP-IDF divider
formula gives `floor(40,000,000 × 16 / 921,600) = 694`, or 43 + 6/16
source cycles per bit. The recorded `0x55` 8N1 widths are
`43,43,44,43,44,43,44,43,43` source cycles. Testing all 16 initial phases
with that divider gives no match. A simple accumulator with fraction 7/16
and phase zero reproduces those nine widths, but the capture alone does not
establish the programmed divider or the hardware's distribution rule.
Reading back CLKDIV and the PCR clock configuration on the board would
distinguish a configuration difference from a divider-model difference.
The shared UART characterisation directory contains `clock-readback.ino`
and its compiled `clock-readback-c6.bin`. On the combined emulator candidate
it produced 24 register readbacks and reached IDLE. All six 921600-baud
readbacks were `CLKDIV=0x0060002B` and `SCLK=0x00700000`, confirming
43 + 6/16 at 40 MHz on this build. COM5 still failed the bootloader handshake
when preparing the corresponding board run.

The three captured 8N1 frames agree at each tested baud. An exhaustive
phase sweep of a 40 MHz accumulator using the truncated IDF divider
matched the 2 Mbaud frame. Even the closest phases differed in six of
nine widths at 9600, one at 115200, and two at 921600. A change to the
921600 phase alone would therefore leave discrepancies in the other
fractional captures. Actual clock and divider readbacks from the board
are still needed to test the accumulator assumption. The COM5 USB-reset
probe again failed to connect, while OpenOCD identified the C6 over USB
JTAG without writing flash.

A follow-up JTAG register check programmed the installed ESP-IDF
divider values into UART1 with the CPU halted, strobed REG_UPDATE,
and read back the following values. It restored the saved UART and
PCR settings and resumed the CPU without writing flash.

| Baud | CLKDIV_SYNC | UART1_SCLK_CONF | REG_UPDATE |
|---|---|---|---|
| 9600 | `0x00500823` | `0x00701000` | `0` |
| 115200 | `0x0030015b` | `0x00700000` | `0` |
| 921600 | `0x0060002b` | `0x00700000` | `0` |
| 2000000 | `0x00000014` | `0x00700000` | `0` |

The 9600-baud case uses an XTAL prescaler of 2 to fit the 12-bit UART
integer divider. Accounting for that prescaler in the phase sweep
reduces the closest 9600-baud result from six mismatched widths to one.
The original board loopback log also reports the Arduino
`baudRate()` result in every run. The installed ESP-IDF getter computes
`(source_hz << 4) / (uart_divider_code * prescaler)` with integer
division. Assuming the 40 MHz XTAL source, the logged readbacks of
115211, 922190 and 2000000 uniquely imply effective divider codes of
5555, 694 and 320 respectively. In particular, code 695 produces
920863 baud even though it reproduces the nine 921600-baud pulse widths
in the simple accumulator. This makes 695 a poor candidate for the
emulator divider. The 9600 readback is consistent with multiple codes.
The loopback log and pad capture use separate UART initialisations.
A direct JTAG probe then configured UART1 and RMT RX using the existing
GPIO2 to GPIO21 jumper. It sent one `0x55` frame in 8N1, read the UART
registers and nine completed pulse widths for each baud, then reset the
board to its installed firmware. No flash write was needed.

| Baud | CLKDIV_SYNC | UART1_SCLK_CONF | RMT widths in 12.5 ns ticks |
|---|---|---|---|
| 9600 | `0x00500823` | `0x00701000` | 8332, 8332, 8336, 8332, 8332, 8332, 8336, 8332, 8336 |
| 115200 | `0x0030015b` | `0x00700000` | 694, 694, 694, 694, 696, 694, 694, 694, 696 |
| 921600 | `0x0060002b` | `0x00700000` | 86, 86, 88, 86, 88, 86, 88, 86, 86 |
| 2000000 | `0x00000014` | `0x00700000` | 40, 40, 40, 40, 40, 40, 40, 40, 40 |

All four sequences reproduce the Arduino capture. At 921600 the
hardware produces the observed sequence with divider code 694, ruling
out the need for a different register value to explain that waveform.
Sweeping the UART1 fraction from 0 through 15 at integer divider 43
showed that the extra cycles occupy disjoint bit positions. Numbering
the start bit as position 0, fraction bit 3 extends positions 1, 3, 5,
and 7. Fraction bit 2 extends positions 2 and 6, bit 1 extends position
4, and bit 0 extends position 8. Selecting the positions independently
from the four programmed fraction bits fits all 144 measured widths.
Selected settings at integer divider 44 produced the same placement.
The RMT receiver assigns odd-divider edges a one-tick sampling offset,
so at divider 43 the baseline widths alternate 87 and 85 ticks, while
at divider 44 all baseline widths are 88 ticks. Extra UART cycles add
two capture ticks in both cases.

The isolated-frame sweep measured the start and eight data bits.
A follow-up queued four `0x55` bytes through the UART1 FIFO at integer
divider 2083 and XTAL prescaler 2. This made the stop interval visible
between the final data or parity edge and the next start edge. For
fraction 5 the first two complete 8N1 frames repeat the same nine-width
prefix, and the inter-frame high pulse measures 8340 RMT ticks. The
first complete 8E1 frame measures 16668 ticks for the merged last
data bit and parity low pulse, then 8344 ticks high before the next
start. The 8N2 inter-frame high pulse measures 16676 ticks in the
first three complete frames. These intervals are specific to the
queued transfer. Some captures contain a gap or terminate before all
four frames, so use the contiguous prefixes for modelling.

A second JTAG sweep queued two bytes at each of the 16 fractions in
8N1, 8E1 and 8N2. At the 20 MHz divided XTAL clock, the merged final
data and parity pulse in 8E1 shows that fraction bit 3 extends parity
at position 9. Across contiguous captures, the extra cycle in the
first 8N1 stop bit follows fraction bit 3, the 8E1 stop bit follows
fraction bit 2, and the two 8N2 stop bits together follow their sum.
The measured low start pulse of the second byte always has the base
width. The inter-frame high pulse contains a fixed two divided-clock
cycles beyond the programmed stop widths in these captures.

The measured equations match 9 contiguous 8N1, 14 contiguous 8E1,
and 15 contiguous 8N2 captures. The other ten rows had a longer gap or
a missing stop sample. Raw words are in the shared UART characterisation
directory as `jtag-stop-fraction-sweep.log`. Whether the two extra
cycles also appear at isolated TX completion remains open.

A RAM-only JTAG probe subsequently measured the CPU cycle count from
an isolated UART1 FIFO write to the raw TX_DONE flag. At XTAL prescalers
32 and 64, integer dividers 128 and 192, and fractions 0, 5, 10 and 15,
four samples per setting gave the same pattern. Each additional 64 in
the integer divider added exactly ten bit periods. Fractions 5, 10 and
15 added 3, 6 and 9 prescaled cycles respectively, consistent with the
measured placement across all ten bit positions of 8N1. After removing
those ten programmed bit widths, the fastest samples left 376 CPU
cycles at prescaler 32 and 760 at prescaler 64. The residual increased
by 384 CPU cycles as the prescaler doubled, consistent with three
prescaled cycles in the FIFO-write-to-TX_DONE measurement. The probe
timed from the FIFO write, so it cannot separate launch latency from
latency after the stop bit. It reset the board to its installed firmware
without writing flash.

A follow-up timed the falling start edge at the existing GPIO21 loopback
before polling TX_DONE. With divider 128 + 5/16 in 8N1 and prescalers
16, 32, 64 and 128, all 32 measured start-to-done intervals were within
26 CPU cycles of the 1283 prescaled cycles predicted by the ten bit widths.
The smallest prescaled clock period was 64 CPU cycles. The measured
FIFO-write-to-start intervals ranged from 215–255 CPU cycles at prescaler
16 to 1495 cycles at prescaler 128. The delay therefore occurs at launch
within the resolution of GPIO polling. The launch measurements alone
do not establish a fixed launch delay or its alignment to the UART clock.
A phase sweep of 64 isolated writes per setting then varied the delay
before the FIFO write. At prescaler 64 the write-to-start latency ranged
from 574 to 854 CPU cycles, with the observed start timestamps modulo
the 256-cycle UART period fitting in a 36-cycle window. At prescaler
128 the latency ranged from 1094 to 1614 CPU cycles and the start
timestamps modulo the 512-cycle period again fit in a 36-cycle window.
The write phases occupied 38 and 53 distinct positions respectively.
Start-to-TX_DONE remained within 24 CPU cycles of the frame width.
These observations support a clock-aligned launch. The phase origin
after a clock change and the exact FIFO-write threshold for choosing
the launch edge remain open. Raw samples are in
`jtag-launch-phase-sweep.log` in the shared UART characterisation directory.

Fitting the 128 samples to a clock-edge launch with a shared CPU-cycle
offset gave a useful estimate. Starting with two prescaled periods plus
60 CPU cycles, then rounding up to the measured clock phase for each
prescaler, gave mean absolute errors of 9.8 and 10.6 CPU cycles. The
largest errors were 28 and 20 cycles respectively. A fit with just two
prescaled periods gave mean errors of 60.7 and 54.4 cycles. The 60-cycle
offset is measured across the CPU's FIFO write and GPIO polling path,
so it cannot be assigned directly to the UART model. A clock-change
probe is still needed to anchor the emulator's phase.

A RAM-only clock-gate probe alternated a clock disable/re-enable with a
control write that left the clock running, at prescalers 64 and 128.
After subtracting the CPU timestamp of the enable write, the start
edges covered 228 of 256 and 460 of 512 CPU cycles modulo the UART
period. By comparison, consecutive start edges with the gate left
enabled differed from a whole number of periods within circular
windows of 72 and 60 CPU cycles. This rules out using the clock-enable
write as a fixed phase origin for this setup. Start-to-TX_DONE still
matched the fractional frame length within 20 CPU cycles. Raw samples
are in `jtag-launch-clock-gate.log` in the shared UART characterisation
directory. The UART launch scheduler still needs a phase model.

A follow-up recorded CPU timestamps immediately before both clock-gate
writes. For each gated pair, subtracting the disabled interval from the
start-to-start interval reduced the phase spread from 224 to 64 CPU
cycles at prescaler 64 and from 452 to 64 at prescaler 128. The ungated
control pairs covered 68 and 60 cycles. This supports a divider that
pauses while gated and resumes its prior phase. The offsets of the MMIO
writes and GPIO polling limit the measurement's precision. Raw samples
are in `jtag-launch-clock-pause.log` in the shared UART characterisation
directory.

After USB connectivity was restored, the RAM-only active-frame probe
alternated four ungated controls and four gated transmissions at each
of two UART clock prescalers. The gated intervals lasted 1737–12124
CPU cycles. After subtracting each gated interval, all 16 measured
start-to-TX_DONE intervals were within 22 CPU cycles of the expected
1283 prescaled clock periods. This confirms that gating the UART clock
pauses a transmission already in progress. The raw capture is in
`jtag-active-clock-pause.log` in the shared UART characterisation directory.

The scheduler currently uses one deadline for the completed byte callback,
the next FIFO byte, and TX_DONE when the FIFO is empty. Applying the measured
two-cycle gap to that deadline would also move isolated TX_DONE and the
host byte callback. A queued-frame change needs a separate deadline for
the next start edge. The gap uses the clock and divider captured at the
start of the current frame. A FIFO reset or a pending break also needs
to be handled during that interval.

A JTAG follow-up held the base bit width at 8000 RMT ticks while
changing the UART XTAL prescaler to 1, 2, and 4. The integer divider
was 4000, 2000, and 1000 respectively. Each prescaler was tested in
8N1, 8E1, and 8N2 at fractions 0, 4, 8, and 15. After subtracting the
programmed stop widths and the fractional extensions, all 26 contiguous
captures had a residual of 4, 8, or 16 RMT ticks for the three prescalers
respectively. This identifies the queued inter-frame delay as two
cycles of the **prescaled** UART clock. The other ten rows lacked a
usable contiguous stop-to-start interval. Raw captures are in
`jtag-stop-prescaler-sweep.log` in the shared UART characterisation directory.

The shared SPI/GDMA changes are in
`docs/qemu-patches/0036-riscv-spi-gdma.patch`, based on patch 0035.
The patch body matches the original SPI-only draft and excludes the
independent I2C draft. Reverse-apply checking passes. A rebuild from the
replayed tree (`77205c9a`) passed all five SPI pad and timing tests.
The original SPI-only candidate
SHA-256 is
`709673fcbe05d8cc1cec789df57a63283229463e38e5284f4d4d073a6c483853`.
On that SPI-only build C6 reports revision 8, and
`velxio_cap_c3_spi=1` identifies the new C3 byte-transfer engine.

The draft fixes:

- Missing C3 GP-SPI2, previously an unimplemented MMIO region. It reuses the
  common controller with C3's CLK_GATE clock selector, single-bit bit-order
  fields, R/W RAW interrupt semantics and host device/CS callbacks. C6 keeps
  its PCR clock, wider bit-order fields and separate SET register.
- C6 GDMA's separate RX/TX interrupt banks and MISC_CONF location.
- C3 GDMA's 16-byte interrupt-bank stride and five RX interrupt fields.
  Channel 1 previously caused a QEMU assertion; isolated enable-bit checks
  now cover all three banks.
- Peripheral/channel selection: both the binding and the direction's
  START/RESTART bit must match. Inactive channel 0 previously captured
  transfers intended for channels 1/2.
- Shared TX descriptor-prefetch visibility and successful RX EOF signalling,
  both needed by esp-hal's transfer/completion waits.
- C3's combined DMA interrupt line: clearing TX must retain pending RX and
  vice versa. A real-firmware interrupt-status check reproduced the dropped
  level and passes after combining the two inputs.
- C3 emits watched SCLK edges through the GPIO matrix. Both chips drive all
  six chip-select pads with the configured polarity, restore idle levels
  when routed, and hold a select across transfers with `CS_KEEP_ACTIVE`.
  Hardware chip-select edges also reach legacy custom-chip models.

These layouts follow the local ESP-IDF register/LL headers and chapter 4 of
[Espressif's C6 technical reference manual](https://www.espressif.com/sites/default/files/documentation/esp32-c6_technical_reference_manual_en.pdf).

Validation before the final C3 IRQ-level fix:

- Candidate `5e1e92b3`: six Rust runs, C3/C6 on each DMA channel 0/1/2, pass
  all 960 patterned transfers (128 FIFO + 32 DMA per run). FIFO checks cover
  four modes, both bit orders and 1/8 MHz; DMA sizes cross FIFO and descriptor
  boundaries through 4097 bytes.
- Candidate `b28d97fa`: four Arduino display/IDF interrupt-driven SPI matrix
  cells pass across C3/C6. Fresh C6 characterisation plus the clock regression
  passes 66 tests, with the same seven known expected failures (64/71 named
  hardware comparisons).
- Candidate `8725c80d` passes the C3 channel-0 Rust probe including
  both directions of the new IRQ-level check. The final combined run on
  this same build passes all six Rust chip/channel cases and all four
  Arduino/IDF SPI matrix cells: ten tests, 960 patterned Rust transfers,
  157.87 seconds. The four matrix cells pass again after tightening library
  selection; an explicitly missing candidate now fails prerequisites instead
  of silently exercising an installed build.
  The stable `2bfc1cea` library still reports both C3 SPI cells as expected
  failures when tested with its C3 ROM present (two xfails, 24.86 seconds).

Candidate `709673fc` passes all 14 SPI integration cases. The six Rust cases
exercise 960 patterned transfers across the two chips and three DMA channels.
Four Arduino and ESP-IDF component cases and four pad and slave cases also
pass. The pad probes cover all four SPI modes, all six chip selects in both
polarities, and two transfers held as a single eight-byte WASM slave
transaction. The same candidate passes 27 C6 boot, interrupt, USB serial and
loopback checks, plus 66 C6 SPI comparison and timing checks with seven
expected failures. The worker and backend unit run passes all 303 cases.

A RAM-only JTAG probe on the physical C6 measured GDMA channel 0 TX
prefetch with SPI2 idle. Descriptor lengths of 1, 2, 3, 4, 8 and 16 bytes
reported matching FIFO occupancy. Lengths of 24, 32, 64 and 128 bytes all
reported `OUTFIFO_STATUS=0x61`, or 24 bytes with the full flag set.
Two captures agreed. The shared SPI characterisation directory contains
`gdma-tx-fifo-ram.c` and its raw log. Patch 0039 models the 24-byte cap
and full flag on the C6. A follow-up RAM capture measured the same
results across all three channels. The emulator register test matches
the low status byte at all 30 channel/length combinations. A later
capture included empty, 23-byte and 25-byte cases and measured the
short-count flags in bits 23–26. Patch 0040 (`c070440c`) passed the
full 32-bit comparison for all 30 cases and the SPI timing check.
C3 FIFO depth remains outside this comparison. The probe was
loaded into RAM and the board reset afterward.

The SPI comparator now accounts for the recorded 16 MHz clock in runs 2/3
even though the sketch prints wire time for the requested 8 MHz. It also
derives IDF wire time from byte count and `actual_khz`; previously all 48 IDF
timing checks silently skipped their missing `wire_us` reference. Both overly
early transfers and missing clock references now fail regression tests.

Rust build verification and the new CI job are documented in
[the Rust compile contract](rust-compile-contract.md#verification).

## Repeating the checks

Run in Linux with the backend dependencies and pytest installed. Set
`VELXIO_CHARACTERISE_DIR` to the hardware material, `VELXIO_LIBQEMU_RISCV32`
to the verified library (with its ROM beside it), and `VELXIO_ESP32_WORKER`
to the worker being tested. Set `VELXIO_REQUIRE_C6=1` to fail on missing
prerequisites rather than skip.

```bash
python -m pytest test/backend/integration/test_esp32c6_characterise.py -k 'adc or gpio_electrical or rmt'
python -m pytest test/backend/integration/test_esp32c6_characterise.py -k 'uart or pcnt'
python -m pytest test/backend/unit/test_board_nets_worker.py test/backend/unit/test_board_nets.py test/backend/unit/test_pad_model.py test/backend/unit/test_board_buses_worker_pads.py test/backend/unit/test_c6_characterise_report.py test/backend/unit/test_c6_characterise_uart.py
```

The characterisation script also supports `--report output.md [log-directory]`.
Live reports identify the loaded library by SHA-256. For replayed logs, supply
`--library-label` with the verified build identity; otherwise the report states
that the library was not recorded.
