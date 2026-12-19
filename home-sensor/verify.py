"""Generate ESP-IDF sources using a public example dataset in an isolated folder."""

import base64
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    config = Path(__file__).with_name("home-sensor.yaml")
    shutil.copy(config, root)
    (root / "secrets.yaml").write_text(yaml.safe_dump({
        "api_key": base64.b64encode(secrets.token_bytes(32)).decode(),
        "thread_dataset": (
            "0e080000000000010000000300001035060004001fffe00208e227ac6a7f24052f"
            "0708fdb753eb517cb4d3051062b2442a928d9ea3b947a1618fc4085a030f4f7065"
            "6e5468726561642d393837330102987304105330d857354330133c05e1fd7ae81a910c0402a0f7f8"
        ),
    }))
    subprocess.run([sys.executable, "-m", "esphome", "compile", "--only-generate",
                    config.name], cwd=root, check=True)
    source = (root / ".esphome/build/home-sensor/src/main.cpp").read_text(encoding="utf-8")
    channels = ("pm_1_0", "pm_2_5", "pm_4_0", "pm_10_0", "temperature",
                "humidity", "voc", "nox", "co2")
    for channel in channels:
        assert f"->set_{channel}_sensor(" in source, f"Missing {channel}"
    assert "sen6x_sen6xcomponent_id->set_update_interval(60000)" in source
    assert source.count("sensor::StreamingMovingAverageFilter(15, 15)") == len(channels)
    print("All nine channels configured for 15 one-minute samples.")
