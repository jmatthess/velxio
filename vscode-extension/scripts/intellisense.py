#!/usr/bin/env python3
"""Real compile flags for VS Code IntelliSense, computed where the toolchains
live (WSL, ~/.velxio). Prints one JSON object on stdout:

  {
    "compiler": "/path/to/gcc", "language": "c++",
    "includes": [...],            # -I / -isystem / -iquote dirs, in order
    "implicitIncludes": [...],    # the compiler's built-in search dirs
    "defines": ["NAME=VALUE", ...],  # -D from the real command
    "builtinDefines": [...],      # the compiler's predefined macros for these flags
    "forcedIncludes": [...],      # -include files (plus Arduino.h for sketches)
    "std": "gnu++2b", "target": "esp32c6" | "avr" | ..., "source": "<compile_commands.json>",
    "args": [...]                 # the full argument list of the sketch's entry
  }

Usage:
  intellisense.py arduino-cli --fqbn F --sketch-dir D    (AVR, RP2040, ...)
  intellisense.py idf --target esp32c6                   (ESP32 family: the
        backend's own ESP-IDF build of the sketch; same flags as the compile)
"""
import argparse
import glob
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys

VX = os.environ.get("VELXIO_HOME", os.path.expanduser("~/.velxio"))
SOURCE_EXTS = (".ino", ".pde", ".h", ".hpp", ".hh", ".c", ".cpp", ".cc", ".cxx", ".S")


def fail(msg, code=1):
    print(json.dumps({"error": msg}))
    sys.exit(code)


def entry_args(entry):
    if "arguments" in entry:
        return list(entry["arguments"])
    return shlex.split(entry["command"])


def abspath(p, cwd):
    return os.path.normpath(p if os.path.isabs(p) else os.path.join(cwd, p))


def expand_response_files(args, cwd, depth=0):
    """Inline @file arguments (the RP2040 core keeps its long define and
    include lists in response files)."""
    out = []
    for a in args:
        if a.startswith("@") and depth < 4:
            try:
                with open(abspath(a[1:], cwd)) as fh:
                    out += expand_response_files(shlex.split(fh.read()), cwd, depth + 1)
                continue
            except OSError:
                pass
        out.append(a)
    return out


def parse(args, cwd):
    args = [args[0]] + expand_response_files(args[1:], cwd)
    includes, defines, forced = [], [], []
    std = None
    prefix = ""  # -iprefix, used by -iwithprefix / -iwithprefixbefore
    machine = []  # flags that change the target / predefined macros
    i = 1
    while i < len(args):
        a = args[i]
        nxt = args[i + 1] if i + 1 < len(args) else None
        if a in ("-I", "-isystem", "-iquote", "-idirafter") and nxt and not nxt.startswith("-"):
            includes.append(abspath(nxt, cwd)); i += 2; continue
        if a in ("-iwithprefix", "-iwithprefixbefore") and nxt:
            includes.append(os.path.normpath(prefix + nxt)); i += 2; continue
        if a == "-iprefix" and nxt:
            prefix = nxt; i += 2; continue
        if a.startswith("-iprefix"):
            prefix = a[len("-iprefix"):]
        elif a.startswith("-iwithprefixbefore"):
            includes.append(os.path.normpath(prefix + a[len("-iwithprefixbefore"):]))
        elif a.startswith("-iwithprefix"):
            includes.append(os.path.normpath(prefix + a[len("-iwithprefix"):]))
        elif a.startswith("-I"):
            includes.append(abspath(a[2:], cwd))
        elif a.startswith("-isystem") and len(a) > 8:
            includes.append(abspath(a[8:], cwd))
        elif a.startswith("-iquote") and len(a) > 7:
            includes.append(abspath(a[7:], cwd))
        elif a == "-D" and nxt:
            defines.append(nxt); i += 2; continue
        elif a.startswith("-D"):
            defines.append(a[2:])
        elif a == "-include" and nxt:
            forced.append(abspath(nxt, cwd)); i += 2; continue
        elif a.startswith("-std="):
            std = a[5:]
        elif a.startswith(("-m", "-f")) and not a.startswith(("-fdiagnostics", "-fmacro-prefix-map", "-fdebug-prefix-map", "-ffile-prefix-map")):
            machine.append(a)
        i += 1
    includes = [d for d in includes if os.path.isdir(d)]
    return {"includes": includes, "defines": defines, "forced": forced, "std": std, "machine": machine}

def compiler_probe(compiler, lang, std, machine):
    """Built-in include dirs and predefined macros of `compiler` for these flags."""
    base = [compiler, "-x", lang] + ([f"-std={std}"] if std else []) + machine
    implicit, builtin = [], []
    try:
        p = subprocess.run(base + ["-E", "-v", "-"], input="", capture_output=True, text=True, timeout=60)
        grab = False
        for line in p.stderr.splitlines():
            if line.startswith("#include <...> search starts here"):
                grab = True; continue
            if line.startswith("End of search list"):
                break
            if grab and line.startswith(" "):
                implicit.append(os.path.normpath(line.strip()))
        p = subprocess.run(base + ["-dM", "-E", "-"], input="", capture_output=True, text=True, timeout=60)
        for line in p.stdout.splitlines():
            parts = line.split(None, 2)
            if len(parts) >= 2 and parts[0] == "#define":
                builtin.append(parts[1] + ("=" + parts[2] if len(parts) == 3 else ""))
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"[intellisense] compiler probe failed: {exc}", file=sys.stderr)
    return implicit, builtin


def resolve_compiler(cmd0, env_path):
    if os.path.isabs(cmd0):
        return cmd0
    found = shutil.which(cmd0, path=env_path)
    return found or cmd0


def result_from_entry(entry, source, target, sketch):
    cwd = entry.get("directory", "/")
    args = entry_args(entry)
    p = parse(args, cwd)
    lang = "c++"
    compiler = resolve_compiler(args[0], os.environ.get("PATH", ""))
    implicit, builtin = compiler_probe(compiler, lang, p["std"], p["machine"])
    forced = list(p["forced"])
    if sketch:
        for d in p["includes"]:
            cand = os.path.join(d, "Arduino.h")
            if os.path.isfile(cand):
                forced.insert(0, cand)
                break
    return {
        "compiler": compiler, "language": lang, "includes": p["includes"],
        "implicitIncludes": implicit, "defines": p["defines"], "builtinDefines": builtin,
        "forcedIncludes": forced, "std": p["std"], "target": target, "source": source,
        "args": args,
    }


HEADER_EXTS = (".h", ".hpp", ".hh", ".hxx", ".inc", ".inl", ".tcc", ".def", ".ipp")


def mirror_headers(result, root):
    """Bring every header the include dirs can reach to <root>/<linux path>.

    The Microsoft C/C++ extension on Windows does not read include dirs given
    as \\\\wsl.localhost UNC paths, so it gets a Windows-side mirror instead.
    Only headers are mirrored (the compiler's own include dirs fully: libstdc++
    headers have no extension). Files missing or changed in the mirror go into
    one tarball under <root>, which the extension unpacks with Windows tar:
    one large write across the WSL/Windows boundary instead of thousands.
    """
    changed = []
    total = 0
    seen = set()

    def put(src):
        nonlocal total
        if src.startswith("/mnt/") or src in seen:
            return
        seen.add(src)
        total += 1
        dst = root + src
        try:
            st = os.stat(src)
            dt = os.stat(dst)
            if dt.st_size == st.st_size and int(dt.st_mtime) == int(st.st_mtime):
                return
        except FileNotFoundError:
            pass
        except OSError:
            return
        changed.append(src)

    for d, everything in [(d, False) for d in result["includes"]] + [(d, True) for d in result["implicitIncludes"]]:
        if d.startswith("/mnt/") or not os.path.isdir(d):
            continue
        for dp, dn, fn in os.walk(d):
            dn[:] = [x for x in dn if not x.startswith(".")]
            for f in fn:
                if everything or f.endswith(HEADER_EXTS):
                    put(os.path.join(dp, f))
    # Arduino platform cores reach sibling trees by relative paths (the RP2040
    # core's api/ forwards to ../../../ArduinoCore-API): mirror the headers of
    # each platform root (packages/<p>/hardware/<arch>/<version>) too.
    plat = re.compile(r"^(.*/packages/[^/]+/hardware/[^/]+/[^/]+)/")
    roots = sorted({m.group(1) for d in result["includes"] for m in [plat.match(d + "/")] if m})
    for r in roots:
        for dp, dn, fn in os.walk(r):
            dn[:] = [x for x in dn if not x.startswith(".") and x not in ("docs", "tests", "tools", "system")]
            for f in fn:
                if f.endswith(HEADER_EXTS):
                    put(os.path.join(dp, f))
    for f in result["forcedIncludes"]:
        if os.path.isfile(f):
            put(f)
    result["mirror"] = root
    if changed:
        import tarfile
        os.makedirs(root, exist_ok=True)
        tar_path = os.path.join(root, f".pending-{os.getpid()}.tar")
        with tarfile.open(tar_path, "w", dereference=True) as tf:
            for src in changed:
                tf.add(src, arcname=src.lstrip("/"), recursive=False)
        result["mirrorTar"] = tar_path
    print(f"[intellisense] mirror: {len(changed)} to unpack, {total - len(changed)} up to date in {root}", file=sys.stderr)

def emit(result, ns):
    if getattr(ns, "mirror", None):
        mirror_headers(result, ns.mirror.rstrip("/"))
    print(json.dumps(result))


def cmd_arduino_cli(ns):
    sketch_dir = os.path.abspath(ns.sketch_dir)
    key = hashlib.sha1(f"{ns.fqbn}|{sketch_dir}".encode()).hexdigest()[:12]
    work = os.path.join(VX, "intellisense", key)
    name = "sketch"
    src_dir = os.path.join(work, name)
    shutil.rmtree(src_dir, ignore_errors=True)
    os.makedirs(src_dir)
    # arduino-cli wants <dir>/<dir>.ino; mirror the user's sources under that name.
    inos = sorted(f for f in os.listdir(sketch_dir) if f.endswith((".ino", ".pde")))
    if not inos:
        fail("no .ino sketch in " + sketch_dir)
    for f in os.listdir(sketch_dir):
        if f.endswith(SOURCE_EXTS) and os.path.isfile(os.path.join(sketch_dir, f)):
            dest = f"{name}.ino" if f == inos[0] else f
            shutil.copyfile(os.path.join(sketch_dir, f), os.path.join(src_dir, dest))
    if os.path.isdir(os.path.join(sketch_dir, "src")):
        shutil.copytree(os.path.join(sketch_dir, "src"), os.path.join(src_dir, "src"))
    build = os.path.join(work, "build")
    cli = os.environ.get("ARDUINO_CLI_BIN") or shutil.which("arduino-cli") or "arduino-cli"
    p = subprocess.run(
        [cli, "compile", "--fqbn", ns.fqbn, "--only-compilation-database", "--build-path", build, src_dir],
        capture_output=True, text=True, timeout=600,
    )
    db = os.path.join(build, "compile_commands.json")
    if not os.path.isfile(db):
        fail("arduino-cli produced no compilation database:\n" + (p.stderr or p.stdout)[-3000:])
    with open(db) as fh:
        entries = json.load(fh)
    pick = next((e for e in entries if e.get("file", "").endswith(f"{name}.ino.cpp")), None) or (entries[0] if entries else None)
    if not pick:
        fail("empty compilation database")
    out = result_from_entry(pick, db, ns.fqbn.split(":")[1] if ":" in ns.fqbn else ns.fqbn, sketch=True)
    out["sketchCopy"] = src_dir
    emit(out, ns)


def cmd_idf(ns):
    root = os.environ.get("VELXIO_BUILD_ROOT", os.path.join(VX, "build"))
    dbs = glob.glob(os.path.join(root, ns.target, "v_*", "project", "build", "compile_commands.json"))
    dbs += glob.glob(os.path.join(root, ns.target, "project", "build", "compile_commands.json"))
    if not dbs:
        fail(f"no ESP-IDF build for {ns.target} yet", code=4)
    db = max(dbs, key=os.path.getmtime)
    with open(db) as fh:
        entries = json.load(fh)
    pick = next((e for e in entries if e.get("file", "").endswith("sketch.ino.cpp")), None)
    if pick is None:
        pick = next((e for e in entries if "/main/" in e.get("file", "")), None)
    if pick is None:
        fail("no sketch entry in " + db)
    # The ESP-IDF toolchain is not on PATH outside export.sh: resolve it from IDF_TOOLS_PATH.
    args = entry_args(pick)
    if not os.path.isabs(args[0]):
        tools = os.environ.get("IDF_TOOLS_PATH", os.path.expanduser("~/.espressif"))
        hits = glob.glob(os.path.join(tools, "tools", "*", "*", "*", "bin", args[0]))
        if hits:
            args[0] = sorted(hits)[-1]
            pick = dict(pick, arguments=args)
            pick.pop("command", None)
    emit(result_from_entry(pick, db, ns.target, sketch=True), ns)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("arduino-cli"); a.add_argument("--fqbn", required=True); a.add_argument("--sketch-dir", required=True)
    b = sub.add_parser("idf"); b.add_argument("--target", required=True)
    for p in (a, b):
        p.add_argument("--mirror", help="copy reachable headers under this directory (a Windows path seen from WSL)")
    ns = ap.parse_args()
    {"arduino-cli": cmd_arduino_cli, "idf": cmd_idf}[ns.cmd](ns)


if __name__ == "__main__":
    main()
