"""Cross-site request and DNS-rebinding guard for state-changing routes.

The backend runs compilers (arduino-cli, ESP-IDF, cargo with the project's
build.rs) on behalf of whoever reaches it. Binding the port to 127.0.0.1
keeps other machines out, but not a web page open in the user's browser:

* CSRF. `fetch(url, {method: 'POST', mode: 'no-cors', body: blob})` with an
  untyped Blob sends no Content-Type, so there is no CORS preflight, and
  FastAPI parses a body without Content-Type as JSON. CORS only hides the
  response; the request still runs. Defence: refuse a cross-site `Origin`
  (or `Referer` when there is no `Origin`), and require
  `Content-Type: application/json` on JSON routes, which a no-preflight
  request cannot send.
* DNS rebinding. A hostile domain re-resolved to 127.0.0.1 is same-origin
  for the browser, so Origin checks pass; but its requests carry the
  attacker's name in `Host`. Defence: only serve allowed host names.

Requests without `Origin` and `Referer` (curl, the MCP server's internal
calls to 127.0.0.1:8001, httpx) are let through: browsers always send
`Origin` on a cross-origin POST, so the absence of both means no browser
page is driving the request.

Allowed host names: localhost, 127.0.0.1, ::1, any `*.localhost` (browsers
resolve those to loopback themselves, so they cannot be rebound), the host
of FRONTEND_URL, and `VELXIO_ALLOWED_HOSTS` (comma-separated; `*` turns the
host check off, for a deployment behind a proxy that rewrites Host).

Allowed origins: the same origin as the request's Host (that covers the
nginx-served app on whatever port it is published on), the Vite dev
servers (localhost / 127.0.0.1 ports 5173-5175), the Tauri desktop
origins, FRONTEND_URL, and `VELXIO_ALLOWED_ORIGINS` (comma-separated).
"""

from __future__ import annotations

import logging
import os
from typing import Mapping, Optional
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request

from app.core.config import settings

logger = logging.getLogger(__name__)

_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

_DEFAULT_ORIGINS = frozenset(
    [f"http://{h}:{p}" for h in ("localhost", "127.0.0.1") for p in (5173, 5174, 5175)]
    + ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]
)

_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443}


def _env_list(name: str) -> list[str]:
    return [p.strip() for p in os.environ.get(name, "").split(",") if p.strip()]


def split_host(value: str) -> tuple[str, Optional[int]]:
    """'Example.com:8080' -> ('example.com', 8080); '[::1]:80' -> ('::1', 80)."""
    v = (value or "").strip().lower()
    if v.startswith("["):
        end = v.find("]")
        if end < 0:
            return "", None
        host, rest = v[1:end], v[end + 1:]
        port_s = rest[1:] if rest.startswith(":") else ""
    elif v.count(":") == 1:
        host, port_s = v.split(":", 1)
    else:
        host, port_s = v, ""
    if port_s:
        if not port_s.isdigit():
            return "", None
        return host.rstrip("."), int(port_s)
    return host.rstrip("."), None


def normalize_origin(value: str) -> Optional[str]:
    """'HTTP://LocalHost:80' -> 'http://localhost'; None when unparseable."""
    try:
        parts = urlsplit((value or "").strip())
    except ValueError:
        return None
    scheme = (parts.scheme or "").lower()
    if not scheme or not parts.netloc:
        return None
    host, port = split_host(parts.netloc.rsplit("@", 1)[-1])
    if not host:
        return None
    if port is not None and _DEFAULT_PORTS.get(scheme) == port:
        port = None
    shown = f"[{host}]" if ":" in host else host
    return f"{scheme}://{shown}" + (f":{port}" if port is not None else "")


def _frontend_url() -> str:
    return getattr(settings, "FRONTEND_URL", "") or ""


def allowed_host_names() -> Optional[frozenset[str]]:
    """The allowed Host names, or None when the host check is off (`*`)."""
    extra = _env_list("VELXIO_ALLOWED_HOSTS")
    if "*" in extra:
        return None
    names = set(_LOOPBACK_HOSTS)
    fe = normalize_origin(_frontend_url())
    if fe:
        names.add(split_host(urlsplit(fe).netloc)[0])
    names.update(split_host(h)[0] for h in extra)
    names.discard("")
    return frozenset(names)


def allowed_origins() -> frozenset[str]:
    out = set(_DEFAULT_ORIGINS)
    for raw in [_frontend_url(), *_env_list("VELXIO_ALLOWED_ORIGINS")]:
        n = normalize_origin(raw)
        if n:
            out.add(n)
    return frozenset(out)


def host_is_allowed(host_header: Optional[str]) -> bool:
    names = allowed_host_names()
    if names is None:
        return True
    host, _port = split_host(host_header or "")
    if not host:
        return False
    return host in names or host.endswith(".localhost")


def _same_origin(origin: str, host_header: str) -> bool:
    """`origin` is the origin served at this Host (host and port agree).

    The scheme is not compared: TLS is often terminated in front of us, so
    the browser's https origin reaches the backend as plain http. Default
    ports are dropped from the origin, matching a Host header without one.
    """
    o_host, o_port = split_host(urlsplit(origin).netloc)
    h_host, h_port = split_host(host_header)
    return bool(o_host) and o_host == h_host and o_port == h_port


def check_request(headers: Mapping[str, str]) -> Optional[str]:
    """None when the request may proceed, else the reason it may not.

    `headers` is case-insensitive (Starlette Headers) or lower-case keys.
    """
    host_header = headers.get("host") or ""
    if not host_is_allowed(host_header):
        return f"host {host_header!r} is not allowed"

    raw_origin = headers.get("origin")
    source = "origin"
    if raw_origin is None:
        referer = headers.get("referer")
        if not referer:
            return None  # not driven by a browser page (curl, MCP, httpx)
        raw_origin, source = referer, "referer"
    if raw_origin.strip().lower() == "null":
        return "an opaque (null) origin is not allowed"
    origin = normalize_origin(raw_origin)
    if origin is None:
        return f"unreadable {source}"
    if origin in allowed_origins():
        return None
    if host_header and _same_origin(origin, host_header):
        return None
    return f"{source} {origin!r} is not allowed"


async def require_trusted_request(request: Request) -> None:
    """FastAPI dependency: refuse cross-site and rebound-host requests (403)."""
    reason = check_request(request.headers)
    if reason:
        logger.warning("refused %s %s: %s", request.method, request.url.path, reason)
        raise HTTPException(status_code=403, detail=f"Request refused: {reason}")


async def require_json(request: Request) -> None:
    """FastAPI dependency: JSON bodies must say so (415 otherwise).

    A request a browser sends without a CORS preflight can only carry
    text/plain, form or multipart content types, so this alone stops a
    cross-site page from posting a JSON body.
    """
    ct = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if ct == "application/json" or (ct.startswith("application/") and ct.endswith("+json")):
        return
    raise HTTPException(
        status_code=415,
        detail="Content-Type must be application/json",
    )


# Route `dependencies=` lists. JSON_WRITE for routes that take a JSON body
# and change state or run a tool; TRUSTED for the rest (multipart uploads,
# reads of job results a rebound page could otherwise collect).
JSON_WRITE = [Depends(require_trusted_request), Depends(require_json)]
TRUSTED = [Depends(require_trusted_request)]
