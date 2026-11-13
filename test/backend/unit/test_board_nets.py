"""
test_board_nets.py: same-board nets relayed inside the QEMU worker
(backend/app/services/board_nets.py, c6-loopback contract item 1).

The model alone, with a recording writer: which pads hear a level, when, and
that nothing it writes comes back into it. The worker side (the guest's
pin-out callback, UART bytes over a net, the LEDC waveform mask) is in
test_board_nets_worker.py on the board-buses rig.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

SERVICES = Path(__file__).resolve().parents[3] / 'backend' / 'app' / 'services'
_spec = importlib.util.spec_from_file_location('board_nets_under_test', SERVICES / 'board_nets.py')
bn = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
sys.modules['board_nets_under_test'] = bn
_spec.loader.exec_module(bn)  # type: ignore[union-attr]


class Rec:
    def __init__(self) -> None:
        self.writes: list[tuple[int, int]] = []
        self.nets = None

    def __call__(self, pin: int, level: int) -> None:
        self.writes.append((pin, level))
        # QEMU may call the pin-out callback back for the pad it wrote: the
        # model must ignore that while it relays.
        if self.nets is not None:
            self.nets.on_output(pin, level)


def make(nets, gpio_count: int = 31):
    rec = Rec()
    m = bn.BoardNets(rec, gpio_count)
    rec.nets = m
    m.set_nets(nets)
    return m, rec


class TestNormalise:
    def test_drops_short_bad_and_out_of_range_pads(self):
        assert bn.normalise_nets([[0, 1], [5], [7, 7], ['x', 3, 40], [True, 2, 4]], 31) == \
            [(0, 1), (2, 4)]

    def test_nets_sharing_a_pad_merge(self):
        assert bn.normalise_nets([[0, 1], [1, 2], [5, 6]], 31) == [(0, 1, 2), (5, 6)]

    def test_none_and_garbage(self):
        assert bn.normalise_nets(None, 31) == []
        assert bn.normalise_nets([None, 3, 'ab', {}], 31) == []


class TestRelay:
    def test_an_output_drives_the_inputs_of_its_net(self):
        m, rec = make([[0, 1]])
        m.on_dir(0, True)
        m.on_output(0, 1)
        m.on_output(0, 0)
        assert rec.writes == [(1, 1), (1, 0)]

    def test_a_pad_outside_every_net_drives_nothing(self):
        m, rec = make([[0, 1]])
        m.on_dir(5, True)
        m.on_output(5, 1)
        assert rec.writes == []

    def test_another_output_on_the_net_is_left_alone(self):
        m, rec = make([[0, 1, 2]])
        m.on_dir(0, True)
        m.on_dir(2, True)
        m.on_output(0, 1)
        assert rec.writes == [(1, 1)]

    def test_writes_do_not_re_enter(self):
        m, rec = make([[0, 1]])
        m.on_dir(0, True)
        m.on_output(0, 1)
        # The recorder echoed (1, 1) into on_output: no relay back to 0.
        assert rec.writes == [(1, 1)]

    def test_becoming_an_output_drives_the_latch(self):
        m, rec = make([[0, 1]])
        m.on_output(0, 1)            # latch before pinMode(OUTPUT) is reported
        rec.writes.clear()
        m.on_dir(0, True)
        assert rec.writes == [(1, 1)]

    def test_an_input_released_on_a_driven_net_takes_the_driver(self):
        m, rec = make([[0, 1]])
        m.on_dir(0, True)
        m.on_output(0, 1)
        m.on_dir(1, True)            # the sketch drove D1 for a while
        rec.writes.clear()
        m.on_dir(1, False)           # and let go of it
        assert rec.writes == [(1, 1)]

    def test_new_nets_are_settled_at_once(self):
        m, rec = make([])
        m.on_dir(3, True)
        m.on_output(3, 1)
        assert rec.writes == []
        m.set_nets([[3, 4]])
        assert rec.writes == [(4, 1)]

    def test_none_leaves_the_nets(self):
        m, _ = make([[0, 1]])
        assert m.set_nets(None) == [(0, 1)]
        assert m.set_nets([]) == []
        assert not m

    def test_a_failing_write_is_logged_not_raised(self):
        logs: list[str] = []

        def boom(_p, _l):
            raise RuntimeError('qemu')

        m = bn.BoardNets(boom, 31, log=logs.append)
        m.set_nets([[0, 1]])
        m.on_dir(0, True)
        m.on_output(0, 1)
        assert logs and 'GPIO1' in logs[0]


class TestUndrivenNets:
    """A net no output drives settles from the pulls, as on the XIAO C6
    (gpio_electrical hw.log: pull-down wins over pull-up, floating reads 0)."""

    def _resolve(self, pulls: dict[int, int]):
        m, rec = make([[0, 1]])
        m.resolve_undriven(lambda p: pulls.get(p, 0))
        return m, rec

    def test_pull_up_on_one_side(self):
        _, rec = self._resolve({1: 1})
        assert sorted(rec.writes) == [(0, 1), (1, 1)]

    def test_pull_down_wins(self):
        _, rec = self._resolve({0: 1, 1: 2})
        assert sorted(rec.writes) == [(0, 0), (1, 0)]

    def test_floating_reads_zero_and_is_written_once(self):
        m, rec = self._resolve({})
        assert sorted(rec.writes) == [(0, 0), (1, 0)]
        rec.writes.clear()
        m.resolve_undriven(lambda p: 0)
        assert rec.writes == []          # nothing changed: no write

    def test_a_driven_net_is_left_to_its_driver(self):
        m, rec = make([[0, 1]])
        m.on_dir(0, True)
        m.on_output(0, 1)
        rec.writes.clear()
        m.resolve_undriven(lambda p: 2)
        assert rec.writes == []

    def test_a_peripheral_driven_pad_holds_the_net(self):
        """An LEDC waveform on D2 drives the net though the guest's GPIO
        direction says input (pinMode(INPUT) then ledcAttach): no pull may
        overwrite the waveform's edges on D3."""
        m, rec = make([[2, 21]])
        m.on_dir(2, False)
        m.resolve_undriven(lambda p: 1, drives=lambda p: p == 2)
        assert rec.writes == []


class TestOpenDrain:
    """GPIO_PINn.PAD_DRIVER: an open-drain 1 releases the line, any 0 wins
    (gpio_electrical hw.log: pu1_w01=r00, pu1_w11=r11, pu0_w11=r00)."""

    def _make(self, pulls):
        rec = Rec()
        m = bn.BoardNets(rec, 31, is_open_drain=lambda p: True, pull_of=lambda p: pulls.get(p, 0))
        rec.nets = m
        m.set_nets([[0, 1]])
        m.on_dir(0, True)
        m.on_dir(1, True)
        return m, rec

    def test_any_zero_wins_and_both_pads_read_it(self):
        m, rec = self._make({0: 1, 1: 1})
        m.on_output(0, 0)
        m.on_output(1, 1)
        assert rec.writes[-2:] in ([(0, 0), (1, 0)], [(1, 0), (0, 0)]) or             (m._held.get(0), m._held.get(1)) == (0, 0)

    def test_both_released_with_pull_ups_read_one(self):
        m, rec = self._make({0: 1, 1: 1})
        m.on_output(0, 1)
        m.on_output(1, 1)
        assert (m._held.get(0), m._held.get(1)) == (1, 1)

    def test_both_released_without_pulls_read_zero(self):
        m, rec = self._make({})
        m.on_output(0, 1)
        m.on_output(1, 1)
        assert (m._held.get(0), m._held.get(1)) == (0, 0)

    def test_push_pull_unchanged(self):
        m, rec = make([[0, 1]])
        m.on_dir(0, True)
        m.on_output(0, 1)
        assert rec.writes == [(1, 1)]
