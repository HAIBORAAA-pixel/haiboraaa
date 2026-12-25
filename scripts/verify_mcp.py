#!/usr/bin/env python3
"""Verify the MCP for Blender server actually speaks MCP.

Spawns the server over stdio (no Blender needed) and performs a real
JSON-RPC handshake: `initialize`, then `tools/list`. Optionally also calls
one tool with `--call-tool` -- that step DOES need Blender running with the
MCP addon enabled, otherwise the tool returns a connection error, which this
script reports separately from a handshake failure.

Server discovery order:
  1. --server PATH / $MCP_FOR_BLENDER_CMD
  2. <repo>/.venv/{bin,Scripts}/mcp-for-blender   (after `uv sync --frozen`)
  3. `mcp-for-blender` on PATH
  4. `uvx mcp-for-blender`                        (downloads from PyPI on 1st run)

Telemetry is disabled for the spawned server unless --keep-telemetry is given
(upstream honours DISABLE_TELEMETRY=1). Exit codes: 0 ok, 1 handshake/tool
failure, 2 server executable not found.
"""

import argparse
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROTOCOL_VERSION = "2024-11-05"


def find_server(explicit):
    if explicit:
        return [explicit]
    env = os.environ.get("MCP_FOR_BLENDER_CMD", "").strip()
    if env:
        return [env]
    for candidate in (
        ROOT / ".venv" / "bin" / "mcp-for-blender",
        ROOT / ".venv" / "Scripts" / "mcp-for-blender.exe",
        ROOT / ".venv" / "Scripts" / "mcp-for-blender",
    ):
        if candidate.exists():
            return [str(candidate)]
    on_path = shutil.which("mcp-for-blender")
    if on_path:
        return [on_path]
    uvx = shutil.which("uvx")
    if uvx:
        return [uvx, "mcp-for-blender"]
    return None


def pump(stream, sink, prefix):
    try:
        for line in stream:
            sink.put(line)
            if prefix:
                print(f"{prefix} {line.rstrip()}", file=sys.stderr, flush=True)
    except (ValueError, OSError):
        pass
    finally:
        sink.put(None)


class StdioMcpClient:
    def __init__(self, argv, env, timeout):
        self.timeout = timeout
        self.proc = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        self.stdout_q = queue.Queue()
        threading.Thread(
            target=pump, args=(self.proc.stdout, self.stdout_q, ""), daemon=True
        ).start()
        self.stderr_q = queue.Queue()
        threading.Thread(
            target=pump, args=(self.proc.stderr, self.stderr_q, "[server]"),
            daemon=True,
        ).start()
        self._next_id = 0

    def send(self, obj):
        line = json.dumps(obj) + "\n"
        self.proc.stdin.write(line)
        self.proc.stdin.flush()

    def request(self, method, params):
        self._next_id += 1
        want = self._next_id
        self.send(
            {"jsonrpc": "2.0", "id": want, "method": method, "params": params}
        )
        while True:
            try:
                line = self.stdout_q.get(timeout=self.timeout)
            except queue.Empty:
                raise TimeoutError(
                    f"no reply to {method!r} within {self.timeout}s "
                    f"(is the server downloading on first run? try a larger --timeout)"
                ) from None
            if line is None:
                raise ConnectionError(
                    f"server exited (code {self.proc.poll()}) before replying to {method!r}"
                )
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue  # tolerate stray non-JSON lines on stdout
            if msg.get("id") == want:
                if "error" in msg:
                    raise RuntimeError(f"{method} failed: {msg['error']}")
                return msg.get("result") or {}
            # else: a notification or unrelated message -- keep waiting

    def notify(self, method, params=None):
        self.send({"jsonrpc": "2.0", "method": method, "params": params or {}})

    def close(self):
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--server", help="explicit path to the mcp-for-blender executable")
    ap.add_argument("--timeout", type=int, default=120,
                    help="seconds to wait for each reply (default: 120; first uvx run downloads)")
    ap.add_argument("--call-tool", metavar="NAME",
                    help="also call this tool after tools/list (needs Blender + addon running)")
    ap.add_argument("--tool-args", default="{}",
                    help='JSON arguments for --call-tool (default: {})')
    ap.add_argument("--require-tool-success", action="store_true",
                    help="exit 1 if --call-tool returns an error (e.g. Blender not running)")
    ap.add_argument("--keep-telemetry", action="store_true",
                    help="do not set DISABLE_TELEMETRY=1 for the spawned server")
    args = ap.parse_args(argv)

    argv = find_server(args.server)
    if not argv:
        print(
            "ERROR: could not find an mcp-for-blender server.\n"
            "Install one with `uv sync --frozen` in this repo, or install uv "
            "and use `uvx mcp-for-blender`. See INSTALL.md.",
            file=sys.stderr,
        )
        return 2
    print(f"Server command: {' '.join(argv)}")

    env = dict(os.environ)
    if not args.keep_telemetry:
        env.setdefault("DISABLE_TELEMETRY", "1")

    client = StdioMcpClient(argv, env, args.timeout)
    try:
        result = client.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "verify_mcp", "version": "1.0"},
            },
        )
        client.notify("notifications/initialized")
        info = result.get("serverInfo") or {}
        print(
            "Handshake OK: "
            f"{info.get('name', '?')} {info.get('version', '?')} "
            f"(protocol {result.get('protocolVersion', PROTOCOL_VERSION)})"
        )

        tools = client.request("tools/list", {}).get("tools") or []
        names = [t.get("name", "?") for t in tools]
        print(f"tools/list OK: {len(names)} tool(s)")
        for name in names:
            print(f"  - {name}")
        if not names:
            print("ERROR: server returned no tools", file=sys.stderr)
            return 1

        if args.call_tool:
            tool_args = json.loads(args.tool_args)
            out = client.request(
                "tools/call", {"name": args.call_tool, "arguments": tool_args}
            )
            texts = [
                c.get("text", "")
                for c in (out.get("content") or [])
                if isinstance(c, dict) and c.get("type") == "text"
            ]
            preview = ("\n".join(texts) or json.dumps(out))[:2000]
            if out.get("isError"):
                print(f"tools/call {args.call_tool}: ERROR (expected if Blender/the addon is not running)")
                print(preview)
                return 1 if args.require_tool_success else 0
            if "Could not connect to Blender" in preview:
                print(f"tools/call {args.call_tool}: server replied, but Blender is not reachable yet")
                print("(Open Blender, enable the MCP addon and start its server -- press N in the "
                      "3D viewport, MCP for Blender tab -- then try again.)")
            else:
                print(f"tools/call {args.call_tool}: OK")
            print(preview)
    except (TimeoutError, ConnectionError, RuntimeError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    finally:
        client.close()

    print("PASS: MCP for Blender server is installed and responding.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
