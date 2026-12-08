"""CDP sidecar installer/runner for the manual auto-allow UI helper.

What this does
--------------
Attaches to the *debug copy* of the Gemini Desktop app (see DOM_FINDINGS.md)
over loopback Chrome DevTools Protocol, and delivers ``auto_allow.js`` (written
by another agent, must be a sibling of this file) into ``https://gemini.google.com``
pages only.  The installed document script is, by default, the *manual UI*
variant of the helper: it renders the control surface and waits for the user to
act.  This sidecar never sets auto-allow itself, never clicks anything and never
calls into application business logic.

Guarantees / non-goals
----------------------
* No modification of the original application.  Only the isolated debug copy is
  talked to, and only through its own already-running CDP listener.
* No credential access.  Cookies, tokens, storage and request payloads are never
  read; nothing target-specific is ever logged.
* Loopback only.  Discovery is ``http://127.0.0.1:9222/json/list`` with
  ``trust_env=False`` (environment proxies ignored), and a candidate page is
  only accepted when its URL origin is exactly ``https://gemini.google.com`` and
  its debugger WebSocket host is ``127.0.0.1`` on port ``9222``.
* Single runner.  One process owns ``127.0.0.1:19222`` (a loopback guard socket,
  not a service, never advertised or answered on).
* Generic logging only: counts, statuses and exception types/messages of this
  runner.  Target titles, file paths, queries and script source are never
  printed, and no log file is created.

Documented assumptions (deliberately not over-engineered)
---------------------------------------------------------
* The debug copy is launched such that only ``--remote-debugging-address=127.0.0.1``
  and ``--remote-debugging-port=9222`` are accepted (enforced when the copy's ASAR
  was prepared; see DOM_FINDINGS.md).  No PowerShell process-privilege probing is
  performed here; the port ownership/isolation is assumed from that setup.
* ``Page.addScriptToEvaluateOnNewDocument`` registrations are session-local to
  the debugger connection.  They are removed when this runner detaches, loses the
  connection, or the browser exits.  Do not rely on them surviving a reconnect
  or a restart of this sidecar as a persistence mechanism.

Modes
-----
``--once``
    Discover targets once, install on each eligible page that does not already
    have the helper, then detach the transport without disposing what was
    installed, and exit.  No watch loop, no cleanup/dispose path.

default (watch)
    Keep sessions attached across navigation/reload (the CDP session survives a
    same-target reload and no new injection is performed in it), re-run discovery
    every ~2 seconds for *new* targets, and re-attach after a dropped connection.
    SIGINT/SIGTERM (and task cancellation) run the cleanup path first.

Usage:
    python windows_debug/run_auto_allow.py --once
    python windows_debug/run_auto_allow.py            # watch
"""
from __future__ import annotations

import argparse
import asyncio
import errno
import json
import signal
import socket
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed
from websockets.typing import Origin

# --- fixed loopback contract -------------------------------------------------
CDP_HOST = "127.0.0.1"
CDP_PORT = 9222
ALLOWED_ORIGIN = ("https", "gemini.google.com")     # exact scheme + host
INSTALL_SENTINEL = "__geminiAutoAllowV1"            # presence => already installed
# --- tunables ----------------------------------------------------------------
RPC_TIMEOUT = 10.0            # seconds, per CDP request/response round trip
DISCOVERY_INTERVAL = 2.0      # seconds, watch-mode re-discovery cadence
REJECT_BACKOFF = 3.0          # seconds, re-attempt a failed target
GUARD_ADDRESS = (CDP_HOST, 19222)
SCRIPT_FILENAME = "auto_allow.js"
EXIT_OK, EXIT_USAGE, EXIT_RUNNING, EXIT_FAILED = 0, 2, 3, 1
# Empty origin: the debug copy has no browser-level origin to match, and we send
# no Origin header at all rather than a forged one.
WS_ORIGIN: Origin | None = None

_REASONS = {errno.EADDRINUSE, errno.EACCES, 10048, 10013}   # POSIX + WinSock owners


def now() -> float:
    return time.monotonic()


# --------------------------------------------------------------------------- log
class RunnerLog:
    """Generic status log: counts and failure descriptions only."""

    def __init__(self, quiet: bool = False) -> None:
        self.quiet = quiet

    def status(self, event: str, **fields: Any) -> None:
        if self.quiet:
            return
        parts = [event] + [f"{k}={v}" for k, v in fields.items()]
        print("[auto_allow] " + " ".join(parts), flush=True)

    def error(self, event: str, exc: BaseException | None = None, **fields: Any) -> None:
        detail = "" if exc is None else f" {type(exc).__name__}: {exc}"
        print(f"[auto_allow] {event}{detail} "
              + " ".join(f"{k}={v}" for k, v in fields.items()), file=sys.stderr, flush=True)


# ---------------------------------------------------------------------- script
def load_script() -> str:
    """Read the sibling helper source; contents are never logged or echoed."""
    path = Path(__file__).resolve().with_name(SCRIPT_FILENAME)
    try:
        source = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise SystemExit(f"cannot read {SCRIPT_FILENAME}: {type(exc).__name__}: {exc.strerror}")
    if not source.strip():
        raise SystemExit(f"{SCRIPT_FILENAME} is empty; refusing to install")
    return source


# ------------------------------------------------------------------- discovery
def _origin_is_allowed(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    scheme = (parts.scheme or "").lower()
    host = (parts.hostname or "").lower()
    try:
        return ((scheme, host) == ALLOWED_ORIGIN
                and parts.port in (None, 443) and parts.username is None)
    except ValueError:
        return False


def _ws_endpoint_allowed(ws_url: str) -> bool:
    try:
        parts = urlsplit(ws_url)
        port = parts.port
    except ValueError:
        return False
    return (
        (parts.scheme or "").lower() in ("ws", "wss")
        and (parts.hostname or "") == CDP_HOST
        and port == CDP_PORT
    )


class Target:
    __slots__ = ("target_id", "ws_url")

    def __init__(self, target_id: str, ws_url: str) -> None:
        self.target_id, self.ws_url = target_id, ws_url

    def __repr__(self) -> str:            # never embeds title/url/path
        return f"Target({self.target_id[:8]}...)"


def discover(log: RunnerLog) -> list[Target]:
    """Query the loopback /json/list endpoint; return eligible page targets only.

    Environment proxies are ignored (trust_env=False) so a local request cannot
    be redirected through a corporate/system proxy.
    """
    url = f"http://{CDP_HOST}:{CDP_PORT}/json/list"
    try:
        with requests.Session() as http:
            http.trust_env = False
            resp = http.get(url, timeout=RPC_TIMEOUT)
            resp.raise_for_status()
            payload = json.loads(resp.text)
    except (requests.RequestException, ValueError) as exc:
        log.error("discovery failed", exc)
        return []
    if not isinstance(payload, list):
        log.error("discovery returned unexpected shape")
        return []

    targets: list[Target] = []
    rejected = 0
    for entry in payload:
        if not isinstance(entry, dict):
            rejected += 1
            continue
        page_url = entry.get("url")
        ws_url = entry.get("webSocketDebuggerUrl")
        target_id = entry.get("id")
        if not (isinstance(page_url, str) and isinstance(ws_url, str) and isinstance(target_id, str)):
            rejected += 1
            continue
        # Filter: exact https origin, page type only, loopback debugger socket.
        if entry.get("type") != "page" or not _origin_is_allowed(page_url):
            rejected += 1
            continue
        if not _ws_endpoint_allowed(ws_url):
            rejected += 1
            continue
        targets.append(Target(target_id, ws_url))

    log.status("discovered", eligible=len(targets), skipped=rejected)
    return targets


# ---------------------------------------------------------------------- session
class RpcTimeout(asyncio.TimeoutError):
    """A single CDP request exceeded RPC_TIMEOUT."""


class SessionError(RuntimeError):
    """Session could not be established or lost its transport."""


class CdpSession:
    """One CDP WebSocket session for one page target.

    ``installed`` records the ``Page.addScriptToEvaluateOnNewDocument``
    identifier plus the sentinel precheck, so repeated discovery passes never
    inject twice.  The identifier is also session-local: it becomes meaningless
    once this WebSocket is released.
    """

    def __init__(self, target: Target, script: str, log: RunnerLog) -> None:
        self.target = target
        self.script = script
        self.log = log
        self.ws = None
        self.installed = False
        self.script_id: str | None = None
        self._next_id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._pump: asyncio.Task | None = None
        self._dead = asyncio.Event()

    # -- transport ---------------------------------------------------------
    async def open(self) -> None:
        try:
            self.ws = await ws_connect(
                self.target.ws_url,
                origin=WS_ORIGIN,       # send no Origin header
                proxy=None,             # never route loopback through a proxy
                open_timeout=RPC_TIMEOUT,
                close_timeout=RPC_TIMEOUT,
                max_size=None,
            )
        except (OSError, asyncio.TimeoutError, ConnectionClosed) as exc:
            raise SessionError(f"connect failed: {type(exc).__name__}") from None
        self._pump = asyncio.create_task(self._read_loop(), name="cdp-pump")
        try:
            await self.call("Page.enable")
        except (SessionError, RpcTimeout, _CdpError) as exc:
            await self.aclose()
            raise SessionError(f"Page.enable failed: {type(exc).__name__}") from None
        # Always register for future documents in this new debugger session.
        # A surviving in-page sentinel only suppresses current-page evaluation.
        already_present = await self._already_present()
        # Registration targets future documents (i.e. after a reload); the
        # current document still needs its own evaluation.  Both carry the same
        # source, which is the manual UI variant unless the caller chose a
        # different sibling file.
        try:
            await self._install_new_document()
            if not already_present:
                await self._evaluate_current_document()
            else:
                self.log.status("already_present")
        except (SessionError, RpcTimeout, _CdpError) as exc:
            if self.script_id:
                try:
                    await self.call("Page.removeScriptToEvaluateOnNewDocument",
                                    {"identifier": self.script_id})
                except (SessionError, RpcTimeout, _CdpError):
                    pass
            await self.aclose()
            raise SessionError(f"install failed: {type(exc).__name__}") from None

    async def _install_new_document(self) -> None:
        result = await self.call(
            "Page.addScriptToEvaluateOnNewDocument",
            {"source": self.script},
        )
        self.script_id = str(result.get("identifier") or "")
        self.installed = bool(self.script_id)
        self.log.status("new_document_installed")
        self.log.status("new_document_note", persistence="session")

    async def _evaluate_current_document(self) -> None:
        """Run the helper once in the live document.

        The source is evaluated as-is; it is the manual UI variant by default,
        so this only renders the control surface.  This sidecar never adds a
        flag to switch the helper into auto mode.
        """
        result = await self.call(
            "Runtime.evaluate",
            {"expression": self.script, "awaitPromise": False,
             "returnByValue": False, "silent": True},
        )
        if result.get("exceptionDetails"):
            # Report the fact only; never echo page values or the source.
            raise SessionError("current-document evaluate raised")
        self.log.status("current_document_injected")

    # -- RPC ---------------------------------------------------------------
    async def call(self, method: str, params: dict | None = None) -> dict:
        if self._dead.is_set() or self.ws is None:
            raise SessionError("session closed")
        self._next_id += 1
        msg_id = self._next_id
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[msg_id] = fut
        try:
            await asyncio.wait_for(
                self.ws.send(json.dumps({"id": msg_id, "method": method,
                                         "params": params or {}})),
                timeout=RPC_TIMEOUT,
            )
            reply = await asyncio.wait_for(fut, timeout=RPC_TIMEOUT)
        except asyncio.TimeoutError:
            self._pending.pop(msg_id, None)
            raise RpcTimeout(f"{method} timed out") from None
        except (ConnectionClosed, OSError) as exc:
            self._pending.pop(msg_id, None)
            self._mark_dead()
            raise SessionError(f"{method}: {type(exc).__name__}") from None
        if "error" in reply:
            err = reply["error"] or {}
            raise _CdpError(f"{method}: {err.get('message')}")
        return reply.get("result") or {}

    # -- evaluate ----------------------------------------------------------
    async def precheck(self) -> bool:
        """Boolean-only probe: does the page already expose the helper?"""
        expr = f"typeof window.{INSTALL_SENTINEL} === 'object'"
        result = await self.call("Runtime.evaluate",
                                 {"expression": expr, "returnByValue": True,
                                  "awaitPromise": False, "silent": True})
        return (result.get("result") or {}).get("value") is True

    async def _already_present(self) -> bool:
        try:
            return await self.precheck()
        except (SessionError, RpcTimeout, _CdpError):
            return False

    async def aclose(self) -> None:
        """Release pump task and WebSocket, in that order."""
        ws, pump = self.ws, self._pump
        self.ws, self._pump = None, None
        if ws is not None:
            try:
                await ws.close()
            except (ConnectionClosed, OSError, asyncio.TimeoutError):
                pass
        if pump is not None and not pump.done():
            pump.cancel()
            try:
                await pump
            except (asyncio.CancelledError, Exception):
                # The pump is best effort: it swallows transport errors itself.
                pass

    # -- read loop ---------------------------------------------------------
    async def _read_loop(self) -> None:
        assert self.ws is not None
        try:
            async for raw in self.ws:
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                msg_id = msg.get("id")
                if msg_id is None:
                    continue          # events (e.g. Page.*) are ignored
                fut = self._pending.pop(msg_id, None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
        except (ConnectionClosed, OSError):
            pass
        finally:
            self._mark_dead()

    def _mark_dead(self) -> None:
        if self._dead.is_set():
            return
        self._dead.set()
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(SessionError("session closed"))
        self._pending.clear()


class _CdpError(RuntimeError):
    """Remote-side error returned by a CDP command."""


# ------------------------------------------------------------------- runner
class Runner:
    def __init__(self, script: str, log: RunnerLog, once: bool) -> None:
        self.script, self.log, self.once = script, log, once
        self.sessions: dict[str, CdpSession] = {}
        self._rejected_until: dict[str, float] = {}
        self._stop = asyncio.Event()
        self._install_handlers()

    # -- lifecycle ---------------------------------------------------------
    def _install_handlers(self) -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, self._request_stop, sig)
            except (NotImplementedError, RuntimeError, AttributeError, ValueError):
                # Proactor loop: fall back to the C-level handler.
                try:
                    signal.signal(sig, lambda *_: loop.call_soon_threadsafe(self._request_stop, sig))
                except (ValueError, OSError):
                    pass

    def _request_stop(self, sig: int | None = None) -> None:
        if not self._stop.is_set():
            self.log.status("stop_requested")
        self._stop.set()

    async def run(self) -> int:
        if self.once:
            targets = discover(self.log)
            created = 0
            for target in targets:
                session = CdpSession(target, self.script, self.log)
                try:
                    await session.open()
                    created += 1
                except SessionError as exc:
                    self.log.error("attach failed", exc)
                # Install only: detach the transport without disposing the
                # helper or removing the registration.  The page keeps running
                # the manual UI for this session; nothing here promises the
                # registration outlives the debugger connection.
                await session.aclose()
            self.log.status("once_done", attached=created)
            self.log.status("once_note", persistence="session")
            return EXIT_OK if created else EXIT_FAILED

        self.log.status("watching", interval=DISCOVERY_INTERVAL)
        while not self._stop.is_set():
            await self._sweep()
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=DISCOVERY_INTERVAL)
            except asyncio.TimeoutError:
                pass
        await self.shutdown()
        return EXIT_OK

    async def _sweep(self) -> None:
        # Drop dead transports so their targets can be re-attached.
        for target_id, session in list(self.sessions.items()):
            if session._dead.is_set():
                self.sessions.pop(target_id, None)
                await session.aclose()
                self.log.status("session_released", reason="transport_lost")

        alive = sum(1 for s in self.sessions.values() if not s._dead.is_set())
        if not self.log.quiet:
            self.log.status("sweep", attached=alive)

        for target in discover(self.log):
            if self._stop.is_set():
                return
            if target.target_id in self.sessions:
                continue           # session (and its registration) persists
            if now() < self._rejected_until.get(target.target_id, 0.0):
                continue
            session = CdpSession(target, self.script, self.log)
            try:
                await session.open()
            except SessionError as exc:
                self.log.error("attach failed", exc)
                self._rejected_until[target.target_id] = now() + REJECT_BACKOFF
                await session.aclose()
                continue
            self.sessions[target.target_id] = session

    # -- cleanup -----------------------------------------------------------
    async def shutdown(self) -> None:
        self.log.status("cleanup_start", sessions=len(self.sessions))
        for session in list(self.sessions.values()):
            await self._dispose_and_detach(session)
        self.sessions.clear()
        self.log.status("cleanup_done")

    async def _dispose_and_detach(self, session: CdpSession) -> None:
        """Best-effort detach: dispose helper, remove the document script, close ws.

        Only ``window.__geminiAutoAllowV1?.dispose()`` is invoked on the page;
        nothing else is called and no result content is inspected.
        """
        ws_live = session.ws is not None and not session._dead.is_set()
        if ws_live:
            try:
                await session.call(
                    "Runtime.evaluate",
                    {"expression": f"window.{INSTALL_SENTINEL}?.dispose?.()",
                     "silent": True, "returnByValue": True},
                )
            except (SessionError, RpcTimeout, _CdpError):
                pass
            if session.script_id:
                try:
                    await session.call(
                        "Page.removeScriptToEvaluateOnNewDocument",
                        {"identifier": session.script_id},
                    )
                except (SessionError, RpcTimeout, _CdpError):
                    # Registration died with the session; nothing to remove.
                    pass
        session.script_id = None
        session.installed = False
        await session.aclose()
        self.log.status("session_detached")


# ------------------------------------------------------------------ guard sock
def acquire_guard(port: int = GUARD_ADDRESS[1]) -> socket.socket | None:
    """Bind the loopback instance guard; return None when already owned."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # SO_EXCLUSIVEADDRUSE (Windows) makes a competing binder fail immediately;
    # elsewhere the default bind semantics already reject a live duplicate.
    exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
    if exclusive is not None:
        try:
            sock.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        except OSError:
            pass
    try:
        # Deliberately never listen(): no client can reach this socket.
        sock.bind(GUARD_ADDRESS)
    except OSError as exc:
        sock.close()
        if exc.errno in _REASONS or getattr(exc, "winerror", None) in _REASONS:
            return None
        raise
    return sock


# ----------------------------------------------------------------------- main
def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="run_auto_allow.py",
        description="Install the manual auto-allow helper into the debug-copy "
                    "Gemini page over loopback CDP. Never enables auto mode.",
    )
    parser.add_argument("--once", action="store_true",
                        help="discover once and install on current targets, then exit")
    parser.add_argument("--quiet", action="store_true",
                        help="suppress status lines (errors still go to stderr)")
    return parser.parse_args(argv)


async def _main(ns: argparse.Namespace) -> int:
    log = RunnerLog(quiet=ns.quiet)
    try:
        script = load_script()
    except SystemExit as exc:
        log.error("script load failed", None, detail=exc.code)
        return EXIT_FAILED
    runner = Runner(script, log, once=ns.once)
    try:
        return await runner.run()
    except asyncio.CancelledError:
        await runner.shutdown()
        raise
    except KeyboardInterrupt:
        await runner.shutdown()
        return EXIT_OK
    finally:
        if not ns.once and runner.sessions:
            await runner.shutdown()


def main(argv: list[str] | None = None) -> int:
    ns = parse_args(sys.argv[1:] if argv is None else argv)
    guard = acquire_guard()
    if guard is None:
        RunnerLog(quiet=ns.quiet).status("already_running")
        return EXIT_RUNNING
    try:
        return asyncio.run(_main(ns))
    except KeyboardInterrupt:
        return EXIT_OK
    finally:
        guard.close()


if __name__ == "__main__":
    raise SystemExit(main())
