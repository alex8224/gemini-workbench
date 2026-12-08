"""Offline unit tests for windows_debug/run_auto_allow.py.

Scope / safety
--------------
* No live CDP: nothing dials ``127.0.0.1:9222`` and no socket is ever opened.
* No network: ``requests.Session`` and ``run_auto_allow.ws_connect`` are
  replaced by stdlib doubles; the JSON-RPC reader loop is stubbed out.
* Stdlib only: ``unittest`` + ``unittest.mock`` (no new dependencies).
* Only the module under test is exercised; the real ``auto_allow.js`` and the
  real guard socket are never touched.

Coverage
--------
* ``discover()`` builds a ``requests.Session`` with ``trust_env = False``,
  GETs the literal loopback URL, and ignores environment proxies.
* Target filtering: exact ``https://gemini.google.com`` origin (scheme, host,
  port, no userinfo), ``type == "page"``, and debugger socket
  ``127.0.0.1:9222`` with ``ws``/``wss`` scheme.
* ``CdpSession.open()``: ``ws_connect`` kwargs, ``Page.enable`` -> precheck ->
  ``Page.addScriptToEvaluateOnNewDocument`` -> current-document evaluate.
* A surviving sentinel still registers future documents but skips the current
  document evaluate.
* ``exceptionDetails`` on the installed evaluate raises ``SessionError`` and
  unwinds (registration removed, socket closed).
* ``--once`` with no eligible target returns non-zero.
* ``Runner.shutdown()`` disposes the helper, removes the registration and
  closes the transport, all through mocks.

Run:
    python -B -m unittest windows_debug.test_run_auto_allow -v
    python -B -m unittest discover -s windows_debug -p "test_*.py" -v
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

_THIS_FILE = Path(__file__).resolve()
_WINDOWS_DEBUG = _THIS_FILE.parent
_WORKSPACE = _WINDOWS_DEBUG.parent
for _candidate in (str(_WORKSPACE), str(_WINDOWS_DEBUG)):
    if _candidate not in sys.path:
        sys.path.insert(0, _candidate)

try:                                    # package / namespace-package import
    from windows_debug import run_auto_allow as raa
except ImportError:                     # direct file import fallback
    import run_auto_allow as raa        # type: ignore[no-redef]

RAA_SESSION = raa.__name__ + ".requests.Session"
RAA_WS_CONNECT = raa.__name__ + ".ws_connect"

ORIGIN_OK = "https://gemini.google.com/app/chat"
ORIGIN_OK_BARE = "https://gemini.google.com"
WS_OK = "ws://127.0.0.1:9222/devtools/page/ABC123"
WS_WSS_OK = "wss://127.0.0.1:9222/devtools/page/ABC123"


# --------------------------------------------------------------------- doubles
class _FakeResponse:
    """Stand-in for ``requests.Response`` backed by an in-memory payload."""

    def __init__(self, payload=None, status: int = 200) -> None:
        self._payload = payload
        self.status_code = status
        self.raise_for_status_called = 0

    @property
    def text(self) -> str:
        if isinstance(self._payload, str):
            return self._payload
        return json.dumps(self._payload)

    def raise_for_status(self) -> None:
        self.raise_for_status_called += 1
        if self.status_code >= 400:
            raise raa.requests.HTTPError(f"status {self.status_code}")


class _FakeHttpSession:
    """Records constructor kwargs, ``trust_env`` and the discovery GET."""

    def __init__(self, *args, **kwargs) -> None:
        self.init_args = args
        self.init_kwargs = dict(kwargs)
        self.trust_env = True            # requests' documented default
        self.get_calls: list[tuple[str, dict]] = []
        self.response = _FakeResponse([])
        self.raise_exc: BaseException | None = None
        self.closed = False

    def get(self, url, **kwargs):
        self.get_calls.append((url, dict(kwargs)))
        if self.raise_exc is not None:
            raise self.raise_exc
        return self.response

    def close(self) -> None:
        self.closed = True

    def __enter__(self):
        return self

    def __exit__(self, *exc_info) -> bool:
        self.close()
        return False


class _FakeWs:
    """Transport double: records frames, closes cleanly, never yields events."""

    def __init__(self, target, **kwargs) -> None:
        self.target_url = target
        self.connect_kwargs = dict(kwargs)
        self.sent: list[dict] = []
        self.closed = False

    async def send(self, payload) -> None:
        self.sent.append(json.loads(payload))

    async def close(self) -> None:
        self.closed = True

    def __aiter__(self):
        return self

    async def __anext__(self):
        raise StopAsyncIteration

    def methods(self) -> list[str]:
        return [frame.get("method") for frame in self.sent]


class _CallStub:
    """Drop-in for ``CdpSession.call`` driven by a scripted reply table.

    ``table`` maps a CDP method name to a reply dict/exception, or to a callable
    ``(method, params, index_for_that_method) -> dict``.
    Every invocation is recorded in ``calls`` as ``(method, params)``.
    """

    def __init__(self, table: dict) -> None:
        self.table = dict(table)
        self.calls: list[tuple[str, dict]] = []
        self._seen_per_method: dict[str, int] = {}

    async def __call__(self, method, params=None):
        self.calls.append((method, dict(params or {})))
        index = self._seen_per_method.get(method, 0)
        self._seen_per_method[method] = index + 1
        reply = self.table.get(method, {})
        if not isinstance(reply, dict) and callable(reply):
            reply = reply(method, params, index)
        if isinstance(reply, BaseException):
            raise reply
        return reply

    # convenience views ---------------------------------------------------
    @property
    def methods(self) -> list[str]:
        return [method for method, _ in self.calls]

    def params_for(self, method: str) -> list[dict]:
        return [params for name, params in self.calls if name == method]


def _evaluate_replies(precheck_value):
    """Reply strategy for ``Runtime.evaluate``: precheck first, then install."""

    def strategy(method, params, index):
        expression = (params or {}).get("expression", "")
        if "typeof window." in expression:      # precheck probe
            return {"result": {"type": "boolean", "value": precheck_value}}
        return {"result": {"type": "object"}}   # current-document evaluate

    return strategy


def _run(coro):
    return asyncio.run(coro)


# --------------------------------------------------------------- session fixture
class _SessionFixture(unittest.TestCase):
    """Base fixture wiring ``CdpSession.open()`` onto doubles."""

    script = "/*helper-source*/"

    def setUp(self) -> None:
        self.log = raa.RunnerLog(quiet=True)
        self.target = raa.Target("TARGET0001", WS_OK)
        self.session = raa.CdpSession(self.target, self.script, self.log)
        self.aws: _FakeWs | None = None

    async def _fake_ws_connect(self, target, **kwargs):
        self.aws = _FakeWs(target, **kwargs)
        return self.aws

    async def _stub_pump(self, *args, **kwargs):
        """Stand-in for ``_read_loop``: no spontaneous frames, no death mark."""
        return None

    @contextlib.contextmanager
    def transport(self):
        with mock.patch(RAA_WS_CONNECT, self._fake_ws_connect), \
                mock.patch.object(raa.CdpSession, "_read_loop", self._stub_pump):
            yield

    def track(self, stub: _CallStub) -> _CallStub:
        """Patch the instance-level ``call`` with ``stub`` and return it."""
        patcher = mock.patch.object(self.session, "call", stub)
        patcher.start()
        self.addCleanup(patcher.stop)
        return stub


# ------------------------------------------------------------------- discovery
class DiscoverSessionTests(unittest.TestCase):
    """``discover()`` must build a trust_env=False session for the loopback URL."""

    def setUp(self) -> None:
        self.log = raa.RunnerLog(quiet=True)

    @staticmethod
    def _patch_session(session: _FakeHttpSession):
        return mock.patch(RAA_SESSION, lambda *a, **k: session)

    def test_session_created_with_trust_env_disabled(self) -> None:
        session = _FakeHttpSession()
        session.response = _FakeResponse([])

        with self._patch_session(session):
            targets = raa.discover(self.log)

        self.assertEqual(targets, [])
        self.assertIs(session.trust_env, False, "trust_env must be disabled")
        self.assertTrue(session.closed, "session must be used as a context manager")
        self.assertEqual(
            session.get_calls,
            [("http://127.0.0.1:9222/json/list", {"timeout": raa.RPC_TIMEOUT})],
        )
        self.assertEqual(session.response.raise_for_status_called, 1)

    def test_session_trust_env_survives_proxy_environment(self) -> None:
        """Environment proxies are present but the session must still ignore them."""
        session = _FakeHttpSession()
        session.response = _FakeResponse([])
        environ = {"HTTP_PROXY": "http://proxy.invalid:9",
                   "HTTPS_PROXY": "http://proxy.invalid:9",
                   "ALL_PROXY": "http://proxy.invalid:9",
                   "NO_PROXY": ""}

        with mock.patch.dict(os.environ, environ):
            with self._patch_session(session):
                raa.discover(self.log)

        self.assertIs(session.trust_env, False)
        url, kwargs = session.get_calls[0]
        self.assertEqual(url, "http://127.0.0.1:9222/json/list")
        self.assertNotIn("proxies", kwargs)
        self.assertNotIn("proxy", kwargs)


# -------------------------------------------------------------------- filtering
class OriginFilterTests(unittest.TestCase):
    def test_accepts_exact_https_origin(self) -> None:
        for url in (ORIGIN_OK, ORIGIN_OK_BARE, ORIGIN_OK + "?q=1#frag",
                    "https://gemini.google.com:443/app",
                    "https://GEMINI.google.com/app"):
            with self.subTest(url=url):
                self.assertTrue(raa._origin_is_allowed(url))

    def test_rejects_wrong_scheme_host_port_userinfo(self) -> None:
        rejected = [
            "http://gemini.google.com/app",                     # scheme
            "https://gemini.google.com.evil.test/app",          # suffix trick
            "https://evil.test/https://gemini.google.com",      # path trick
            "https://sub.gemini.google.com/app",                # subdomain
            "https://gemini.google.com:8443/app",               # port
            "https://gemini.google.com:80/app",                 # port
            "https://user:pw@gemini.google.com/app",            # userinfo
            "https://gemini.google.co/app",                     # near-miss host
            "chrome://newtab", "about:blank", "devtools://devtools/x",
            "", "   ",
        ]
        for url in rejected:
            with self.subTest(url=url):
                self.assertFalse(raa._origin_is_allowed(url))

    def test_invalid_port_does_not_raise(self) -> None:
        self.assertFalse(raa._origin_is_allowed("https://gemini.google.com:99999/app"))


class WsEndpointFilterTests(unittest.TestCase):
    def test_accepts_loopback_host_on_exact_port(self) -> None:
        for url in (WS_OK, WS_WSS_OK, "ws://127.0.0.1:9222/devtools/browser/XYZ"):
            with self.subTest(url=url):
                self.assertTrue(raa._ws_endpoint_allowed(url))

    def test_rejects_wrong_host_port_scheme(self) -> None:
        rejected = [
            "ws://localhost:9222/devtools/page/A",     # host must be the literal IP
            "ws://[::1]:9222/devtools/page/A",         # loopback but not 127.0.0.1
            "ws://127.0.0.1:9223/devtools/page/A",     # port 9223
            "ws://127.0.0.1/devtools/page/A",          # port omitted
            "ws://10.0.0.5:9222/devtools/page/A",      # not loopback
            "http://127.0.0.1:9222/devtools/page/A",   # wrong scheme
            "", "not a url",
        ]
        for url in rejected:
            with self.subTest(url=url):
                self.assertFalse(raa._ws_endpoint_allowed(url))

    def test_invalid_port_does_not_raise(self) -> None:
        self.assertFalse(raa._ws_endpoint_allowed("ws://127.0.0.1:99999/x"))


class DiscoverPayloadFilterTests(unittest.TestCase):
    """End-to-end: a /json/list payload keeps only exact-origin page targets."""

    def setUp(self) -> None:
        self.log = raa.RunnerLog(quiet=True)

    @staticmethod
    def _payload() -> list:
        return [
            {"id": "id-ok", "type": "page", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-ok-wss", "type": "page", "url": ORIGIN_OK_BARE,
             "webSocketDebuggerUrl": WS_WSS_OK},
            # rejected: non-page target types
            {"id": "id-worker", "type": "service_worker", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-bg", "type": "background_page", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-iframe", "type": "iframe", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": WS_OK},
            # rejected: origin mismatch
            {"id": "id-http", "type": "page", "url": "http://gemini.google.com/app",
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-sub", "type": "page", "url": "https://a.gemini.google.com/app",
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-port", "type": "page", "url": "https://gemini.google.com:8443/app",
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-userinfo", "type": "page",
             "url": "https://u:p@gemini.google.com/app",
             "webSocketDebuggerUrl": WS_OK},
            # rejected: debugger socket mismatch
            {"id": "id-wsport", "type": "page", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": "ws://127.0.0.1:9333/devtools/page/X"},
            {"id": "id-wshost", "type": "page", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": "ws://10.1.2.3:9222/devtools/page/X"},
            {"id": "id-wsnone", "type": "page", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": "127.0.0.1:9222"},
            # rejected: malformed entries
            {"id": "id-nows", "type": "page", "url": ORIGIN_OK},
            {"id": 5, "type": "page", "url": ORIGIN_OK,
             "webSocketDebuggerUrl": WS_OK},
            {"id": "id-badurl", "type": "page", "url": None,
             "webSocketDebuggerUrl": WS_OK},
            "not-a-dict",
            None,
        ]

    def test_keeps_only_exact_origin_page_targets_on_loopback(self) -> None:
        session = _FakeHttpSession()
        session.response = _FakeResponse(self._payload())

        with mock.patch(RAA_SESSION, lambda *a, **k: session):
            targets = raa.discover(self.log)

        self.assertEqual(
            [(t.target_id, t.ws_url) for t in targets],
            [("id-ok", WS_OK), ("id-ok-wss", WS_WSS_OK)],
        )
        self.assertIs(session.trust_env, False)

    def test_target_repr_does_not_leak_url(self) -> None:
        target = raa.Target("ABCDEFGHIJKL", ORIGIN_OK)
        text = repr(target)
        self.assertIn("ABCDEFGH", text)
        self.assertNotIn("gemini.google.com", text)

    def test_request_error_yields_no_targets(self) -> None:
        session = _FakeHttpSession()
        session.raise_exc = raa.requests.ConnectionError("refused")
        with mock.patch(RAA_SESSION, lambda *a, **k: session):
            self.assertEqual(raa.discover(self.log), [])

    def test_http_error_status_yields_no_targets(self) -> None:
        session = _FakeHttpSession()
        session.response = _FakeResponse([{"id": "x"}], status=500)
        with mock.patch(RAA_SESSION, lambda *a, **k: session):
            self.assertEqual(raa.discover(self.log), [])

    def test_non_list_payload_yields_no_targets(self) -> None:
        session = _FakeHttpSession()
        session.response = _FakeResponse({"targets": []})
        with mock.patch(RAA_SESSION, lambda *a, **k: session):
            self.assertEqual(raa.discover(self.log), [])

    def test_malformed_json_yields_no_targets(self) -> None:
        session = _FakeHttpSession()
        session.response = _FakeResponse("{not json")
        with mock.patch(RAA_SESSION, lambda *a, **k: session):
            self.assertEqual(raa.discover(self.log), [])


# --------------------------------------------------------- CdpSession.open flow
class CdpSessionOpenTests(_SessionFixture):
    """``open()``: connect -> Page.enable -> precheck -> register -> evaluate."""

    def _open_with(self, table: dict) -> _CallStub:
        stub = self.track(_CallStub(table))
        with self.transport():
            _run(self.session.open())
        return stub

    def test_connect_uses_no_origin_and_no_proxy(self) -> None:
        self._open_with({
            "Page.enable": {},
            "Runtime.evaluate": _evaluate_replies(False),
            "Page.addScriptToEvaluateOnNewDocument": {"identifier": "SCRIPT-1"},
        })

        self.assertIsNotNone(self.aws)
        self.assertEqual(self.aws.target_url, WS_OK)
        kwargs = self.aws.connect_kwargs
        self.assertIsNone(kwargs["origin"], "no Origin header is forged")
        self.assertIsNone(kwargs["proxy"], "loopback must never use a proxy")
        self.assertEqual(kwargs["open_timeout"], raa.RPC_TIMEOUT)
        self.assertEqual(kwargs["close_timeout"], raa.RPC_TIMEOUT)
        self.assertIsNone(kwargs["max_size"])
        self.assertIsNone(raa.WS_ORIGIN)

    def test_call_order_and_payloads(self) -> None:
        stub = self._open_with({
            "Page.enable": {},
            "Runtime.evaluate": _evaluate_replies(False),
            "Page.addScriptToEvaluateOnNewDocument": {"identifier": "SCRIPT-1"},
        })

        self.assertEqual(stub.methods, [
            "Page.enable",
            "Runtime.evaluate",                        # sentinel precheck
            "Page.addScriptToEvaluateOnNewDocument",   # future documents
            "Runtime.evaluate",                        # current document
        ])
        precheck = stub.params_for("Runtime.evaluate")[0]
        self.assertIn(raa.INSTALL_SENTINEL, precheck["expression"])
        self.assertIs(precheck["returnByValue"], True)
        self.assertIs(precheck["awaitPromise"], False)

        registration = stub.params_for("Page.addScriptToEvaluateOnNewDocument")[0]
        self.assertEqual(registration, {"source": self.script})

        current = stub.params_for("Runtime.evaluate")[1]
        self.assertEqual(current["expression"], self.script)
        self.assertIs(current["awaitPromise"], False)
        self.assertIs(current["returnByValue"], False)
        self.assertIs(current["silent"], True)

        self.assertTrue(self.session.installed)
        self.assertEqual(self.session.script_id, "SCRIPT-1")
        self.assertIsNotNone(self.session.ws, "transport kept for --once detach")

    def test_existing_sentinel_registers_future_docs_but_skips_current_eval(self) -> None:
        stub = self._open_with({
            "Page.enable": {},
            "Runtime.evaluate": _evaluate_replies(True),      # sentinel present
            "Page.addScriptToEvaluateOnNewDocument": {"identifier": "SCRIPT-7"},
            "Page.removeScriptToEvaluateOnNewDocument": {},
        })

        self.assertEqual(stub.methods, [
            "Page.enable",
            "Runtime.evaluate",                        # precheck only
            "Page.addScriptToEvaluateOnNewDocument",   # still registers
        ])
        self.assertEqual(len(stub.params_for("Runtime.evaluate")), 1,
                         "current document must not be re-evaluated")
        self.assertEqual(stub.params_for("Page.addScriptToEvaluateOnNewDocument"),
                         [{"source": self.script}])
        self.assertTrue(self.session.installed,
                        "a surviving sentinel must not block future-document install")
        self.assertEqual(self.session.script_id, "SCRIPT-7")

    def test_precheck_error_falls_back_to_evaluating(self) -> None:
        def strategy(method, params, index):
            expression = (params or {}).get("expression", "")
            if "typeof window." in expression:
                raise raa._CdpError("precheck failed")
            return {"result": {"type": "object"}}

        stub = self._open_with({
            "Page.enable": {},
            "Runtime.evaluate": strategy,
            "Page.addScriptToEvaluateOnNewDocument": {"identifier": "SCRIPT-2"},
        })

        self.assertEqual(stub.methods, [
            "Page.enable",
            "Runtime.evaluate",                        # precheck raised -> False
            "Page.addScriptToEvaluateOnNewDocument",
            "Runtime.evaluate",                        # so current doc is evaluated
        ])
        self.assertEqual(self.session.script_id, "SCRIPT-2")

    def test_eval_exception_details_raises_session_error(self) -> None:
        def strategy(method, params, index):
            expression = (params or {}).get("expression", "")
            if "typeof window." in expression:
                return {"result": {"value": False}}
            # installed current-document evaluate reports an exception
            return {"result": {"type": "object"},
                    "exceptionDetails": {"text": "Uncaught",
                                         "lineNumber": 3,
                                         "url": ORIGIN_OK}}

        stub = self.track(_CallStub({
            "Page.enable": {},
            "Runtime.evaluate": strategy,
            "Page.addScriptToEvaluateOnNewDocument": {"identifier": "SCRIPT-5"},
            "Page.removeScriptToEvaluateOnNewDocument": {},
        }))
        with self.transport():
            with self.assertRaises(raa.SessionError) as ctx:
                _run(self.session.open())

        message = str(ctx.exception)
        self.assertIn("install failed", message)
        self.assertIn("SessionError", message)
        self.assertNotIn(ORIGIN_OK, message, "must not echo page urls/values")

        # unwound: registration removed, transport closed, state cleared
        self.assertEqual(
            stub.params_for("Page.removeScriptToEvaluateOnNewDocument"),
            [{"identifier": "SCRIPT-5"}],
        )
        self.assertIsNotNone(self.aws)
        self.assertTrue(self.aws.closed)
        self.assertIsNone(self.session.ws)

    def test_page_enable_failure_raises_session_error(self) -> None:
        stub = self.track(_CallStub({"Page.enable": raa._CdpError("not allowed")}))
        with self.transport():
            with self.assertRaises(raa.SessionError) as ctx:
                _run(self.session.open())

        self.assertIn("Page.enable failed", str(ctx.exception))
        self.assertEqual(stub.methods, ["Page.enable"])
        self.assertNotIn("Page.addScriptToEvaluateOnNewDocument", stub.methods)
        self.assertIsNotNone(self.aws)
        self.assertTrue(self.aws.closed)
        self.assertIsNone(self.session.ws)

    def test_connect_error_becomes_session_error(self) -> None:
        async def boom(target, **kwargs):
            raise OSError("connection refused")

        with mock.patch(RAA_WS_CONNECT, boom):
            with self.assertRaises(raa.SessionError) as ctx:
                _run(self.session.open())

        message = str(ctx.exception)
        self.assertIn("connect failed", message)
        self.assertIn("OSError", message)
        self.assertIsNone(self.session.ws)

    def test_registration_without_identifier_stays_uninstalled(self) -> None:
        stub = self._open_with({
            "Page.enable": {},
            "Runtime.evaluate": _evaluate_replies(False),
            "Page.addScriptToEvaluateOnNewDocument": {},
        })
        self.assertIn("Page.addScriptToEvaluateOnNewDocument", stub.methods)
        self.assertFalse(self.session.installed)
        self.assertEqual(self.session.script_id, "")


# ------------------------------------------------------------------ runner: once
class RunnerOnceTests(unittest.TestCase):
    def _runner(self, once: bool = True) -> raa.Runner:
        with mock.patch.object(raa.Runner, "_install_handlers", lambda self: None):
            return raa.Runner("/*test*/", raa.RunnerLog(quiet=True), once=once)

    def test_no_eligible_targets_returns_nonzero(self) -> None:
        runner = self._runner(once=True)
        discover = mock.Mock(return_value=[])
        with mock.patch.object(raa, "discover", discover):
            code = _run(runner.run())

        self.assertEqual(discover.call_count, 1)
        self.assertEqual(code, raa.EXIT_FAILED)
        self.assertEqual(code, 1)
        self.assertNotEqual(code, raa.EXIT_OK)
        self.assertEqual(runner.sessions, {})

    def test_eligible_target_returns_zero_and_keeps_registration(self) -> None:
        runner = self._runner(once=True)
        target = raa.Target("id-ok", WS_OK)
        attached: list[raa.CdpSession] = []
        closed: list[raa.CdpSession] = []

        async def fake_open(self):
            attached.append(self)

        async def fake_aclose(self):
            closed.append(self)

        with mock.patch.object(raa, "discover", lambda log: [target]), \
                mock.patch.object(raa.CdpSession, "open", fake_open), \
                mock.patch.object(raa.CdpSession, "aclose", fake_aclose), \
                mock.patch.object(raa.Runner, "_dispose_and_detach",
                                  side_effect=AssertionError("--once must not dispose")):
            code = _run(runner.run())

        self.assertEqual(code, raa.EXIT_OK)
        self.assertEqual([s.target.target_id for s in attached], ["id-ok"])
        self.assertEqual(closed, attached, "transport detached after install")
        self.assertEqual(runner.sessions, {}, "--once keeps no session map")

    def test_attach_failure_returns_nonzero(self) -> None:
        runner = self._runner(once=True)
        target = raa.Target("id-bad", WS_OK)

        async def failing_open(self):
            raise raa.SessionError("connect failed: OSError")

        async def fake_aclose(self):
            return None

        with mock.patch.object(raa, "discover", lambda log: [target]), \
                mock.patch.object(raa.CdpSession, "open", failing_open), \
                mock.patch.object(raa.CdpSession, "aclose", fake_aclose):
            code = _run(runner.run())

        self.assertEqual(code, raa.EXIT_FAILED)


# -------------------------------------------------------------- runner: cleanup
class RunnerCleanupTests(unittest.TestCase):
    def _runner(self) -> raa.Runner:
        with mock.patch.object(raa.Runner, "_install_handlers", lambda self: None):
            return raa.Runner("/*test*/", raa.RunnerLog(quiet=True), once=False)

    def _session(self, *, script_id="SCRIPT-1", dead=False) -> raa.CdpSession:
        return self._make_session(target_id="id-ok", ws_url=WS_OK,
                                  script_id=script_id, dead=dead)

    def _make_session(self, *, target_id="id-ok", ws_url=WS_OK,
                      script_id="SCRIPT-1", dead=False) -> raa.CdpSession:
        session = raa.CdpSession(raa.Target(target_id, ws_url), "/*test*/",
                                 raa.RunnerLog(quiet=True))
        session.ws = mock.Mock(name="ws")          # non-None => transport live
        session.script_id = script_id
        session.installed = bool(script_id)
        if dead:
            session._dead.set()
        return session

    def test_shutdown_disposes_removes_registration_and_closes(self) -> None:
        runner = self._runner()
        session = self._session(script_id="SCRIPT-42")
        runner.sessions[session.target.target_id] = session
        stub = _CallStub({})
        close_spy = mock.Mock()

        with mock.patch.object(raa.CdpSession, "call", stub), \
                mock.patch.object(raa.CdpSession, "aclose", _aclose_spy(close_spy)):
            _run(runner.shutdown())

        self.assertEqual(stub.methods, [
            "Runtime.evaluate",                        # dispose helper
            "Page.removeScriptToEvaluateOnNewDocument",
        ])
        dispose = stub.params_for("Runtime.evaluate")[0]
        self.assertEqual(dispose["expression"],
                         f"window.{raa.INSTALL_SENTINEL}?.dispose?.()")
        self.assertIs(dispose["silent"], True)
        self.assertNotIn("autoAllow = true", dispose["expression"])
        self.assertEqual(stub.params_for("Page.removeScriptToEvaluateOnNewDocument"),
                         [{"identifier": "SCRIPT-42"}])
        self.assertEqual(close_spy.call_count, 1, "transport closed exactly once")
        self.assertIsNone(session.script_id)
        self.assertFalse(session.installed)
        self.assertEqual(runner.sessions, {})

    def test_shutdown_skips_rpc_when_transport_dead_but_closes(self) -> None:
        runner = self._runner()
        session = self._session(script_id="SCRIPT-42", dead=True)
        runner.sessions[session.target.target_id] = session
        stub = _CallStub({})
        close_spy = mock.Mock()

        with mock.patch.object(raa.CdpSession, "call", stub), \
                mock.patch.object(raa.CdpSession, "aclose", _aclose_spy(close_spy)):
            _run(runner.shutdown())

        self.assertEqual(stub.calls, [], "no RPC on a dead transport")
        self.assertEqual(close_spy.call_count, 1, "socket still released")
        self.assertEqual(runner.sessions, {})

    def test_shutdown_survives_rpc_errors(self) -> None:
        runner = self._runner()
        session = self._session(script_id="SCRIPT-42")
        runner.sessions[session.target.target_id] = session
        stub = _CallStub({
            "Runtime.evaluate": raa.SessionError("session closed"),
            "Page.removeScriptToEvaluateOnNewDocument": raa.RpcTimeout("timed out"),
        })
        close_spy = mock.Mock()

        with mock.patch.object(raa.CdpSession, "call", stub), \
                mock.patch.object(raa.CdpSession, "aclose", _aclose_spy(close_spy)):
            _run(runner.shutdown())           # must not raise

        self.assertEqual(close_spy.call_count, 1)
        self.assertIsNone(session.script_id)
        self.assertFalse(session.installed)
        self.assertEqual(runner.sessions, {})

    def test_shutdown_without_sessions_is_noop(self) -> None:
        runner = self._runner()
        _run(runner.shutdown())               # must not raise
        self.assertEqual(runner.sessions, {})

    def test_shutdown_handles_multiple_sessions(self) -> None:
        runner = self._runner()
        sessions = [
            self._make_session(script_id=f"SCRIPT-{i}", target_id=f"id-{i}",
                               ws_url=f"ws://127.0.0.1:9222/devtools/page/{i}")
            for i in range(3)
        ]
        for session in sessions:
            runner.sessions[session.target.target_id] = session
        self.assertEqual(sorted(runner.sessions), ["id-0", "id-1", "id-2"])
        stub = _CallStub({})
        close_spy = mock.Mock()

        with mock.patch.object(raa.CdpSession, "call", stub), \
                mock.patch.object(raa.CdpSession, "aclose", _aclose_spy(close_spy)):
            _run(runner.shutdown())

        self.assertEqual(
            sorted(p["identifier"]
                   for p in stub.params_for("Page.removeScriptToEvaluateOnNewDocument")),
            ["SCRIPT-0", "SCRIPT-1", "SCRIPT-2"],
        )
        self.assertEqual(close_spy.call_count, 3)
        self.assertEqual(runner.sessions, {})

    def test_sweep_releases_dead_sessions_and_attaches_new_ones(self) -> None:
        runner = self._runner()
        dead = self._session(script_id="SCRIPT-dead", dead=True)
        runner.sessions[dead.target.target_id] = dead
        new_target = raa.Target("id-new", WS_OK)
        opened: list[str] = []
        close_spy = mock.Mock()

        async def fake_open(self):
            opened.append(self.target.target_id)

        with mock.patch.object(raa, "discover", lambda log: [new_target]), \
                mock.patch.object(raa.CdpSession, "open", fake_open), \
                mock.patch.object(raa.CdpSession, "aclose", _aclose_spy(close_spy)):
            _run(runner._sweep())

        self.assertEqual(opened, ["id-new"])
        self.assertNotIn("id-ok", runner.sessions)
        self.assertIn("id-new", runner.sessions)
        self.assertEqual(close_spy.call_count, 1, "dead session closed once")


# --------------------------------------------------------------------- helpers
def _aclose_spy(spy: mock.Mock):
    """Replace ``CdpSession.aclose`` with a coroutine that records the call."""

    async def aclose(self):
        spy()

    return aclose


if __name__ == "__main__":
    unittest.main(verbosity=2)
