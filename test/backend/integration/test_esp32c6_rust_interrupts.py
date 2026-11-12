"""
test_esp32c6_rust_interrupts.py: esp-hal interrupt handlers and embassy on
Velxio's ESP32-C6 emulator (esp32c6-picsimlab; the C6 interrupt matrix reports
INTR_STATUS, the PLIC and the mie per-line enables gate the lines, GPIO is
source 30).

The Phase 0 probe sources (velxio-shared/rust-probes/src) built for the C6
(`esp32c6` features, riscv32imac, esp-println on UART0):

  * neg-embassy-esp-rtos-c6.bin (embassy + esp-rtos on TIMG0, button through
    `wait_for_falling_edge().await`, FROM_CPU_INTR0 for the scheduler);
  * neg-busywait-gpio-irq-c6.bin (blocking, `#[handler]` FallingEdge GPIO
    interrupt, busy-wait `Instant::now()` delay).

Both must boot, blink every 250 ms, switch to 50 ms within 1 s of a press,
not storm (one press message, a toggle ceiling), not reset and keep blinking. Images come from VELXIO_C6_PROBES
(default ../velxio-shared/c6-probes beside the repo, then /tmp/c6-probes).

    docker cp test/backend/integration/test_esp32c6_rust_emulation.py velxio-dev:/tmp/
    docker cp test/backend/integration/test_esp32c6_rust_interrupts.py velxio-dev:/tmp/
    docker exec velxio-dev python -m pytest -v -p no:cacheprovider /tmp/test_esp32c6_rust_interrupts.py
"""
from __future__ import annotations

import importlib.util
import statistics
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('_c6_gate', HERE / 'test_esp32c6_rust_emulation.py')
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)  # type: ignore[union-attr]

LOW, HIGH = 0.80, 1.50

_runs: dict[str, object] = {}


def _run(name: str):
    if name not in _runs:
        _runs[name] = gate.Run(gate.probe(name), button=True, firmware_kind='rust')
    return _runs[name]


def _within(value: float, nominal: float) -> bool:
    return LOW * nominal <= value <= HIGH * nominal


def _check_blink_and_button(r) -> None:
    text = r.text()
    assert 'Hello from Rust on esp32c6!' in text, text[:40]
    assert r.toggles and r.press_at is not None, f'LED never blinked; serial: {text[-20:]}'
    slow = r.half_periods(r.toggles[0][0], r.press_at)
    assert len(slow) >= 8, slow
    assert _within(statistics.median(slow), gate.SLOW_HALF_PERIOD), slow
    pressed = [t for t, line in r.lines if line == 'Button pressed: fast blink']
    assert pressed and r.press_at <= pressed[0] <= r.press_at + 1.0, (r.press_at, pressed)
    fast = r.half_periods(r.press_at + 0.5, r.seconds)
    assert len(fast) >= 20, fast
    assert 0.5 * gate.FAST_HALF_PERIOD <= statistics.median(fast) <= 2.0 * gate.FAST_HALF_PERIOD, fast[:20]
    assert sum(line.startswith('ESP-ROM:') for line in text) == 1, 'the chip rebooted'
    assert not any('panic' in line.lower() or 'exception' in line.lower() for line in text)
    assert r.alive_at_end, r.stderr[-10:]
    assert r.toggles[-1][0] > r.seconds - 2.0, f'LED stopped at {r.toggles[-1][0]}'
    # Ceiling: one press message, never more toggles than the fast blink allows
    gate.assert_no_storm(r)


def test_embassy_esp_rtos_runs() -> None:
    _check_blink_and_button(_run('neg-embassy-esp-rtos-c6.bin'))


def test_gpio_handler_and_busy_wait() -> None:
    _check_blink_and_button(_run('neg-busywait-gpio-irq-c6.bin'))
