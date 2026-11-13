#!/usr/bin/env bash
# Regenerate the esp-generate scaffolding of the Rust seed template into a temp
# dir and diff it against backend/app/services/rust-template/.
#
# The template = esp-generate 2.0.0 output (byte-for-byte) + a small Velxio
# overlay. What is checked:
#   identical   build.rs, .cargo/esp-config.toml, .clippy.toml, .gitignore
#   toolchain   rust-toolchain.toml: same channel and components; targets =
#               the generated one plus riscv32imac-unknown-none-elf (overlay,
#               so `cargo c6` works on a fresh machine)
#   prefix      .cargo/config.toml, src/lib.rs (overlay appended after the
#               generated text)
#   deps        Cargo.toml: same [package], [[bin]], profiles, and the same
#               dependency set (names, versions, features) once the chip
#               feature is moved out of the dependencies into [features]
#   overlay     src/bin/main.rs, src/pins.rs, Cargo.lock,
#               PHASE0.md (not compared)
#
# Needs esp-generate (pinned below) and python3 >= 3.11 on PATH. The dev
# container has both after Phase 0:
#   docker cp scripts/regen-rust-template.sh velxio-dev:/tmp/
#   docker cp backend/app/services/rust-template velxio-dev:/tmp/rust-template
#   docker exec velxio-dev bash /tmp/regen-rust-template.sh /tmp/rust-template
#
# Usage: regen-rust-template.sh [TEMPLATE_DIR]
# Exit 0 = scaffolding matches; 1 = drift (a diff is printed).
set -euo pipefail

ESP_GENERATE_VERSION=2.0.0
TOOLCHAIN=1.99.1
OPTIONS=(-o esp32c3 -o unstable-hal -o esp-backtrace)
NAME=velxio_rust

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
template="${1:-$here/../backend/app/services/rust-template}"
template="$(cd "$template" && pwd)"

export PATH="$PATH:$HOME/.cargo/bin"
have="$(esp-generate --version 2>/dev/null | awk '{print $2}')"
if [ "$have" != "$ESP_GENERATE_VERSION" ]; then
    echo "need esp-generate $ESP_GENERATE_VERSION (have: ${have:-none});" \
         "cargo binstall -y --locked esp-generate@$ESP_GENERATE_VERSION" >&2
    exit 2
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
esp-generate --headless -s --toolchain "$TOOLCHAIN" "${OPTIONS[@]}" -O "$tmp" "$NAME" >/dev/null
gen="$tmp/$NAME"
echo "generated: esp-generate $ESP_GENERATE_VERSION ${OPTIONS[*]} --toolchain $TOOLCHAIN"

status=0
for f in build.rs .cargo/esp-config.toml .clippy.toml .gitignore; do
    if cmp -s "$gen/$f" "$template/$f"; then
        echo "identical  $f"
    else
        echo "DRIFT      $f"; diff -u "$gen/$f" "$template/$f" || true; status=1
    fi
done

for f in .cargo/config.toml src/lib.rs; do
    n=$(wc -c < "$gen/$f")
    if head -c "$n" "$template/$f" | cmp -s - "$gen/$f"; then
        echo "prefix     $f (+ overlay)"
    else
        echo "DRIFT      $f"; diff -u "$gen/$f" "$template/$f" || true; status=1
    fi
done

python3 - "$gen/rust-toolchain.toml" "$template/rust-toolchain.toml" <<'PY' || status=1
import sys, tomllib
gen, tpl = (tomllib.load(open(p, "rb"))["toolchain"] for p in sys.argv[1:3])
want = dict(gen, targets=list(gen.get("targets", [])) + ["riscv32imac-unknown-none-elf"])
if tpl == want:
    print("toolchain  rust-toolchain.toml (+ riscv32imac target)")
    sys.exit(0)
print(f"DRIFT      rust-toolchain.toml: {tpl!r} != {want!r}")
sys.exit(1)
PY

python3 - "$gen/Cargo.toml" "$template/Cargo.toml" <<'PY' || status=1
import sys, tomllib
CHIPS = {"esp32c3", "esp32c6"}
gen, tpl = (tomllib.load(open(p, "rb")) for p in sys.argv[1:3])

def deps(manifest, chip_features):
    out = {}
    for name, spec in manifest["dependencies"].items():
        spec = {"version": spec} if isinstance(spec, str) else dict(spec)
        feats = set(spec.pop("features", []))
        # A chip feature moved into [features] counts as present.
        feats |= {c for c, owners in chip_features.items() if name in owners}
        spec["features"] = sorted(feats - CHIPS) + sorted(feats & {"esp32c3"})
        out[name] = spec
    return out

tpl_chip = {"esp32c3": {f.split("/")[0] for f in tpl.get("features", {}).get("esp32c3", [])}}
ok = True
for key in ("package", "bin", "profile"):
    if gen.get(key) != tpl.get(key):
        print(f"DRIFT      Cargo.toml [{key}]: {gen.get(key)!r} != {tpl.get(key)!r}"); ok = False
g, t = deps(gen, {}), deps(tpl, tpl_chip)
if g != t:
    for n in sorted(set(g) | set(t)):
        if g.get(n) != t.get(n):
            print(f"DRIFT      Cargo.toml dependency {n}: generated {g.get(n)} template {t.get(n)}")
    ok = False
feats = tpl.get("features", {})
if feats.get("default") != ["esp32c3"] or "esp32c6" not in feats:
    print("DRIFT      Cargo.toml overlay: need default = [\"esp32c3\"] and an esp32c6 feature"); ok = False
print("deps       Cargo.toml (same package, bin, profiles, dependency set)" if ok else "")
sys.exit(0 if ok else 1)
PY

[ "$status" = 0 ] && echo "OK: scaffolding matches esp-generate $ESP_GENERATE_VERSION" \
                 || echo "FAIL: scaffolding drifted (see above)"
exit "$status"
