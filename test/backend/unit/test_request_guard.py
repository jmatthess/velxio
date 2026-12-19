"""
test_request_guard.py: the CSRF / DNS-rebinding guard on state-changing
routes (backend/app/core/request_guard.py).

The attack it stops: a page in the user's browser posts an untyped Blob to
http://localhost:3080/api/compile/start. That request sends no Content-Type
(no CORS preflight) and FastAPI parses it as JSON, so without the guard a
Rust build with the page's build.rs runs.
"""

from __future__ import annotations

import json
import os
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core import request_guard as rg
from app.core.request_guard import JSON_WRITE, TRUSTED, check_request

BODY = json.dumps({"x": 1})


def _app() -> FastAPI:
    app = FastAPI()

    @app.post("/write", dependencies=JSON_WRITE)
    async def write(payload: dict):
        return {"ok": True, "got": payload}

    @app.post("/upload", dependencies=TRUSTED)
    async def upload():
        return {"ok": True}

    return app


class _EnvMixin:
    def setUp(self):  # noqa: D401
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for k in ("VELXIO_ALLOWED_HOSTS", "VELXIO_ALLOWED_ORIGINS"):
            os.environ.pop(k, None)
        fe = mock.patch.object(rg.settings, "FRONTEND_URL", "http://localhost:5173")
        fe.start()
        self.addCleanup(fe.stop)


class TestHelpers(unittest.TestCase):
    def test_split_host(self):
        self.assertEqual(rg.split_host("LocalHost:3080"), ("localhost", 3080))
        self.assertEqual(rg.split_host("[::1]:8001"), ("::1", 8001))
        self.assertEqual(rg.split_host("[::1]"), ("::1", None))
        self.assertEqual(rg.split_host("example.com."), ("example.com", None))
        self.assertEqual(rg.split_host("host:abc"), ("", None))

    def test_normalize_origin(self):
        self.assertEqual(rg.normalize_origin("HTTP://LocalHost:80"), "http://localhost")
        self.assertEqual(rg.normalize_origin("https://velxio.dev:443/x?y"), "https://velxio.dev")
        self.assertEqual(rg.normalize_origin("http://[::1]:3080"), "http://[::1]:3080")
        self.assertEqual(rg.normalize_origin("tauri://localhost"), "tauri://localhost")
        self.assertIsNone(rg.normalize_origin("garbage"))


class TestCheckRequest(_EnvMixin, unittest.TestCase):
    def test_no_origin_no_referer_is_allowed(self):
        # curl, httpx, the MCP server's calls to 127.0.0.1:8001
        self.assertIsNone(check_request({"host": "127.0.0.1:8001"}))
        self.assertIsNone(check_request({"host": "localhost"}))

    def test_rebound_host_is_refused(self):
        self.assertIn("host", check_request({"host": "evil.example:3080"}))
        self.assertIn("host", check_request({"host": "evil.example"}))
        self.assertIsNotNone(check_request({}))

    def test_cross_site_origin_is_refused(self):
        r = check_request({"host": "localhost:3080", "origin": "https://evil.example"})
        self.assertIn("evil.example", r)

    def test_null_origin_is_refused(self):
        self.assertIsNotNone(check_request({"host": "localhost:3080", "origin": "null"}))

    def test_same_origin_on_the_served_port(self):
        for host in ("localhost:3080", "127.0.0.1:3080", "[::1]:3080"):
            origin = "http://" + host
            self.assertIsNone(check_request({"host": host, "origin": origin}), host)

    def test_other_loopback_port_is_refused(self):
        # Another local dev server is not this app.
        self.assertIsNotNone(
            check_request({"host": "localhost:3080", "origin": "http://localhost:8080"}))

    def test_vite_dev_ports(self):
        # vite proxies with changeOrigin, so Host is the backend's own.
        for port in (5173, 5174, 5175):
            for h in ("localhost", "127.0.0.1"):
                self.assertIsNone(check_request(
                    {"host": "127.0.0.1:8001", "origin": f"http://{h}:{port}"}))

    def test_tauri_origins(self):
        for o in ("tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"):
            self.assertIsNone(check_request({"host": "127.0.0.1:8001", "origin": o}))

    def test_referer_is_used_without_origin(self):
        self.assertIsNone(check_request(
            {"host": "localhost:3080", "referer": "http://localhost:3080/editor"}))
        self.assertIn("referer", check_request(
            {"host": "localhost:3080", "referer": "https://evil.example/page"}))

    def test_frontend_url_host_and_origin(self):
        with mock.patch.object(rg.settings, "FRONTEND_URL", "https://velxio.dev"):
            self.assertIsNone(check_request({"host": "velxio.dev", "origin": "https://velxio.dev"}))
            # TLS terminated in front: the backend sees plain http, same host
            self.assertIsNone(check_request({"host": "velxio.dev", "origin": "http://velxio.dev"}))
            self.assertIsNotNone(check_request({"host": "velxio.dev", "origin": "https://evil.example"}))

    def test_env_allow_lists(self):
        os.environ["VELXIO_ALLOWED_HOSTS"] = "velxio.lan"
        os.environ["VELXIO_ALLOWED_ORIGINS"] = "http://ide.lan:8080"
        self.assertIsNone(check_request({"host": "velxio.lan:3080", "origin": "http://velxio.lan:3080"}))
        self.assertIsNone(check_request({"host": "velxio.lan:3080", "origin": "http://ide.lan:8080"}))
        os.environ["VELXIO_ALLOWED_HOSTS"] = "*"
        self.assertIsNone(check_request({"host": "anything.example"}))

    def test_dot_localhost_names(self):
        self.assertIsNone(check_request({"host": "velxio.localhost:3080"}))


class TestRoutes(_EnvMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.client = TestClient(_app(), base_url="http://localhost:3080")

    def test_the_reported_attack_is_refused(self):
        # no Content-Type, hostile Origin: exactly the confirmed exploit
        r = self.client.post("/write", content=BODY,
                             headers={"origin": "https://evil.example"})
        self.assertEqual(r.status_code, 403)

    def test_missing_content_type_is_refused_even_same_origin(self):
        r = self.client.post("/write", content=BODY)
        self.assertEqual(r.status_code, 415)
        r = self.client.post("/write", content=BODY, headers={"content-type": "text/plain"})
        self.assertEqual(r.status_code, 415)

    def test_app_request_passes(self):
        r = self.client.post("/write", content=BODY, headers={
            "content-type": "application/json; charset=utf-8",
            "origin": "http://localhost:3080"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["got"], {"x": 1})

    def test_internal_mcp_style_request_passes(self):
        c = TestClient(_app(), base_url="http://127.0.0.1:8001")
        r = c.post("/write", json={"x": 1})
        self.assertEqual(r.status_code, 200, r.text)

    def test_rebound_host_is_refused(self):
        c = TestClient(_app(), base_url="http://evil.example:3080")
        r = c.post("/write", json={"x": 1})
        self.assertEqual(r.status_code, 403)

    def test_multipart_route_checks_origin_only(self):
        files = {"program": ("a.bin", b"\x00", "application/octet-stream")}
        try:
            import multipart  # noqa: F401  (python-multipart)
        except ImportError:
            self.skipTest("python-multipart not installed")
        self.assertEqual(self.client.post("/upload", files=files).status_code, 200)
        self.assertEqual(self.client.post(
            "/upload", files=files, headers={"origin": "https://evil.example"}).status_code, 403)


class TestRealRoutesAreGuarded(unittest.TestCase):
    """Every state-changing OSS route carries the guard."""

    def _deps(self, router, path, method):
        for r in router.routes:
            if getattr(r, "path", None) == path and method in getattr(r, "methods", ()):
                return {d.call for d in r.dependant.dependencies}
        self.fail(f"no route {method} {path}")

    def test_compile_routes(self):
        from app.api.routes import compile as compile_routes
        for path in ("/", "/start", "/elf-to-image", "/ensure-core"):
            deps = self._deps(compile_routes.router, path, "POST")
            self.assertIn(rg.require_trusted_request, deps, path)
            self.assertIn(rg.require_json, deps, path)
        self.assertIn(rg.require_trusted_request,
                      self._deps(compile_routes.router, "/status/{job_id}", "GET"))

    def test_other_tool_routes(self):
        from app.api.routes import compile_chip, compile_rom, libraries, micropython_libs
        for router, path, method in (
            (compile_chip.router, "/", "POST"),
            (compile_rom.router, "/", "POST"),
            (libraries.router, "/install", "POST"),
            (libraries.router, "/uninstall", "DELETE"),
            (micropython_libs.router, "/fetch", "POST"),
        ):
            deps = self._deps(router, path, method)
            self.assertIn(rg.require_trusted_request, deps, (path, method))
            self.assertIn(rg.require_json, deps, (path, method))


class TestSimulationWebsocket(_EnvMixin, unittest.TestCase):
    """WebSockets have no CORS: the handshake itself must be refused."""

    def test_cross_site_handshake_is_refused(self):
        from starlette.websockets import WebSocketDisconnect

        from app.api.routes import simulation
        app = FastAPI()
        app.include_router(simulation.router, prefix="/api/simulation")
        client = TestClient(app, base_url="http://localhost:3080")
        with self.assertRaises(WebSocketDisconnect):
            with client.websocket_connect("/api/simulation/ws/x",
                                          headers={"origin": "https://evil.example"}) as ws:
                ws.receive_text()
        rebound = TestClient(app, base_url="http://evil.example:3080")
        with self.assertRaises(WebSocketDisconnect):
            with rebound.websocket_connect("/api/simulation/ws/y") as ws:
                ws.receive_text()


if __name__ == "__main__":
    unittest.main()
