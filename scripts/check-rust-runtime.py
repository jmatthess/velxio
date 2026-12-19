"""Smoke-test the Rust compile and simulation APIs of a local Velxio image."""

import asyncio
import base64
import hashlib
import json
import os
import time
import urllib.request
import uuid
from pathlib import Path

from websockets.asyncio.client import connect


BASE_URL = "http://127.0.0.1"
TEMPLATE = Path("/app/app/services/rust-template")
ESP_IMAGE_CHIP_IDS = {"c3": 5, "c6": 13, "s3": 9}
# The template: LED on D10, button on D1 (XIAO pin maps in rust-template/src/pins.rs).
LED_PINS = {"c3": 10, "c6": 18, "s3": 9}
BUTTON_PINS = {"c3": 3, "c6": 1, "s3": 2}
# The ESP32-S3 leg needs the esp toolchain in the image and a libqemu-xtensa
# with velxio_cap_s3 >= 5 (docs/BUILD-QEMU.md section 8): opt in with
# VELXIO_CHECK_S3=1 until the hosted library carries it.
CHECK_S3 = os.environ.get("VELXIO_CHECK_S3") == "1"


def compile_starter(board, files, *, override=None):
    url = f"{BASE_URL}/api/compile"
    payload = {"language": "rust", "board_fqbn": f"esp32:esp32:XIAO_ESP32{board.upper()}",
               "files": files}
    if override is not None:
        payload["rust_chip"] = f"esp32{override}"
    label = f"{board} board, {override or board} firmware"
    request = urllib.request.Request(f"{url}/start", json.dumps(payload).encode(),
                                     {"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=15) as response:
        job_id = json.load(response)["job_id"]
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        with urllib.request.urlopen(f"{url}/status/{job_id}", timeout=15) as response:
            status = json.load(response)
        if status["state"] in {"done", "error"}:
            result = status.get("result") or {}
            if not result.get("success") or result.get("firmware_kind") != "rust":
                reason = result.get('error') or status.get('error') or 'missing Rust firmware'
                stderr = (result.get('stderr') or status.get('stderr') or '').strip()
                detail = f"{label} compile failed: {reason}"
                if stderr:
                    detail += f"\n{stderr[-4000:]}"
                raise RuntimeError(detail)
            return result
        time.sleep(1)
    raise TimeoutError(f"{label} compile job {job_id} did not finish")


def check_image(result, chip, label):
    firmware = base64.b64decode(result["binary_content"], validate=True)
    if (firmware[:1] != b"\xe9" or firmware[0x8000:0x8002] != b"\xaa\x50"
            or firmware[0x10000:0x10001] != b"\xe9"):
        raise RuntimeError(f"{label}: invalid merged ESP flash image")
    chip_id = int.from_bytes(firmware[0x1000c:0x1000e], "little")
    if chip_id != ESP_IMAGE_CHIP_IDS[chip]:
        raise RuntimeError(f"{label}: unexpected application chip ID {chip_id}")
    print(f"{hashlib.sha256(firmware).hexdigest()}  {label} ({len(firmware)} bytes)", flush=True)


async def simulate(chip, result):
    client = f"rust-smoke-{uuid.uuid4().hex}"
    uri = f"ws://127.0.0.1/api/simulation/ws/{client}"
    data = {"board": f"esp32-{chip}", "firmware_b64": result["binary_content"],
            "firmware_kind": result["firmware_kind"]}
    expected = (f"Hello from Rust on esp32{chip}!", "LED ON", "LED OFF")
    led_states = set()
    async with connect(uri, origin=BASE_URL) as socket:
        await socket.send(json.dumps({"type": "start_esp32", "data": data}))
        serial = ""
        try:
            async with asyncio.timeout(20):
                while led_states != {0, 1} or not all(marker in serial for marker in expected):
                    event = json.loads(await socket.recv())
                    if event["type"] == "error":
                        raise RuntimeError(event["data"])
                    if event["type"] == "serial_output":
                        serial += event["data"]["data"]
                    if event["type"] == "gpio_change" and event["data"]["pin"] == LED_PINS[chip]:
                        led_states.add(event["data"]["state"])
            for mode in ("fast", "slow"):
                async with asyncio.timeout(5):
                    for state in (1, 0):
                        await socket.send(json.dumps({
                            "type": "esp32_gpio_in",
                            "data": {"pin": BUTTON_PINS[chip], "state": state},
                        }))
                    marker = f"Button pressed: {mode} blink"
                    serial = ""
                    while serial.partition(marker)[2].count("\nLED ") < 4:
                        event = json.loads(await socket.recv())
                        if event["type"] == "error":
                            raise RuntimeError(event["data"])
                        if event["type"] == "serial_output":
                            serial += event["data"]["data"]
                    if serial.count("Button pressed:") != 1:
                        raise RuntimeError(f"{chip}: unexpected button events: {serial[-800:]}")
        except TimeoutError as exc:
            raise RuntimeError(
                f"{chip} runtime timeout (LED GPIO{LED_PINS[chip]} states: {sorted(led_states)}): "
                f"{serial[-800:]}"
            ) from exc
        finally:
            await socket.send(json.dumps({"type": "stop_esp32"}))
    print(f"{chip}: Rust greeting, GPIO{LED_PINS[chip]} transitions and button interrupt verified",
          flush=True)


def main():
    names = ["libqemu-riscv32.so", "esp32c3-rom.bin", "esp32c6-rom.bin"]
    if CHECK_S3:
        names += ["libqemu-xtensa.so", "esp32s3_rev0_rom.bin"]
    for name in names:
        path = Path("/app/lib") / name
        with path.open("rb") as stream:
            print(f"{hashlib.file_digest(stream, 'sha256').hexdigest()}  {path}", flush=True)
    files = [
        {"name": path.relative_to(TEMPLATE).as_posix(), "content": path.read_text(encoding="utf-8")}
        for path in sorted(TEMPLATE.rglob("*"))
        if path.is_file() and path.name != "PHASE0.md"
    ]
    for chip in ("c3", "c6") + (("s3",) if CHECK_S3 else ()):
        result = compile_starter(chip, files)
        check_image(result, chip, f"esp32{chip} firmware")
        asyncio.run(simulate(chip, result))
    download = compile_starter("c3", files, override="c6")
    check_image(download, "c6", "esp32c6 download from esp32c3 board")


if __name__ == "__main__":
    main()
