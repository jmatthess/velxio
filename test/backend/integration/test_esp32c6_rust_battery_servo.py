"""Verify the Rust ADC-to-servo control path on the XIAO ESP32-C6."""
import asyncio
import base64
import importlib
import tempfile
from pathlib import Path

import pytest

from app.services.rust_compiler import RustCompiler
i2c = importlib.import_module(".test_esp32c6_rust_i2c", __package__)
build, gate, matrix = i2c.build, i2c.gate, i2c.matrix

pytestmark = pytest.mark.integration


def test_low_battery_closes_rust_servo(monkeypatch):
    gate.need_lib()
    if build._why_not is not None:
        gate.skip_or_fail(build._why_not)
    if matrix.WORKER is None:
        gate.skip_or_fail('ESP32 worker required')
    monkeypatch.setenv('VELXIO_RUST_ENABLE', '1')
    files = build._template_files()
    probe = Path(__file__).parent / 'fixtures' / 'rust_battery_servo_probe.rs'
    next(file for file in files if file['name'] == 'src/bin/main.rs')['content'] = probe.read_text(encoding='utf-8')
    with tempfile.TemporaryDirectory(prefix='velxio-rust-servo-') as directory:
        result = asyncio.run(RustCompiler(build_root=Path(directory)).compile(
            files, 'esp32:esp32:XIAO_ESP32C6',
        ))
    assert result['success'], result.get('stderr') or result

    run = matrix.Run(matrix.FAMILIES['esp32-c6'], gate.LIB, matrix.WORKER,
                     base64.b64decode(result['binary_content']))

    def closed(r):
        return any(line.startswith('VALVE CLOSED ADC ') for line in r.after_ready())

    assert run.drive([
        (0, {'cmd': 'set_adc', 'channel': 0, 'millivolts': 1800}),
        (2, {'cmd': 'set_adc', 'channel': 0, 'millivolts': 350}),
    ], closed, boot_s=30, run_s=10), run.report()
    messages = [line for line in run.after_ready() if line.startswith('VALVE ')]
    assert [line.split()[1] for line in messages] == ['OPEN', 'CLOSED'], run.report()
    channels = {matrix.ledc_channel_of(int(event['signal_id']))
                for event in run.of('gpio_routing') if event.get('gpio') == 21}
    channels.discard(None)
    duty = [float(event['duty_pct']) for event in run.of('ledc_duty')
            if event['channel'] in channels]
    assert any(abs(a - 10) < 0.2 and abs(b - 5) < 0.2
               for a, b in zip(duty, duty[1:])), (duty, run.report())
