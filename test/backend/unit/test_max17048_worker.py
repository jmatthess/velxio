"""
test_max17048_worker.py: the MAX17048 fuel gauge a QEMU worker hosts.

The model itself is held to the shared bus vectors in test_i2c_slaves.py. This
file is about what only the worker does with it, on the rig of the board-buses
suite (app/services/esp32_worker.py running unmodified, libqemu replaced at the
ctypes boundary, the guest played by calling the worker's own callbacks):

  - the worker's copy answers at 0x36 from the cell voltage its record carries
    (`vcell_mv`, the BAT+ voltage the tab solved), whether the record came with
    the start of the board or while it runs;
  - a `sensor_update` with a new `vcell_mv` moves VCELL and SOC;
  - a cell below the chip's supply minimum takes it off the bus (no ACK).
"""
from __future__ import annotations

import pytest

# The rig loads custom chips, so its module skips itself where wasmtime is
# missing; that skip is handed to the fixture, as the F5 suite does.
try:
    from .test_board_buses_repro_worker import (  # noqa: F401  (worker fixture)
        I2C_FINISH,
        I2C_READ,
        I2C_START_RECV,
        I2C_START_SEND,
        I2C_WRITE,
        worker,
    )
except pytest.skip.Exception as _no_rig:
    _RIG_MISSING = str(_no_rig)
    I2C_START_RECV, I2C_START_SEND, I2C_FINISH, I2C_WRITE, I2C_READ = 0x00, 0x01, 0x03, 0x05, 0x06

    @pytest.fixture
    def worker():
        pytest.skip(_RIG_MISSING)

ADDR = 0x36
PIN = 1000  # the part's own worker slot; any key the record and its updates share


def record(**values) -> dict:
    """The record the tab's part files for the worker (parts/BatteryParts.ts)."""
    return {'sensor_type': 'max17048', 'pin': PIN, 'addr': ADDR, 'owner': 'gauge1', **values}


def read16(w, reg: int) -> list[int]:
    """[ack, ack, finish, ack, hi, lo, finish] of a pointer write and a 2-byte read."""
    return w.i2c(0, ADDR, [I2C_START_SEND, I2C_WRITE | (reg << 8), I2C_FINISH,
                           I2C_START_RECV, I2C_READ, I2C_READ, I2C_FINISH])


def word(ret: list[int]) -> int:
    assert ret[:2] == [0, 0] and ret[3] == 0, 'the chip acknowledges its address and the pointer'
    return (ret[4] << 8) | ret[5]


class TestMax17048Worker:
    def test_the_start_config_record_sets_vcell_and_soc(self, worker):
        w = worker(sensors=[record(vcell_mv=3700)])
        assert word(read16(w, 0x08)) == 0x0012
        assert word(read16(w, 0x02)) == 0xB900
        assert word(read16(w, 0x04)) == 0x1C00

    def test_a_record_attached_while_running(self, worker):
        w = worker()
        w.send({'cmd': 'sensor_attach', **record(vcell_mv=4200)})
        w.sync()
        assert word(read16(w, 0x04)) == 0x6400

    def test_the_panel_voltage_when_the_record_has_no_solve(self, worker):
        w = worker(sensors=[record(voltage=3.85)])
        assert word(read16(w, 0x02)) == 0xC080

    def test_an_update_moves_the_cell(self, worker):
        w = worker(sensors=[record(vcell_mv=3850)])
        w.send({'cmd': 'sensor_update', 'pin': PIN, 'vcell_mv': 3700})
        w.sync()
        assert word(read16(w, 0x02)) == 0xB900

    def test_a_dead_cell_takes_the_chip_off_the_bus(self, worker):
        w = worker(sensors=[record(vcell_mv=3850)])
        w.send({'cmd': 'sensor_update', 'pin': PIN, 'vcell_mv': 0})
        w.sync()
        assert w.i2c(0, ADDR, [I2C_START_SEND])[0] != 0
