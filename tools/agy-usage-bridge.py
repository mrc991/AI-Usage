#!/usr/bin/env python3
"""
Local read-only Tailscale HTTP bridge for Antigravity quota via Magpie `agy-tui`
(`magpie quota refresh agy-tui --json`) or official `agy` CLI (`agy usage --output-format json`).

Compliance guarantees:
- Never touches Google OAuth credentials, tokens, or undocumented internal APIs.
- Only invokes unmodified local official `magpie` (which delegates to its `agy-tui` plugin
  running official `agy usage --output-format json`) or official `agy` binary directly.
- Applies single-flight dedup, 5-minute default cache TTL, 60s minimum force cooldown,
  45s timeout, and optional Bearer token authentication.
- Intended strictly for personal single-user access over Tailscale or localhost.
"""

from __future__ import annotations

import argparse
import datetime as dt
import errno
import hmac
import http.server
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def find_executable(candidates: list[str], error_message: str) -> str:
    for candidate in candidates:
        if not candidate:
            continue
        p = Path(candidate).expanduser()
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
    raise FileNotFoundError(error_message)


def find_magpie_binary(explicit: str | None = None) -> str:
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    env_path = os.environ.get("MAGPIE_PATH")
    if env_path:
        candidates.append(env_path)
    which = shutil.which("magpie")
    if which:
        candidates.append(which)

    home = Path.home()
    if sys.platform == "win32":
        candidates.extend(
            [
                str(home / ".local" / "bin" / "magpie.exe"),
                str(home / "AppData" / "Local" / "Programs" / "Magpie" / "magpie.exe"),
            ]
        )
    elif sys.platform == "darwin":
        candidates.extend(
            [
                str(home / ".local" / "bin" / "magpie"),
                "/Applications/Magpie.app/Contents/MacOS/magpie",
                "/opt/homebrew/bin/magpie",
                "/usr/local/bin/magpie",
            ]
        )
    else:
        candidates.extend(
            [
                str(home / ".local" / "bin" / "magpie"),
                "/usr/local/bin/magpie",
                "/usr/bin/magpie",
            ]
        )
    return find_executable(
        candidates,
        "Could not find `magpie` executable. Install Magpie or pass --magpie-path.",
    )


def find_agy_binary(explicit: str | None = None) -> str:
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    env_path = os.environ.get("AGY_PATH")
    if env_path:
        candidates.append(env_path)
    which = shutil.which("agy")
    if which:
        candidates.append(which)

    home = Path.home()
    if sys.platform == "win32":
        candidates.extend(
            [
                str(home / ".local" / "bin" / "agy.exe"),
                str(home / ".local" / "bin" / "agy.cmd"),
            ]
        )
    else:
        candidates.extend(
            [
                str(home / ".local" / "bin" / "agy"),
                "/opt/homebrew/bin/agy",
                "/usr/local/bin/agy",
            ]
        )
    return find_executable(
        candidates,
        "Could not find `agy` executable. Install official Antigravity CLI (>= 1.5.22) or pass --agy-path.",
    )


def detect_tailscale_ipv4(retry_seconds: int = 0) -> str:
    candidates: list[str] = []
    which = shutil.which("tailscale")
    if which:
        candidates.append(which)
    if sys.platform == "darwin":
        candidates.extend(
            [
                "/usr/local/bin/tailscale",
                "/opt/homebrew/bin/tailscale",
                "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            ]
        )
    elif sys.platform == "win32":
        program_files = os.environ.get("ProgramFiles", r"C:\Program Files")
        candidates.append(str(Path(program_files) / "Tailscale" / "tailscale.exe"))

    deadline = time.monotonic() + max(0, retry_seconds)
    while True:
        for binary in candidates:
            p = Path(binary)
            if not p.is_file():
                continue
            try:
                proc = subprocess.run(
                    [str(p), "ip", "-4"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if proc.returncode == 0:
                    for line in proc.stdout.splitlines():
                        ip = line.strip()
                        if ip.startswith("100."):
                            return ip
            except OSError:
                continue
        if time.monotonic() >= deadline:
            break
        time.sleep(2)

    raise RuntimeError(
        "Failed to auto-detect Tailscale IPv4. Pass --host <100.x.x.x> explicitly."
    )


def load_token(args: argparse.Namespace) -> str | None:
    if args.token:
        return args.token.strip() or None
    if args.token_file:
        text = Path(args.token_file).expanduser().read_text(encoding="utf-8").strip()
        return text or None
    env_tok = os.environ.get("AGY_BRIDGE_TOKEN", "").strip()
    return env_tok or None


def make_headless_env(
    temp_dir: Path, custom_home: Path | None
) -> dict[str, str]:
    env = os.environ.copy()
    if sys.platform == "win32":
        stub = temp_dir / "open.cmd"
        stub.write_text("@exit /b 1\r\n", encoding="utf-8")
        browser = str(stub)
        path_key = "Path" if "Path" in env and "PATH" not in env else "PATH"
        env[path_key] = str(temp_dir) + os.pathsep + env.get(path_key, "")
        if custom_home is not None:
            env["USERPROFILE"] = str(custom_home)
            env["HOME"] = str(custom_home)
    else:
        for name in ("open", "xdg-open"):
            stub = temp_dir / name
            stub.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
            stub.chmod(stat.S_IRWXU)
        browser = str(temp_dir / "open")
        env["PATH"] = str(temp_dir) + os.pathsep + env.get("PATH", "")
        if custom_home is not None:
            env["HOME"] = str(custom_home)
    env["BROWSER"] = browser
    if custom_home is not None:
        # Match Magpie agy-tui `agyEnv`: force file-based token inside isolated HOME
        # rather than falling back to the shared macOS Keychain.
        env["SSH_CONNECTION"] = "127.0.0.1 0 127.0.0.1 0"
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
    return env


def parse_json_from_stdout(raw: str) -> Any:
    text = raw.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    for marker in ("[", "{"):
        idx = text.find(marker)
        if idx >= 0:
            try:
                return json.loads(text[idx:])
            except json.JSONDecodeError:
                continue
    return None


def run_magpie_quota_refresh(
    magpie_path: str,
    provider: str,
    account: str | None,
    timeout_sec: int,
) -> tuple[int, dict[str, Any]]:
    """Run `magpie quota refresh <provider> [account] --json` and normalize response."""
    cmd = [magpie_path, "quota", "refresh", provider]
    if account:
        cmd.append(account)
    cmd.append("--json")

    env = os.environ.copy()
    # Ensure ~/.local/bin and Homebrew bin are reachable under launchd minimal PATH.
    extra_dirs = [str(Path.home() / ".local" / "bin")]
    if sys.platform == "darwin":
        extra_dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"])
    path_key = "Path" if sys.platform == "win32" and "Path" in env and "PATH" not in env else "PATH"
    existing = env.get(path_key, "")
    parts = [d for d in extra_dirs if d not in existing.split(os.pathsep)]
    if parts:
        env[path_key] = os.pathsep.join(parts + ([existing] if existing else []))

    try:
        proc = subprocess.run(
            cmd,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return (
            504,
            {"ok": False, "error": f"magpie quota refresh timed out after {timeout_sec}s"},
        )
    except OSError as exc:
        return 502, {"ok": False, "error": f"Failed to launch magpie: {exc}"}

    parsed = parse_json_from_stdout(proc.stdout or "")
    cards: list[dict[str, Any]] = []
    if isinstance(parsed, list):
        cards = [item for item in parsed if isinstance(item, dict)]
    elif isinstance(parsed, dict):
        if isinstance(parsed.get("data"), list):
            cards = [item for item in parsed["data"] if isinstance(item, dict)]
        elif "provider" in parsed:
            cards = [parsed]

    if proc.returncode == 0 and cards:
        has_windows = any(
            isinstance(card.get("windows"), list) and len(card["windows"]) > 0
            for card in cards
        )
        if has_windows:
            return 200, {"object": "list", "data": cards}
        first_err = next(
            (
                str(card.get("error") or card.get("readError") or "").strip()
                for card in cards
                if card.get("error") or card.get("readError")
            ),
            "",
        )
        if first_err:
            return 502, {"ok": False, "error": first_err}

    combined = "\n".join(
        part.strip() for part in (proc.stderr or "", proc.stdout or "") if part.strip()
    )
    lines = [
        line.strip()
        for line in combined.splitlines()
        if line.strip() and "plugin: host starts" not in line
    ]
    message = lines[-1][:240] if lines else f"magpie quota refresh exited with code {proc.returncode}"
    return 502, {"ok": False, "error": message}


def run_agy_usage(
    agy_path: str,
    timeout_sec: int,
    custom_home: Path | None,
) -> tuple[int, dict[str, Any]]:
    """Run official `agy usage --output-format json` and return (http_status, payload)."""
    with tempfile.TemporaryDirectory(prefix="agy-usage-bridge-") as tmp:
        tmp_path = Path(tmp)
        env = make_headless_env(tmp_path, custom_home)
        try:
            proc = subprocess.run(
                [agy_path, "usage", "--output-format", "json"],
                cwd=str(tmp_path),
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return (
                504,
                {"ok": False, "error": f"agy usage timed out after {timeout_sec}s"},
            )
        except OSError as exc:
            return 502, {"ok": False, "error": f"Failed to launch agy: {exc}"}

    raw_stdout = (proc.stdout or "").strip()
    raw_stderr = (proc.stderr or "").strip()
    parsed = parse_json_from_stdout(raw_stdout)
    report = parsed if isinstance(parsed, dict) else None

    if proc.returncode == 0 and report and report.get("status") == "SUCCESS":
        return 200, report

    message = ""
    if report:
        message = str(report.get("error") or report.get("response") or "").strip()
    if not message:
        combined = "\n".join(part for part in (raw_stderr, raw_stdout) if part)
        lowered = combined.lower()
        if any(
            marker in lowered
            for marker in (
                "not logged in",
                "not signed in",
                "unauthenticated",
                "login required",
                "sign in again",
                "invalid_grant",
            )
        ):
            message = "agy needs authentication: run `agy` in terminal to sign in again."
        else:
            lines = [line.strip() for line in combined.splitlines() if line.strip()]
            message = lines[-1][:240] if lines else f"agy exited with code {proc.returncode}"

    return 502, {"ok": False, "error": message}


class QuotaBridgeState:
    def __init__(
        self,
        *,
        source: str,
        binary_path: str,
        magpie_provider: str,
        magpie_account: str | None,
        timeout_sec: int,
        cache_ttl: int,
        min_refresh_interval: int,
        custom_home: Path | None,
        token: str | None,
        plan_label: str | None,
        account_label: str | None,
    ) -> None:
        self.source = source
        self.binary_path = binary_path
        self.magpie_provider = magpie_provider
        self.magpie_account = magpie_account
        self.timeout_sec = timeout_sec
        self.cache_ttl = max(30, cache_ttl)
        self.min_refresh_interval = max(15, min_refresh_interval)
        self.custom_home = custom_home
        self.token = token
        self.plan_label = plan_label
        self.account_label = account_label

        self._lock = threading.Lock()
        self._inflight_event: threading.Event | None = None
        self._cached_payload: dict[str, Any] | None = None
        self._cached_at_mono: float = 0.0
        self._cached_at_iso: str = ""
        self._last_error: tuple[int, dict[str, Any]] | None = None

    def check_auth(self, auth_header: str | None, query_token: str | None) -> bool:
        if not self.token:
            return True
        candidate = ""
        if auth_header:
            parts = auth_header.strip().split(None, 1)
            if len(parts) == 2 and parts[0].lower() == "bearer":
                candidate = parts[1].strip()
        if not candidate and query_token:
            candidate = query_token.strip()
        if not candidate:
            return False
        return hmac.compare_digest(candidate, self.token)

    def _decorate(
        self, payload: dict[str, Any], *, cached: bool, fetched_at: str
    ) -> dict[str, Any]:
        out = dict(payload)
        bridge_meta: dict[str, Any] = {
            "source": "magpie-agy-tui" if self.source == "magpie" else "agy-cli",
            "fetchedAt": fetched_at,
            "cached": cached,
        }
        if self.plan_label:
            bridge_meta["planLabel"] = self.plan_label
        if self.account_label:
            bridge_meta["accountLabel"] = self.account_label
        out["bridge"] = bridge_meta
        return out

    def _fetch_live(self) -> tuple[int, dict[str, Any]]:
        if self.source == "magpie":
            return run_magpie_quota_refresh(
                self.binary_path,
                self.magpie_provider,
                self.magpie_account,
                self.timeout_sec,
            )
        return run_agy_usage(self.binary_path, self.timeout_sec, self.custom_home)

    def get_usage(self, *, force: bool) -> tuple[int, dict[str, Any]]:
        while True:
            wait_event: threading.Event | None = None
            with self._lock:
                now = time.monotonic()
                age = (
                    now - self._cached_at_mono
                    if self._cached_payload is not None
                    else float("inf")
                )
                min_ttl = self.min_refresh_interval if force else self.cache_ttl
                if self._cached_payload is not None and age < min_ttl:
                    return 200, self._decorate(
                        self._cached_payload,
                        cached=True,
                        fetched_at=self._cached_at_iso,
                    )
                if self._inflight_event is not None:
                    wait_event = self._inflight_event
                else:
                    self._inflight_event = threading.Event()
                    self._last_error = None

            if wait_event is not None:
                wait_event.wait(timeout=self.timeout_sec + 5)
                with self._lock:
                    if self._last_error is not None:
                        return self._last_error
                continue

            try:
                status, payload = self._fetch_live()
                fetched_at = utc_now_iso()
                with self._lock:
                    if status == 200:
                        self._cached_payload = payload
                        self._cached_at_mono = time.monotonic()
                        self._cached_at_iso = fetched_at
                        self._last_error = None
                        return 200, self._decorate(
                            payload, cached=False, fetched_at=fetched_at
                        )
                    self._last_error = (status, payload)
                    return status, payload
            finally:
                with self._lock:
                    if self._inflight_event is not None:
                        self._inflight_event.set()
                        self._inflight_event = None


def make_handler(
    state: QuotaBridgeState,
) -> type[http.server.BaseHTTPRequestHandler]:
    class BridgeHandler(http.server.BaseHTTPRequestHandler):
        server_version = "agy-usage-bridge/1.1"

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, format: str, *args: Any) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            sys.stderr.write(
                f"[{utc_now_iso()}] {self.address_string()} {self.command} {parsed.path}\n"
            )

        def do_GET(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path.rstrip("/") or "/"
            query = urllib.parse.parse_qs(parsed.query)

            if path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "service": "agy-usage-bridge",
                        "source": state.source,
                    },
                )
                return

            if path not in ("/usage", "/v1/magpie/quotas"):
                self._send_json(
                    404, {"ok": False, "error": "Not found. Use /usage or /health."}
                )
                return

            query_token = query.get("token", [None])[0]
            if not state.check_auth(self.headers.get("Authorization"), query_token):
                self._send_json(401, {"ok": False, "error": "Unauthorized"})
                return

            force_raw = (query.get("force", ["0"])[0] or "").lower()
            force = force_raw in ("1", "true", "yes")
            status, payload = state.get_usage(force=force)
            self._send_json(status, payload)

    return BridgeHandler


def bind_server_with_retry(
    host: str,
    port: int,
    handler_cls: type[http.server.BaseHTTPRequestHandler],
    retry_seconds: int,
) -> http.server.ThreadingHTTPServer:
    deadline = time.monotonic() + max(0, retry_seconds)
    while True:
        try:
            return http.server.ThreadingHTTPServer((host, port), handler_cls)
        except OSError as exc:
            if exc.errno == errno.EADDRNOTAVAIL and time.monotonic() < deadline:
                time.sleep(2)
                continue
            raise


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Local read-only Tailscale HTTP bridge for Magpie agy-tui or official agy CLI."
    )
    parser.add_argument(
        "--source",
        choices=("magpie", "agy"),
        default="magpie",
        help="Quota source: 'magpie' runs `magpie quota refresh agy-tui --json` (default); 'agy' runs `agy usage --output-format json`.",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Bind IP address (default: 127.0.0.1; use --tailscale or pass your 100.x.x.x Tailscale IP).",
    )
    parser.add_argument(
        "--tailscale",
        action="store_true",
        help="Auto-detect and bind to this machine's Tailscale IPv4 address (100.x.x.x).",
    )
    parser.add_argument("--port", type=int, default=18765, help="Listen port (default: 18765).")
    parser.add_argument("--magpie-path", default=None, help="Explicit path to `magpie` binary.")
    parser.add_argument(
        "--magpie-provider",
        default="agy-tui",
        help="Magpie quota provider name (default: agy-tui).",
    )
    parser.add_argument(
        "--magpie-account",
        default=None,
        help="Optional Magpie account selector when refreshing a specific account.",
    )
    parser.add_argument("--agy-path", default=None, help="Explicit path to official `agy` binary.")
    parser.add_argument(
        "--home",
        default=None,
        help="Optional isolated HOME directory for --source agy (automatically enables Magpie agyEnv isolation).",
    )
    parser.add_argument("--token", default=None, help="Optional Bearer token for /usage.")
    parser.add_argument(
        "--token-file",
        default=None,
        help="Read Bearer token from a local 0600 file (recommended).",
    )
    parser.add_argument(
        "--plan",
        default=None,
        help="Optional plan label shown on card (e.g. 'Google AI Pro').",
    )
    parser.add_argument(
        "--label",
        default=None,
        help="Optional account label or email shown on card.",
    )
    parser.add_argument("--cache-ttl", type=int, default=300, help="Cache TTL in seconds (default: 300).")
    parser.add_argument(
        "--min-refresh-interval",
        type=int,
        default=60,
        help="Minimum interval in seconds even when ?force=1 is requested (default: 60).",
    )
    parser.add_argument("--timeout", type=int, default=45, help="Subprocess timeout in seconds (default: 45).")
    parser.add_argument(
        "--bind-retry-seconds",
        type=int,
        default=30,
        help="Retry waiting for Tailscale interface at boot (default: 30s).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.source == "magpie":
        binary_path = find_magpie_binary(args.magpie_path)
    else:
        binary_path = find_agy_binary(args.agy_path)

    host = (
        detect_tailscale_ipv4(retry_seconds=args.bind_retry_seconds)
        if args.tailscale
        else args.host
    )
    custom_home = Path(args.home).expanduser().resolve() if args.home else None
    if custom_home is not None and not custom_home.is_dir():
        raise SystemExit(f"--home directory does not exist: {custom_home}")

    token = load_token(args)
    state = QuotaBridgeState(
        source=args.source,
        binary_path=binary_path,
        magpie_provider=args.magpie_provider,
        magpie_account=args.magpie_account,
        timeout_sec=args.timeout,
        cache_ttl=args.cache_ttl,
        min_refresh_interval=args.min_refresh_interval,
        custom_home=custom_home,
        token=token,
        plan_label=args.plan,
        account_label=args.label,
    )

    server = bind_server_with_retry(
        host, args.port, make_handler(state), args.bind_retry_seconds
    )
    auth_mode = "Bearer token enabled" if token else "no auth (Tailscale/private network only)"
    print(
        f"agy-usage-bridge listening on http://{host}:{args.port}/usage "
        f"(source={args.source}; {auth_mode}; bin={binary_path})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
