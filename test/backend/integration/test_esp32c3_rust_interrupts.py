"""
test_esp32c3_rust_interrupts.py: esp-hal interrupt handlers and embassy on
Velxio's ESP32-C3 emulator (the libqemu-riscv32 interrupt fix, docs/qemu-patches).

The stock library read INTERRUPT_CORE0_INTR_STATUS_0/1 as 0 and never latched
GPIO_STATUS, so esp-hal's trap dispatcher could not find the firing source:
every embassy / esp-rtos program hung in esp_rtos::start (a software interrupt
it spins on), and a `#[handler]` GPIO interrupt stormed. This test runs the
Phase 0 negative-control images and, when given, unmodified esp-generate 2.0.0
templates, through the production worker and checks they now behave:

  * the library exports the `velxio_cap_c3_intr_status` marker and the worker
    logs no capability warning;
  * neg-embassy-esp-rtos.bin (embassy + esp-rtos, button through
    `wait_for_falling_edge().await`): boots, blinks every 250 ms, a press
    switches to 50 ms within 1 s, no reset, still blinking at the end;
  * neg-busywait-gpio-irq.bin (blocking, `#[handler]` FallingEdge GPIO
    interrupt, busy-wait `Instant::now()` delay): the same, so no interrupt
    storm and the busy-wait runs at real speed;
  * esp-generate `blocking` / `embassy` images (built with `-o log`): print
    "Hello world!" every 500 ms / 1 s;
  * the seed template (blocking `Delay` + `#[handler]` GPIO button): the same
    blink/button checks. VELXIO_RUST_IMAGE, else built like the Rust gate does.

Periods are checked on the median, within -20 % / +50 % (host time only gets
slower under load).

Images: VELXIO_RUST_PROBES = directory with the two neg-*.bin files (default:
../velxio-shared/rust-probes beside the repo, then /tmp/probes);
VELXIO_ESP_GENERATE_DIR = directory with blocking.bin / embassy.bin (else
esp-generate-{blocking,embassy}-c3.bin in the probe directory).
libqemu / worker are found like test_esp32c3_rust_emulation.py does
(VELXIO_LIBQEMU_RISCV32, VELXIO_ESP32_WORKER). Skipped when missing.

Inside the dev container:

    docker cp test/backend/integration/test_esp32c3_rust_emulation.py velxio-dev:/tmp/
    docker cp test/backend/integration/test_esp32c3_rust_interrupts.py velxio-dev:/tmp/
    docker cp ../velxio-shared/rust-probes velxio-dev:/tmp/probes
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider /tmp/test_esp32c3_rust_interrupts.py
"""
from __future__ import annotations

import ctypes
import importlib.util
import os
import statistics
import tempfile
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_rust_gate', HERE / 'test_esp32c3_rust_emulation.py')
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)  # type: ignore[union-attr]

CAP = 'velxio_cap_c3_intr_status'
# Host time: a loaded machine only ever makes a period LONGER, so the window
# is -20 % / +50 % around nominal (median of many periods) to stay green on a
# busy CI host while still catching a 2x or 10x timing regression.
LOW, HIGH = 0.80, 1.50


def _dir(env: str, *fallbacks: Path) -> Path | None:
    for d in (os.environ.get(env), *fallbacks):
        if d and Path(d).is_dir():
            return Path(d)
    return None


_SHARED = HERE.parents[3] / 'velxio-shared' / 'rust-probes' if len(HERE.parents) > 3 else None
PROBES = _dir('VELXIO_RUST_PROBES', _SHARED, Path('/tmp/probes'))
ESP_GENERATE = _dir('VELXIO_ESP_GENERATE_DIR')


def _image(directory: Path | None, name: str) -> bytes:
    if gate.LIB is None or gate.WORKER is None:
        pytest.skip('libqemu-riscv32.so (+ esp32c3-rom.bin) or esp32_worker.py not found')
    if directory is None or not (directory / name).is_file():
        pytest.skip(f'{name} not found')
    return (directory / name).read_bytes()


_runs: dict[str, object] = {}


def _run(directory: Path | None, name: str, seconds: float = 30.0):
    key = f'{directory}/{name}'
    if key not in _runs:
        firmware = _image(directory, name)
        old = gate.RUN_SECONDS
        gate.RUN_SECONDS = seconds
        try:
            _runs[key] = gate.Run(firmware)
        finally:
            gate.RUN_SECONDS = old
    return _runs[key]


def _within(value: float, nominal: float) -> bool:
    return LOW * nominal <= value <= HIGH * nominal


def _check_blink_and_button(r) -> None:
    text = r.text()
    assert 'Hello from Rust on esp32c3!' in text, text[:40]
    assert r.toggles and r.press_at is not None, f'LED never blinked; serial: {text[-20:]}'
    slow = r.half_periods(r.toggles[0][0], r.press_at)
    assert len(slow) >= 8, slow
    assert _within(statistics.median(slow), gate.SLOW_HALF_PERIOD), slow
    pressed = [t for t, line in r.lines if line == 'Button pressed: fast blink']
    assert pressed and r.press_at <= pressed[0] <= r.press_at + 1.0, (r.press_at, pressed)
    fast = r.half_periods(r.press_at + 0.5, gate.RUN_SECONDS)
    assert len(fast) >= 20, fast
    assert 0.5 * gate.FAST_HALF_PERIOD <= statistics.median(fast) <= 2.0 * gate.FAST_HALF_PERIOD, fast[:20]
    # No storm, no reset: one boot, LED alive to the end, worker alive.
    assert sum(line.startswith('ESP-ROM:') for line in text) == 1, 'the chip rebooted'
    assert not any('panic' in line.lower() or 'exception' in line.lower() for line in text)
    assert r.alive_at_end, r.stderr[-10:]
    assert r.toggles[-1][0] > gate.RUN_SECONDS - 2.0, f'LED stopped at {r.toggles[-1][0]}'
    assert not any(CAP in line for line in r.stderr), 'worker warned about the library'


def test_library_exports_capability_marker() -> None:
    if gate.LIB is None:
        pytest.skip('libqemu-riscv32.so not found')
    lib = ctypes.CDLL(str(gate.LIB))
    assert ctypes.c_int.in_dll(lib, CAP).value >= 1


def test_seed_template() -> None:
    if gate.LIB is None or gate.WORKER is None:
        pytest.skip('libqemu-riscv32.so (+ esp32c3-rom.bin) or esp32_worker.py not found')
    if 'seed' not in _runs:
        image = os.environ.get('VELXIO_RUST_IMAGE')
        if image:
            firmware = Path(image).read_bytes()
        else:
            with tempfile.TemporaryDirectory(prefix='velxio-rust-seed-') as tmp:
                firmware = gate._build_template(Path(tmp))
        _runs['seed'] = gate.Run(firmware)
    _check_blink_and_button(_runs['seed'])


def test_embassy_esp_rtos_runs() -> None:
    _check_blink_and_button(_run(PROBES, 'neg-embassy-esp-rtos.bin'))


def test_gpio_handler_and_busy_wait() -> None:
    _check_blink_and_button(_run(PROBES, 'neg-busywait-gpio-irq.bin'))


@pytest.mark.parametrize('name,period', [('blocking.bin', 0.5), ('embassy.bin', 1.0)])
def test_esp_generate_template(name: str, period: float) -> None:
    # VELXIO_ESP_GENERATE_DIR/<name>, else the copy in the probe directory.
    if ESP_GENERATE is not None:
        r = _run(ESP_GENERATE, name, seconds=15.0)
    else:
        r = _run(PROBES, f'esp-generate-{name[:-4]}-c3.bin', seconds=15.0)
    hello = [t for t, line in r.lines if 'Hello world!' in line]
    assert len(hello) >= 5, r.text()[-20:]
    gaps = [b - a for a, b in zip(hello, hello[1:])]
    assert _within(statistics.median(gaps), period), gaps
    assert r.alive_at_end and sum(line.startswith('ESP-ROM:') for line in r.text()) == 1
