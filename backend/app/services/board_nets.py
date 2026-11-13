"""
board_nets.py: wires between two pads of the SAME board, relayed inside the
QEMU worker (same-board nets, c6-loopback contract item 1).

A jumper from D0 to D1 used to travel worker -> websocket -> the tab's
Interconnect -> `set_pin` -> worker. In guest time that round trip is far
longer than a sketch's settle delay (`digitalWrite(D0, v);
delayMicroseconds(50); digitalRead(D1)` read the previous level about half the
time on a real-hardware loopback test). The tab now sends the nets that are
nothing but pads of this board (`board_nets`), stops relaying them itself, and
this model relays them synchronously, from the guest's own pin-out callback:
when a pad of a net is driven as an output, every other pad of the net that is
not an output gets the level through `write(pin, level)` (the worker's
qemu_picsimlab_set_pin) before the guest executes its next instruction.

Rules:
  - A net is a set of two or more distinct GPIOs. Nets the tab sends that
    share a pad are one net (the tab merges them already; this is the guard).
  - Only a pad the guest drives as an output is a driver. Its level reaches the
    pads of its net that are inputs; another output on the net is left alone
    (two outputs on one wire is contention, and the guest's latch decides what
    its own pad reads).
  - A pad that becomes an output drives its net with the latch it last
    reported, if any. A pad that becomes an input takes the level of a driver
    on its net, if there is one; otherwise it keeps what it has (a floating
    wire).
  - A net no output drives is settled from the pads' pulls when the guest
    samples its inputs (resolve_undriven): pull-down wins, then pull-up, else
    the floating net reads 0, as on the XIAO ESP32-C6.
  - Writes made by this model never re-enter it: a write that makes QEMU call
    back is ignored while the relay is running.

Threading: every caller holds QEMU's IO-thread lock (the pin callbacks run on
QEMU's thread; the command loop takes the lock before it replaces the nets).
"""
from __future__ import annotations

from typing import Callable, Iterable, Optional


def normalise_nets(nets: Optional[Iterable], gpio_count: int) -> list[tuple[int, ...]]:
    """The nets as sorted tuples of distinct GPIOs in [0, gpio_count), nets
    that share a pad merged, nets of fewer than two pads dropped."""
    parent: dict[int, int] = {}

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for net in nets or []:
        if not isinstance(net, (list, tuple)):
            continue
        pads = []
        for p in net:
            if isinstance(p, bool):
                continue
            try:
                v = int(p)
            except (TypeError, ValueError):
                continue
            if 0 <= v < gpio_count:
                pads.append(v)
        for p in pads:
            parent.setdefault(p, p)
        for a, b in zip(pads, pads[1:]):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra
    groups: dict[int, set[int]] = {}
    for p in parent:
        groups.setdefault(find(p), set()).add(p)
    return sorted(tuple(sorted(g)) for g in groups.values() if len(g) >= 2)


class BoardNets:
    """The same-board nets of one worker and the relay between their pads."""

    def __init__(self, write: Callable[[int, int], None], gpio_count: int,
                 log: Optional[Callable[[str], None]] = None) -> None:
        self._write = write
        self._gpio_count = gpio_count
        self._log = log or (lambda _m: None)
        self._net_of: dict[int, tuple[int, ...]] = {}
        self._dir: dict[int, int] = {}      # 1 = output, as the guest set it
        self._latch: dict[int, int] = {}    # the guest's output level per pad
        self._held: dict[int, int] = {}     # the level this model last put on a pad
        self._busy = False

    # ── the tab's nets ─────────────────────────────────────────────────────

    def set_nets(self, nets: Optional[Iterable]) -> list[tuple[int, ...]]:
        """Replace the nets. None leaves them as they are. Each new net is
        settled at once: a driver on it puts its level on the others."""
        if nets is None:
            return self.nets()
        fresh = normalise_nets(nets, self._gpio_count)
        self._net_of = {p: net for net in fresh for p in net}
        for net in fresh:
            for p in net:
                if self._dir.get(p) == 1 and p in self._latch:
                    self._relay(p, self._latch[p])
                    break
        return fresh

    def nets(self) -> list[tuple[int, ...]]:
        return sorted(set(self._net_of.values()))

    def pads(self) -> frozenset:
        return frozenset(self._net_of)

    def peers(self, pin: int) -> tuple[int, ...]:
        net = self._net_of.get(pin)
        return tuple(p for p in net if p != pin) if net else ()

    def __bool__(self) -> bool:
        return bool(self._net_of)

    # ── the guest ─────────────────────────────────────────────────────────

    def on_output(self, pin: int, level: int) -> None:
        """The guest's output latch of `pin` moved (its pin-out callback)."""
        if self._busy:
            return
        v = level & 1
        self._latch[pin] = v
        if pin in self._net_of:
            self._relay(pin, v)

    def on_dir(self, pin: int, output: bool) -> None:
        """The guest made `pin` an output (True) or an input (False)."""
        self._dir[pin] = 1 if output else 0
        if self._busy or pin not in self._net_of:
            return
        if output:
            if pin in self._latch:
                self._relay(pin, self._latch[pin])
            return
        for q in self.peers(pin):
            if self._dir.get(q) == 1 and q in self._latch:
                self._put(pin, self._latch[q])
                return

    def resolve_undriven(self, pull_of: Callable[[int], int],
                         drives: Optional[Callable[[int], bool]] = None) -> None:
        """Settle every net no output drives, from the pads' pulls, as the
        real pads do: any pull-down wins (the XIAO C6 reads 0 with a pull-up
        on one side and a pull-down on the other), else any pull-up gives 1,
        else the floating net reads 0. `pull_of(pin)` is 0 none, 1 up, 2 down,
        read from IO_MUX when the guest samples its inputs, so a pinMode()
        that only changed a pull is seen by the next digitalRead.
        A net with an output on it is settled by the output's own relay; so is
        one where `drives(pin)` says a peripheral drives a pad (an LEDC
        waveform, a UART TX: the matrix routes a signal there, which the
        guest's GPIO direction does not show)."""
        if self._busy:
            return
        for net in set(self._net_of.values()):
            if any(self._dir.get(p) == 1 or (drives is not None and drives(p)) for p in net):
                continue
            pulls = [pull_of(p) for p in net]
            level = 0 if 2 in pulls else (1 if 1 in pulls else 0)
            for p in net:
                if self._held.get(p) != level:
                    self._put(p, level)

    # ── internals ─────────────────────────────────────────────────────────

    def _relay(self, src: int, level: int) -> None:
        for q in self.peers(src):
            if self._dir.get(q) == 1:
                continue
            self._put(q, level)

    def _put(self, pin: int, level: int) -> None:
        self._held[pin] = level & 1
        self._busy = True
        try:
            self._write(pin, level)
        except Exception as e:  # noqa: BLE001 - a QEMU callback never raises
            self._log(f'[board-nets] write GPIO{pin}={level} failed: {e!r}')
        finally:
            self._busy = False
