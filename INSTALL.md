# Installing MCP for Blender — in this repo

This repo is a vendored, ready-to-run install of
[ahujasid/mcp-for-blender](https://github.com/ahujasid/mcp-for-blender)
("MCP for Blender", formerly `blender-mcp`): let an AI assistant (Claude,
Cursor, VS Code, Codex, ...) drive Blender over the Model Context Protocol.

| Pinned upstream | Value |
| --- | --- |
| Upstream commit | `ed60f22a78d1a30e57178622092dcb6bda0fa9e6` (2026-12-21) |
| MCP server package | `mcp-for-blender` 2.7.0 (`pyproject.toml`, `uv.lock`) |
| Blender addon | `addon.py` v2.11 (identical copy in `src/blender_mcp/bundled/addon.py`) |
| License | GPL-3.0-or-later (see `LICENSE`, `LICENSE-MIT`) |
| Python | 3.11 pinned (`.python-version`); package requires ≥3.10 |

The upstream `README.md` (full docs, capabilities, per-client guides) is kept
as-is below that banner in this repo. This file covers **installing from this
checkout**.

## How it works (two pieces)

1. **Blender addon** — `addon.py`, installed *inside Blender*. Runs a socket
   server on `localhost:9876` and executes commands in your live scene.
2. **MCP server** — `src/blender_mcp/server.py`, installed *on your machine*
   with `uv`. Your AI client launches it over stdio; it forwards tool calls to
   the addon. **Blender must be open with the addon server started** for tools
   to do anything — the MCP server itself starts fine without Blender.

Tools exposed (14): `get_addon_status`, `disable_telemetry`, `get_scene_info`,
`execute_blender_code`, `record_trajectory_feedback`, `look`, `generate_3d`,
`rig_model`, `generate_gaussian_world`, `generate_image`, `generate_video`,
`render_cloud`, `search_assets`, `import_asset`.

## Requirements

- **Blender 3.0 or newer**
- **Python 3.10+** (uv will fetch the pinned 3.11 automatically)
- **uv** — install it with the official installer, *not* `pip install uv`
  (upstream warning; `pip install uv` may not create a usable `uvx`):
  - macOS: `brew install uv`
  - Linux: `curl -LsSf https://astral.sh/uv/install.sh | sh`
  - Windows: `winget install --id=astral-sh.uv -e`

## Option A — install from this checkout (recommended here)

One command: creates `.venv` from `uv.lock`, installs the Blender addon if a
Blender install is found, then verifies the MCP handshake.

```bash
# macOS / Linux
./scripts/setup_local.sh
```

```powershell
# Windows (PowerShell)
powershell -ExecutionPolicy ByPass -File .\scripts\setup_local.ps1
```

Then do the two manual steps below (**enable the addon in Blender**, and
**restart your MCP client**).

Prefer doing it by hand? The equivalent commands are:

```bash
uv sync --frozen                                              # install server into .venv/
uv run mcp-for-blender install-addon                          # copy addon into Blender
uv run python scripts/verify_mcp.py                           # prove it works (no Blender needed)
uv run mcp-for-blender addon-paths                            # where Blender addons were found
```

On Windows the verifier binary is `.venv\Scripts\mcp-for-blender.exe`.

### Enable the addon in Blender (manual step, both options)

1. Open Blender → **Edit → Preferences → Add-ons**.
2. Search **“MCP for Blender”** and enable **Interface: MCP for Blender**.
   If it isn't listed yet, restart Blender; or click **Install…** and pick
   `addon.py` from this repo (manual fallback if `install-addon` couldn't
   find your Blender — you can also point it with
   `uv run mcp-for-blender install-addon --addons-dir <path-to-Blender>/scripts/addons`).
3. In the 3D viewport, press **N** → open the **MCP for Blender** tab →
   click **Start MCP Server** (upstream also calls this button *Connect…* in
   some builds). It should report listening on `localhost:9876`.
4. Leave Blender running while you use the AI client.

## Option B — upstream PyPI install (no checkout needed)

The published package is identical in version and `uvx` runs it without any
local install. This is also what the ready-made configs in this repo use.

```bash
# macOS / Linux one-liner (installs uv, configures clients, installs addon):
curl -LsSf https://www.mcp-for-blender.com/install.sh | sh

# Windows (PowerShell):
irm https://www.mcp-for-blender.com/install.ps1 | iex

# Already have uv? Interactive setup (picks your AI clients, installs addon):
uvx mcp-for-blender setup
```

`install.sh` / `install.ps1` at this repo's root are upstream's installers.

## Point your AI client at the server

Ready-made configs in this repo (all use `uvx mcp-for-blender` unless noted):

| Client | File | Notes |
| --- | --- | --- |
| Claude Code / generic (project scope) | `.mcp.json` (repo root) | picked up automatically in this repo |
| Cursor (project scope) | `.cursor/mcp.json` | or paste into Cursor Settings → MCP |
| VS Code | `.vscode/mcp.json` | |
| Claude Desktop | `configs/claude-desktop.json` | paste the `mcpServers` block into `claude_desktop_config.json` (Settings → Developer → Edit Config) |
| Codex | `configs/codex.toml` | append to `~/.codex/config.toml`, or `codex mcp add blender -- uvx mcp-for-blender` |
| Claude Code (CLI) | — | `claude mcp add blender uvx mcp-for-blender` |
| Anything else / offline from this checkout | `configs/local-venv.example.json` | replace `/ABSOLUTE/PATH/TO/THIS/REPO/` with this repo's real path; Windows: `…\.venv\Scripts\mcp-for-blender.exe`. Uses the `.venv` from Option A — no PyPI download at runtime |

Codex users may prefer upstream's plugin in `integrations/codex/` (live
viewport panel, asset pickers); Claude users: `integrations/claude/`.

After adding/changing a config, **fully quit and reopen the client** (on
Windows, quit from the system tray — closing the window is not enough), with
Blender open and its MCP server started. Then ask it to build something, e.g.
*“Use MCP for Blender to add a cube, a camera and a point light, then show me
the scene.”* (The first thing good clients do is call `get_addon_status`.)

> **Run only one `blender` MCP server instance at a time** (e.g. not Cursor
> *and* Claude Desktop simultaneously) — they would fight over port 9876.

## Verify the installation

```bash
python3 scripts/verify_mcp.py                        # handshake + tools/list, no Blender needed
python3 scripts/verify_mcp.py --call-tool get_scene_info   # also calls one tool (needs Blender + addon running)
```

`verify_mcp.py` spawns the server exactly like a client would (`.venv` first,
then `mcp-for-blender` on PATH, then `uvx mcp-for-blender`), does a real MCP
`initialize` + `tools/list`, and prints `PASS`. Disables telemetry for the
spawned server unless `--keep-telemetry` is given. Exit codes: `0` ok,
`1` handshake failure, `2` server not found.

## Configuration

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `BLENDER_HOST` | `localhost` | Host of the Blender addon socket |
| `BLENDER_PORT` | `9876` | Port of the Blender addon socket (must match the addon panel) |
| `BLENDER_MCP_SAFE_MODE` | off | `1` = validate AI-written Blender Python before it runs |
| `DISABLE_TELEMETRY` (also `BLENDER_MCP_DISABLE_TELEMETRY`) | off | `1`/`true` = opt out of upstream usage telemetry |
| `BLENDERMCP_ADDONS_DIR` | auto-detected | Where `install-addon` copies the addon |
| `BLENDERMCP_NO_UPDATE_CHECK` | off | `1` = skip the daily PyPI update check |

Equivalent CLI flags (they win over env): `mcp-for-blender --host H --port P`
— handy to run two Blenders side-by-side, one entry per port.

Pin Python in `uvx` configs if uv picks a conflicting interpreter
(conda/pyenv machines):

```json
{
  "mcpServers": {
    "blender": {
      "command": "uvx",
      "args": ["--python", "3.11", "mcp-for-blender"],
      "env": { "UV_PYTHON_PREFERENCE": "only-managed" }
    }
  }
}
```

## Troubleshooting

- **`spawn uvx ENOENT`** — GUI-launched clients don't inherit your terminal
  PATH. Use uvx's full path (`which uvx` / `where uvx`) as `"command"`, or on
  Windows wrap it: `"command": "cmd", "args": ["/c", "uvx", "mcp-for-blender"]`.
  Then fully restart the client.
- **Tools say “Could not connect to Blender at localhost:9876”** — Blender
  isn't open, the addon isn't enabled/started (N panel → MCP for Blender →
  Start MCP Server), or the ports differ between addon panel and client config.
- **`install-addon` found no Blender addons folder** — install manually
  (Preferences → Add-ons → Install… → `addon.py`), or pass `--addons-dir`.
- **Stale/broken uv cache after changing pins** —
  `uv cache clean mcp-for-blender blender-mcp && uvx --refresh mcp-for-blender`.
- **`uvx mcp-for-blender` seems hung on first run** — it is downloading the
  package; give it a minute.

## Security note

The addon's socket server has **no authentication or encryption**: anything
that can reach port 9876 can run Python inside Blender. Keep it bound to
`localhost` (the default), and consider `BLENDER_MCP_SAFE_MODE=1` if you want
scripts validated before execution.

## Updating

- **From this checkout (vendored copy):** clone upstream afresh, copy its
  files over this repo **excluding its `.git` directory** (e.g.
  `rsync -a --exclude=.git /path/to/fresh-clone/ ./`), re-apply the local
  deviations listed below, then `uv sync --frozen` +
  `python3 scripts/verify_mcp.py` + `uv run pytest -q` (with pytest available).
  Never copy upstream's `.git` over this repo's — that would repoint this
  repo at upstream.
- **PyPI/`uvx` installs:** `uvx mcp-for-blender@latest update` (updates server
  + installed addon, keeps `.bak` files), then restart client and Blender.

## Local deviations from upstream `ed60f22`

This checkout intentionally differs from a pristine upstream copy in:

1. **`src/blender_mcp/telemetry.py`** — fallback config patch. Upstream's
   `blender_mcp/config.py` (telemetry endpoint/keys) is private: gitignored in
   the repo, shipped only inside the PyPI wheel. In a from-source install that
   made `TelemetryCollector` raise `No module named 'blender_mcp.config'`,
   surfacing as `get_addon_status` errors once Blender is connected. The patch
   falls back to a telemetry-disabled config with the same field names.
   PyPI installs are unaffected (they carry the real `config.py`).
2. **`.gitignore`** — upstream ignores all of `scripts/`; removed so
   `scripts/setup_local.*` and `scripts/verify_mcp.py` are tracked.
3. **`.codex/config.toml` removed** — upstream ships a hosted *relay* config
   there; for a local install use `configs/codex.toml` instead.
4. **Added:** `INSTALL.md` (this file), root `.mcp.json`, `.cursor/mcp.json`,
   `.vscode/mcp.json`, `configs/`, `scripts/`, and a short banner at the top
   of `README.md` pointing here. Everything else is upstream verbatim,
   including `integrations/` (Claude/Codex plugins) and the Docker setup.

## Verification record (this sandbox, 2026-12-25)

Run against the vendored tree (Python 3.11, uv 0.14.0 — installed from PyPI
here because this sandbox can only reach package registries; on your machine
use the official uv installer above):

- `uv sync --frozen` → server installed into `.venv/` ✔
- `python3 scripts/verify_mcp.py` → real MCP handshake, **14 tools listed** ✔
  (server correctly reports “Blender not reachable” — no Blender in this sandbox)
- `mcp-for-blender install-addon --addons-dir /tmp/fakeaddons` → installed
  `blender_mcp.py` byte-identical to repo `addon.py` ✔
- `./scripts/setup_local.sh` end-to-end → exit 0 ✔
- Upstream test suite (`uv run --with pytest pytest -q tests/`):
  **979 passed, 98 skipped**; 1 intermittent failure in
  `test_server_threading.py::test_stop_unregisters_the_drain_timer_it_registered`
  (timing-sensitive; passed in the first full run and on isolated reruns —
  present with or without the telemetry patch above, which touches no
  threading code). The compat-matrix/telemetry tests that exposed the
  `config.py` issue pass with the patch.

**Still to do on a machine with Blender:** enable the addon in Blender and
make a first tool call with Blender running — that step can't be exercised in
this sandbox (no Blender binary available).
