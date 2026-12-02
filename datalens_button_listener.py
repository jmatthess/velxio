"""Listen for DataLens controller button events on the XIAO ESP32-C6's USB serial port.

The firmware (``datalens-white-button-test.vlx``, ``src/bin/main.rs``) prints one
line per debounced press::

    EVENT white 1
    EVENT white 2

This module finds the board, reads those lines on a background thread, and calls
your callback with a :class:`ButtonEvent` for each one. It never blocks the
caller, reconnects by itself when the board is unplugged or reset, and logs
every lifecycle step, so it can be wrapped as a DataLens plugin service as is
(start it on project open, ``stop()`` it in the flush/close hook, and hop to the
Qt thread inside the callback, e.g. with a queued signal).

Run it on its own to watch the events::

    pip install pyserial
    python datalens_button_listener.py            # auto-detect the XIAO
    python datalens_button_listener.py --port COM7
    python datalens_button_listener.py --list-ports

Note: the Velxio simulator's serial monitor is not a COM port; use the real board.
"""

from __future__ import annotations

import argparse
import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Optional

import serial  # pyserial
from serial.tools import list_ports

log = logging.getLogger("datalens.button_listener")

#: Espressif's USB vendor id; the ESP32-C6's built-in USB-Serial-JTAG uses it.
ESPRESSIF_VID = 0x303A
DEFAULT_BAUD = 115200  # ignored by USB-Serial-JTAG, kept for UART adapters


@dataclass(frozen=True)
class ButtonEvent:
    """One button press reported by the controller."""

    button: str  #: e.g. ``"white"``
    count: int  #: press counter since the board booted
    received_at: datetime  #: when the PC read the line (UTC)
    port: str  #: serial port it came from


def parse_event(line: str, port: str = "", now: Optional[datetime] = None) -> Optional[ButtonEvent]:
    """Turn an ``EVENT <button> <count>`` line into a :class:`ButtonEvent`.

    Returns ``None`` for anything else (boot log, banner, partial lines), so
    callers can feed it every line the board prints.
    """
    parts = line.strip().split()
    if len(parts) != 3 or parts[0] != "EVENT":
        return None
    try:
        count = int(parts[2])
    except ValueError:
        return None
    return ButtonEvent(
        button=parts[1].lower(),
        count=count,
        received_at=now or datetime.now(timezone.utc),
        port=port,
    )


def find_controller_port() -> Optional[str]:
    """Return the first serial port that looks like an Espressif board, else ``None``."""
    for info in list_ports.comports():
        if info.vid == ESPRESSIF_VID:
            log.debug("found Espressif port", extra={"operation": "find_port", "port": info.device})
            return info.device
    return None


class ButtonListener:
    """Read button events from the controller on a daemon thread.

    ``on_event`` runs on the listener thread: keep it short, and marshal to
    your UI thread yourself. ``port=None`` auto-detects the board and keeps
    looking until it appears.
    """

    def __init__(
        self,
        on_event: Callable[[ButtonEvent], None],
        port: Optional[str] = None,
        baud: int = DEFAULT_BAUD,
        retry_seconds: float = 2.0,
        on_status: Optional[Callable[[str], None]] = None,
    ) -> None:
        self._on_event = on_event
        self._on_status = on_status
        self._port = port
        self._baud = baud
        self._retry = retry_seconds
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._serial: Optional[serial.Serial] = None

    # -- lifecycle -------------------------------------------------------
    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="datalens-button-listener", daemon=True)
        self._thread.start()
        log.info("button listener started", extra={"operation": "listener", "phase": "start"})

    def stop(self, timeout: float = 2.0) -> None:
        self._stop.set()
        ser = self._serial
        if ser is not None:
            try:
                ser.cancel_read()  # wakes a blocking readline()
            except (serial.SerialException, OSError, AttributeError):
                log.debug("cancel_read failed", exc_info=True)
        if self._thread:
            self._thread.join(timeout)
        log.info("button listener stopped", extra={"operation": "listener", "phase": "stop"})

    @property
    def running(self) -> bool:
        return bool(self._thread and self._thread.is_alive())

    # -- worker ----------------------------------------------------------
    def _status(self, text: str) -> None:
        log.info(text, extra={"operation": "listener", "phase": "status"})
        if self._on_status:
            try:
                self._on_status(text)
            except Exception:  # a broken status hook must not kill the reader
                log.warning("status callback raised", exc_info=True)

    def _open(self) -> Optional[serial.Serial]:
        port = self._port or find_controller_port()
        if not port:
            return None
        ser = serial.Serial()
        ser.port = port
        ser.baudrate = self._baud
        ser.timeout = 1.0
        # Leave DTR/RTS low: toggling them on open can reset the ESP32-C6.
        ser.dtr = False
        ser.rts = False
        ser.open()
        return ser

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                ser = self._open()
            except (serial.SerialException, OSError) as exc:
                self._status(f"could not open port: {exc}")
                ser = None
            except Exception:  # never let one bad open end the listener
                log.exception("unexpected error opening port", extra={"operation": "open"})
                ser = None
            if ser is None:
                if not self._port:
                    log.debug("controller not found, retrying", extra={"operation": "find_port"})
                self._stop.wait(self._retry)
                continue

            self._serial = ser
            self._status(f"connected to {ser.port}")
            try:
                self._read_loop(ser)
            except (serial.SerialException, OSError) as exc:
                self._status(f"lost {ser.port}: {exc}")
            except Exception:  # log, drop the port, reconnect
                log.exception("unexpected error reading %s", ser.port, extra={"operation": "read"})
            finally:
                self._serial = None
                try:
                    ser.close()
                except (serial.SerialException, OSError):
                    log.debug("close failed", exc_info=True)
            self._stop.wait(self._retry)

    def _read_loop(self, ser: serial.Serial) -> None:
        while not self._stop.is_set():
            raw = ser.readline()
            if not raw:
                continue  # timeout, or cancel_read() from stop()
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            event = parse_event(line, port=ser.port)
            if event is None:
                log.debug("board: %s", line, extra={"operation": "read"})
                continue
            log.debug("event %s #%d", event.button, event.count, extra={"operation": "event"})
            try:
                self._on_event(event)
            except Exception:  # the app's handler must not kill the reader
                log.exception("event callback raised", extra={"operation": "event"})


def _main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", help="serial port (default: auto-detect the XIAO)")
    parser.add_argument("--baud", type=int, default=DEFAULT_BAUD)
    parser.add_argument("--list-ports", action="store_true", help="list serial ports and exit")
    parser.add_argument("-v", "--verbose", action="store_true", help="also show the board's other output")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    if args.list_ports:
        for info in list_ports.comports():
            tag = "  <- Espressif" if info.vid == ESPRESSIF_VID else ""
            print(f"{info.device}\t{info.description}{tag}")
        return

    def on_event(event: ButtonEvent) -> None:
        print(f"{event.received_at:%H:%M:%S.%f}"[:-3] + f"  {event.button} button pressed (#{event.count})")

    listener = ButtonListener(on_event, port=args.port, baud=args.baud)
    listener.start()
    print("Listening for button events. Ctrl+C to stop.")
    try:
        while True:
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        listener.stop()


if __name__ == "__main__":
    _main()
