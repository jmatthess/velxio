"""Build datalens-controller-v2.vlx: the wired Velxio scene plus this folder's Rust sources.

The VS Code extension's "Export Rust Project" command makes a .vlx with a bare
board and no wiring. Run this instead after editing the code, then import the
.vlx in Velxio (File > Open / drag it onto the editor):

    python make_vlx.py

The circuit itself (parts, positions, wires) lives in ``scene.json``.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BOARD = "xiao-esp32c6"
GROUP = f"group-{BOARD}"

# Same file set the VS Code extension exports for a Cargo project.
INCLUDE = [
    "Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain.toml", ".clippy.toml",
    ".gitignore", ".cargo/*.toml", "src/**/*",
]
SKIP_DIRS = {"target", ".git", "node_modules"}


def rust_files() -> list[dict[str, str]]:
    seen: dict[str, Path] = {}
    for pattern in INCLUDE:
        for path in ROOT.glob(pattern):
            rel = path.relative_to(ROOT)
            if path.is_file() and not SKIP_DIRS.intersection(rel.parts):
                seen[rel.as_posix()] = path
    files = [{"name": name, "content": p.read_text(encoding="utf-8")} for name, p in seen.items()]
    # Velxio opens the first file; keep main.rs first like the template does.
    files.sort(key=lambda f: (f["name"] != "src/bin/main.rs", f["name"]))
    return files


def main() -> None:
    scene = json.loads((ROOT / "scene.json").read_text(encoding="utf-8"))
    project = {
        "format": "velxio-project",
        "version": 1,
        "exportedAt": datetime.now(timezone.utc).isoformat(),
        "name": "DataLens Controller v2",
        "boards": [{
            "id": BOARD,
            "name": "XIAO ESP32-C6",
            "boardKind": BOARD,
            "x": scene["board"]["x"],
            "y": scene["board"]["y"],
            "activeFileGroupId": GROUP,
            "languageMode": "rust",
            "serialBaudRate": 115200,
        }],
        "fileGroups": {GROUP: rust_files()},
        "components": scene["components"],
        "wires": [
            {
                "id": f"w{i}-{a.replace(':', '-')}-{b.replace(':', '-')}",
                "start": {"componentId": a.split(":")[0], "pinName": a.split(":", 1)[1], "x": 0, "y": 0},
                "end": {"componentId": b.split(":")[0], "pinName": b.split(":", 1)[1], "x": 0, "y": 0},
                "color": color,
                "waypoints": [],
            }
            for i, (a, b, color) in enumerate(scene["wires"])
        ],
        "activeBoardId": BOARD,
    }
    out = ROOT / "datalens-controller-v2.vlx"
    out.write_text(json.dumps(project, indent=2), encoding="utf-8")
    print(f"wrote {out.name}: {len(project['components'])} parts, {len(project['wires'])} wires, "
          f"{len(project['fileGroups'][GROUP])} files")


if __name__ == "__main__":
    main()
