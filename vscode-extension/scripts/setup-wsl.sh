#!/usr/bin/env bash
# Velxio backend provisioning for WSL2 (Ubuntu 22.04 or 24.04), the no-Docker
# equivalent of Dockerfile.standalone + docker/entrypoint.sh.
#
# Everything is installed per-user under $VELXIO_HOME (default ~/.velxio) on
# the WSL filesystem; the backend SOURCE stays wherever it is (usually the
# Windows checkout under /mnt/<drive>/...) and is only read.
#
#   bash setup-wsl.sh <backend-dir> [phase ...]
#
# Phases (default: all, in this order):
#   apt      check the Ubuntu packages the image installs; install them with
#            sudo only when sudo needs no password, otherwise print the command
#   python   pick the interpreter (system python3 with venv, else uv-managed 3.12)
#   backend  $VELXIO_HOME/venv with backend/requirements.txt
#   arduino  arduino-cli + board URLs + arduino:avr, rp2040:rp2040, ATTinyCore
#   rust     rustup 1.29.3 (sha256-checked), Rust 1.99.1, riscv32imc/imac
#            targets, rust-src, espflash 4.7.0 (sha256-checked)
#   idf      ESP-IDF v5.5.4 (esp32,esp32s3,esp32c3,esp32c6) + arduino-esp32
#            3.3.10 + mkspiffs 0.2.3 + ldgen cache, as in the image
#   qemu     copy libqemu-*.so + ROMs from <checkout>/prebuilt/qemu if it has
#            them, then list the ones $VELXIO_HOME/qemu still lacks
#   env      write $VELXIO_HOME/env.sh (sourced by run-backend-wsl.sh)
#
# Opt-in (not in the default list, about +750 MB):
#   xtensa   Espressif's "esp" Rust toolchain 1.97.0.0 (sha256-checked, as
#            the image installs it) for Rust on the ESP32-S3; it links with
#            the IDF Xtensa GCC from the idf phase. Run "xtensa env".
#
# Re-running is safe: finished steps are skipped.

set -euo pipefail

BACKEND_DIR="${1:?usage: setup-wsl.sh <backend-dir> [phase ...]}"
shift || true
BACKEND_DIR="$(cd "$BACKEND_DIR" && pwd)"
[ -f "$BACKEND_DIR/app/main.py" ] || { echo "ERROR: $BACKEND_DIR/app/main.py not found" >&2; exit 1; }
CHECKOUT_DIR="$(dirname "$BACKEND_DIR")"

VX="${VELXIO_HOME:-$HOME/.velxio}"
mkdir -p "$VX/bin"
export PATH="$VX/bin:$PATH"

# Versions pinned by Dockerfile.standalone.
IDF_VERSION=v5.5.4
ARDUINO_ESP32_VERSION=3.3.10
RUSTUP_VERSION=1.29.3
RUSTUP_INIT_SHA256_AMD64=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55
RUST_TOOLCHAIN=1.99.1
ESPFLASH_VERSION=4.7.0
ESPFLASH_SHA256_AMD64=a9bf20c76ab42d0d4330bbc33707c4424d5541f5129149d889dbfa8dab476910
ESP_RUST_VERSION=1.97.0.0
ESP_RUST_SHA256_AMD64=a99bfee69221e9ff6d86388f6811ee688cd405e6a0400a3cd1784e8d463e9d99
ESP_RUST_SRC_SHA256=568d688b9f8f332ec4d04657544fad23e99ce11e9e6cf5835979e68a28c68b73
ATTINYCORE_VERSION=1.4.1

log() { printf '\n\033[36m[velxio-setup] %s\033[0m\n' "$*"; }
warn() { printf '\033[33m[velxio-setup] WARNING: %s\033[0m\n' "$*" >&2; }

[ "$(dpkg --print-architecture)" = amd64 ] || { echo "ERROR: only amd64 is supported" >&2; exit 1; }

# ── apt ──────────────────────────────────────────────────────────────────────
APT_PACKAGES=(
  # build tools the image uses (IDF, Rust build scripts, ccache)
  git wget curl ca-certificates flex bison gperf cmake ninja-build ccache
  gcc libc6-dev libffi-dev libssl-dev libusb-1.0-0 unzip xz-utils
  python3 python3-pip python3-venv
  # runtime deps of libqemu-xtensa.so / libqemu-riscv32.so
  libglib2.0-0 libgcrypt20 libslirp0 libpixman-1-0 libfdt1
)
phase_apt() {
  log "apt: checking ${#APT_PACKAGES[@]} packages"
  local missing=()
  # Ubuntu 24.04 renamed some of them, such as libglib2.0-0 to libglib2.0-0t64.
  for p in "${APT_PACKAGES[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || dpkg -s "${p}t64" >/dev/null 2>&1 || missing+=("$p"); done
  if [ ${#missing[@]} -eq 0 ]; then echo "all present"; return; fi
  echo "missing: ${missing[*]}"
  if sudo -n true 2>/dev/null; then
    sudo apt-get update && sudo apt-get install -y --no-install-recommends "${missing[@]}"
  else
    warn "sudo needs a password, so nothing was installed. Run this yourself in Ubuntu:"
    echo
    echo "    sudo apt-get update && sudo apt-get install -y --no-install-recommends ${missing[*]}"
    echo
    for p in libglib2.0-0 libgcrypt20 libslirp0 libpixman-1-0 libfdt1 git curl cmake gcc; do
      if printf '%s\n' "${missing[@]}" | grep -qx "$p"; then
        echo "ERROR: $p is required; install it and re-run." >&2; exit 2
      fi
    done
    warn "continuing without them (optional: python3-venv is replaced by a uv-managed Python, ccache/gperf/unzip are not needed)"
  fi
}

# ── python ───────────────────────────────────────────────────────────────────
PY=""
phase_python() {
  if [ -x "$VX/python/bin/python3" ]; then PY="$VX/python/bin/python3"; fi
  if [ -z "$PY" ] && python3 -c 'import ensurepip, venv' 2>/dev/null; then PY="$(command -v python3)"; fi
  if [ -z "$PY" ]; then
    log "python: system python3 has no venv/ensurepip (python3-venv not installed); using a uv-managed CPython 3.12 (the image's version)"
    if [ ! -x "$VX/bin/uv" ]; then
      curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$VX/bin" UV_NO_MODIFY_PATH=1 INSTALLER_NO_MODIFY_PATH=1 sh
    fi
    UV_PYTHON_INSTALL_DIR="$VX/uv-python" "$VX/bin/uv" python install 3.12
    local found
    found="$(UV_PYTHON_INSTALL_DIR="$VX/uv-python" "$VX/bin/uv" python find 3.12)"
    # A stable path the other phases and env.sh can rely on.
    rm -rf "$VX/python"; mkdir -p "$VX/python/bin"
    ln -sf "$found" "$VX/python/bin/python3"
    ln -sf "$found" "$VX/python/bin/python"
    PY="$VX/python/bin/python3"
  fi
  echo "python: $PY ($("$PY" --version))"
}

# ── backend venv ─────────────────────────────────────────────────────────────
phase_backend() {
  [ -n "$PY" ] || phase_python
  if [ ! -x "$VX/venv/bin/python" ]; then
    log "backend: creating $VX/venv"
    "$PY" -m venv "$VX/venv"
  fi
  log "backend: pip install -r $BACKEND_DIR/requirements.txt"
  "$VX/venv/bin/python" -m pip install --quiet --upgrade pip
  "$VX/venv/bin/python" -m pip install --quiet -r "$BACKEND_DIR/requirements.txt" packaging
  if [ -f "$VX/esp-idf-v5/tools/requirements/requirements.core.txt" ]; then
    # "System-python IDF deps" step of the image.
    "$VX/venv/bin/python" -m pip install --quiet -r "$VX/esp-idf-v5/tools/requirements/requirements.core.txt"
  fi
}

# ── arduino-cli ──────────────────────────────────────────────────────────────
phase_arduino() {
  if [ ! -x "$VX/bin/arduino-cli" ]; then
    log "arduino: installing arduino-cli (official install.sh) into $VX/bin"
    curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | BINDIR="$VX/bin" sh
  fi
  arduino-cli version
  local cfg="$HOME/.arduino15/arduino-cli.yaml"
  if [ ! -f "$cfg" ]; then
    arduino-cli config init
  fi
  for url in \
    https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json \
    https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json \
    http://drazzy.com/package_drazzy.com_index.json; do
    grep -qF "$url" "$cfg" 2>/dev/null || arduino-cli config add board_manager.additional_urls "$url"
  done
  # Vendored index seeds (issue #254), as the entrypoint does.
  for seed in "$BACKEND_DIR"/board-indexes/package_*.json; do
    [ -f "$seed" ] || continue
    [ -f "$HOME/.arduino15/$(basename "$seed")" ] || cp "$seed" "$HOME/.arduino15/"
  done
  log "arduino: cores"
  arduino-cli core update-index || warn "update-index reported errors (an index host may be down)"
  arduino-cli core install arduino:avr
  arduino-cli core install rp2040:rp2040
  arduino-cli core install "ATTinyCore:avr@$ATTINYCORE_VERSION" || warn "ATTinyCore install failed (ATtiny85 compiles only)"
  arduino-cli core list
}

# ── Rust (esp-hal lane) ──────────────────────────────────────────────────────
phase_rust() {
  export RUSTUP_HOME="$VX/rust/rustup" CARGO_HOME="$VX/rust/cargo"
  if [ ! -x "$CARGO_HOME/bin/rustup" ]; then
    log "rust: rustup-init $RUSTUP_VERSION"
    local tmp; tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/rustup-init" \
      "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init"
    echo "${RUSTUP_INIT_SHA256_AMD64}  $tmp/rustup-init" | sha256sum -c -
    chmod +x "$tmp/rustup-init"
    "$tmp/rustup-init" -y --no-modify-path --profile minimal --default-toolchain "$RUST_TOOLCHAIN"
    rm -rf "$tmp"
  fi
  log "rust: toolchain $RUST_TOOLCHAIN, targets, rust-src"
  "$CARGO_HOME/bin/rustup" toolchain install "$RUST_TOOLCHAIN" --profile minimal
  "$CARGO_HOME/bin/rustup" target add --toolchain "$RUST_TOOLCHAIN" \
    riscv32imc-unknown-none-elf riscv32imac-unknown-none-elf
  # rust-template/rust-toolchain.toml lists rust-src; install it now so the
  # first build does not stop to download it.
  "$CARGO_HOME/bin/rustup" component add --toolchain "$RUST_TOOLCHAIN" rust-src
  if ! "$CARGO_HOME/bin/espflash" --version 2>/dev/null | grep -qF "$ESPFLASH_VERSION"; then
    log "rust: espflash $ESPFLASH_VERSION"
    local tmp; tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/espflash.zip" \
      "https://github.com/esp-rs/espflash/releases/download/v${ESPFLASH_VERSION}/espflash-x86_64-unknown-linux-musl.zip"
    echo "${ESPFLASH_SHA256_AMD64}  $tmp/espflash.zip" | sha256sum -c -
    # python's zipfile instead of unzip, which Ubuntu does not ship by default
    python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$tmp/espflash.zip" "$tmp/x"
    install -m 0755 "$(find "$tmp/x" -type f -name espflash | head -n1)" "$CARGO_HOME/bin/espflash"
    rm -rf "$tmp"
  fi
  "$CARGO_HOME/bin/cargo" "+$RUST_TOOLCHAIN" --version
  "$CARGO_HOME/bin/espflash" --version
  mkdir -p "$VX/cargo-cache" "$VX/build"
}

# ── Rust for Xtensa (ESP32-S3), opt-in ───────────────────────────────────────
phase_xtensa() {
  export RUSTUP_HOME="$VX/rust/rustup"
  local dest="$RUSTUP_HOME/toolchains/esp"
  if "$dest/bin/rustc" --version 2>/dev/null | grep -qF "${ESP_RUST_VERSION%.*}"; then
    log "xtensa: esp toolchain $ESP_RUST_VERSION already installed"
  else
    log "xtensa: esp toolchain $ESP_RUST_VERSION -> $dest"
    local tmp; tmp="$(mktemp -d)"
    local base="https://github.com/esp-rs/rust-build/releases/download/v${ESP_RUST_VERSION}"
    local host=x86_64-unknown-linux-gnu
    curl -fsSL -o "$tmp/rust.tar.xz" "$base/rust-${ESP_RUST_VERSION}-${host}.tar.xz"
    echo "${ESP_RUST_SHA256_AMD64}  $tmp/rust.tar.xz" | sha256sum -c -
    curl -fsSL -o "$tmp/src.tar.xz" "$base/rust-src-${ESP_RUST_VERSION}.tar.xz"
    echo "${ESP_RUST_SRC_SHA256}  $tmp/src.tar.xz" | sha256sum -c -
    # The tarballs unpack to rust-nightly-<host>/ and rust-src-nightly/.
    mkdir -p "$tmp/r" "$tmp/s"
    tar xJf "$tmp/rust.tar.xz" -C "$tmp/r"
    tar xJf "$tmp/src.tar.xz" -C "$tmp/s"
    rm -rf "$dest"; mkdir -p "$dest"
    "$tmp"/r/*/install.sh --destdir="$dest" --prefix='' \
      --without=rust-docs-json-preview,rust-docs --disable-ldconfig > /dev/null
    "$tmp"/s/*/install.sh --destdir="$dest" --prefix='' --disable-ldconfig > /dev/null
    rm -rf "$tmp"
  fi
  "$dest/bin/rustc" --version
  ls -d "$VX"/espressif/tools/xtensa-esp-elf/*/xtensa-esp-elf/bin 2>/dev/null \
    || warn "no IDF Xtensa GCC under $VX/espressif yet: run the idf phase, then env"
}

# ── ESP-IDF + arduino-esp32 ──────────────────────────────────────────────────
phase_idf() {
  [ -n "$PY" ] || phase_python
  export IDF_TOOLS_PATH="$VX/espressif"
  # IDF's install.sh and idf_tools.py use `python3` from PATH.
  export PATH="$(dirname "$PY"):$PATH"
  if [ ! -f "$VX/esp-idf-v5/tools/idf.py" ]; then
    log "idf: cloning ESP-IDF $IDF_VERSION (recursive, shallow)"
    rm -rf "$VX/esp-idf-v5"
    git clone -b "$IDF_VERSION" --recursive --depth=1 --shallow-submodules \
      https://github.com/espressif/esp-idf.git "$VX/esp-idf-v5"
  fi
  log "idf: install.sh esp32,esp32s3,esp32c3,esp32c6 (IDF_TOOLS_PATH=$IDF_TOOLS_PATH)"
  (cd "$VX/esp-idf-v5" && ./install.sh esp32,esp32s3,esp32c3,esp32c6)
  # Same fix as the image: v5.5.4 cmake wants component-manager interface 4,
  # its requirements pin the 2.x line that tops out at 3.
  local idfpy
  idfpy="$(ls -d "$IDF_TOOLS_PATH"/python_env/idf5.5_*_env 2>/dev/null | sort -r | head -n1)"
  if [ -n "$idfpy" ]; then
    "$idfpy/bin/pip" install --quiet "idf-component-manager>=3.1,<4"
    sed -i 's/^idf-component-manager.*/idf-component-manager>=2.2,<4/' \
      "$IDF_TOOLS_PATH"/espidf.constraints.v5.5.txt \
      "$VX/esp-idf-v5/tools/requirements/requirements.core.txt" 2>/dev/null || true
  else
    warn "no IDF python env found under $IDF_TOOLS_PATH/python_env"
  fi
  # Memoized ldgen (the image's 15 s-per-build fix).
  local ldgen="$VX/esp-idf-v5/tools/ldgen/ldgen.py"
  if [ -f "$BACKEND_DIR/scripts/ldgen_cache.py" ] && [ ! -f "$VX/esp-idf-v5/tools/ldgen/ldgen_upstream.py" ]; then
    mv "$ldgen" "$VX/esp-idf-v5/tools/ldgen/ldgen_upstream.py"
    cp "$BACKEND_DIR/scripts/ldgen_cache.py" "$ldgen"
    chmod +x "$ldgen"
  fi
  if [ ! -f "$VX/arduino-esp32-3/package.json" ]; then
    log "idf: cloning arduino-esp32 $ARDUINO_ESP32_VERSION"
    rm -rf "$VX/arduino-esp32-3"
    git clone --branch "$ARDUINO_ESP32_VERSION" --depth=1 --recursive --shallow-submodules \
      https://github.com/espressif/arduino-esp32.git "$VX/arduino-esp32-3"
  fi
  local mk="$IDF_TOOLS_PATH/tools/mkspiffs/0.2.3/mkspiffs/mkspiffs"
  if [ ! -x "$mk" ]; then
    log "idf: mkspiffs 0.2.3"
    mkdir -p "$(dirname "$mk")"
    wget -qO /tmp/mkspiffs.tgz \
      https://github.com/igrr/mkspiffs/releases/download/0.2.3/mkspiffs-0.2.3-arduino-esp32-linux64.tar.gz
    tar -xOzf /tmp/mkspiffs.tgz mkspiffs-0.2.3-arduino-esp32-linux64/mkspiffs > "$mk"
    chmod +x "$mk"; rm -f /tmp/mkspiffs.tgz
  fi
  "$mk" --version
  mkdir -p "$VX/build" "$VX/ccache"
}

# ── QEMU libraries ───────────────────────────────────────────────────────────
phase_qemu() {
  local src="$CHECKOUT_DIR/prebuilt/qemu"
  log "qemu: libraries and ROMs in $VX/qemu"
  mkdir -p "$VX/qemu"
  local f
  for f in "$src"/libqemu-*.so "$src"/*.bin; do
    [ ! -f "$f" ] || cp -u "$f" "$VX/qemu/"
  done
  ls -l "$VX/qemu"
  local missing=()
  for f in libqemu-xtensa.so esp32-v3-rom.bin esp32-v3-rom-app.bin esp32s3_rev0_rom.bin \
           libqemu-riscv32.so esp32c3-rom.bin esp32c6-rom.bin; do
    [ -f "$VX/qemu/$f" ] || missing+=("$f")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    warn "ESP32 boards will not simulate until these files are in $VX/qemu:"
    printf '    %s\n' "${missing[@]}" >&2
    warn "Where to get them: https://github.com/jmatthess/velxio/blob/master/vscode-extension/README.md#qemu-files-for-esp32"
  fi
  # Every shared library the emulator needs must resolve.
  for so in "$VX"/qemu/libqemu-*.so; do
    [ -f "$so" ] || continue
    if ldd "$so" | grep -q 'not found'; then
      warn "$so has unresolved libraries:"; ldd "$so" | grep 'not found'
    fi
  done
}

# ── env.sh ───────────────────────────────────────────────────────────────────
phase_env() {
  log "env: writing $VX/env.sh"
  cat > "$VX/env.sh" <<EOF
# Generated by setup-wsl.sh — the image's ENV lines, relocated under $VX.
export VELXIO_HOME="$VX"
export PATH="$VX/bin:$VX/venv/bin:\$PATH"
# arduino-cli (cores in ~/.arduino15, libraries in ~/Arduino)
export ARDUINO_CLI_BIN="$VX/bin/arduino-cli"
# ESP32 emulation (worker passes -L dirname(lib) for the ROMs)
export QEMU_ESP32_LIB="$VX/qemu/libqemu-xtensa.so"
export QEMU_RISCV32_LIB="$VX/qemu/libqemu-riscv32.so"
# ESP-IDF 5.5.4 + arduino-esp32 3.3.10 (espidf_compiler discovery)
export IDF_PATH="$VX/esp-idf-v5"
export IDF5_PATH="$VX/esp-idf-v5"
export IDF_TOOLS_PATH="$VX/espressif"
export ARDUINO_ESP32_PATH="$VX/arduino-esp32-3"
export ARDUINO_ESP32_5_PATH="$VX/arduino-esp32-3"
export ARDUINO_ESP32_V3_PATH="$VX/arduino-esp32-3"
export VELXIO_BUILD_ROOT="$VX/build"
export VELXIO_ARTIFACT_CACHE="$VX/build/artifacts"
export VELXIO_LIBCACHE_DIR="$VX/libcache"
export CCACHE_DIR="$VX/ccache"
export CCACHE_BASEDIR="$VX/build"
export CCACHE_NOHASHDIR=1
export CCACHE_MAXSIZE=20G
export CCACHE_COMPRESS=1
export CCACHE_COMPRESSLEVEL=6
if command -v ccache >/dev/null 2>&1; then export IDF_CCACHE_ENABLE=1; else export IDF_CCACHE_ENABLE=0; fi
# Rust (esp-hal) lane; runs as this user (no build user outside the image)
export VELXIO_RUST_ENABLE=1
export RUSTUP_HOME="$VX/rust/rustup"
export VELXIO_CARGO_BIN="$VX/rust/cargo/bin"
export VELXIO_CARGO_HOME="$VX/cargo-cache"
export VELXIO_RUST_BUILD_ROOT="$VX/build"
EOF
  # Rust on the ESP32-S3 links with the IDF Xtensa GCC (rust_compiler.py
  # _xtensa_gcc_bin); the image keeps it at /opt/xtensa-esp-elf.
  local xgcc
  xgcc="$(ls -d "$VX"/espressif/tools/xtensa-esp-elf/*/xtensa-esp-elf/bin 2>/dev/null | tail -n1 || true)"
  if [ -n "$xgcc" ]; then
    echo "export VELXIO_XTENSA_GCC_BIN=\"$xgcc\"" >> "$VX/env.sh"
  fi
  mkdir -p "$VX/build/artifacts" "$VX/libcache" "$VX/ccache" "$VX/cargo-cache"
  # espidf_compiler._find_arduino_libraries_dir() probes ~/Arduino/libraries
  # first and /root/Arduino/libraries next; as a non-root user that second
  # stat raises PermissionError and fails every ESP32 build. Having the first
  # candidate present (arduino-cli's own default sketchbook) avoids it.
  mkdir -p "$HOME/Arduino/libraries"
  cat "$VX/env.sh"
}

PHASES=("$@")
[ ${#PHASES[@]} -gt 0 ] || PHASES=(apt python backend arduino rust idf qemu env)
for ph in "${PHASES[@]}"; do
  case "$ph" in
    apt|python|backend|arduino|rust|xtensa|idf|qemu|env) "phase_$ph" ;;
    *) echo "unknown phase: $ph" >&2; exit 1 ;;
  esac
done
# The IDF python requirements go into the backend venv once both exist.
if printf '%s\n' "${PHASES[@]}" | grep -qx idf && [ -x "$VX/venv/bin/python" ] \
   && ! printf '%s\n' "${PHASES[@]}" | grep -qx backend; then
  "$VX/venv/bin/python" -m pip install --quiet -r "$VX/esp-idf-v5/tools/requirements/requirements.core.txt"
fi
log "done: ${PHASES[*]}"
