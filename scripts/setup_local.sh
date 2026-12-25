#!/usr/bin/env bash
# Install MCP for Blender from THIS checkout (macOS/Linux).
#
#   ./scripts/setup_local.sh
#
# Steps: check for uv -> `uv sync --frozen` (creates .venv from uv.lock)
# -> copy the Blender addon if a Blender install is found -> verify the
# MCP handshake. Afterwards: enable the addon in Blender (see INSTALL.md)
# and restart your MCP client.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v uv >/dev/null 2>&1; then
    echo "error: uv not found. Install it first (official installer, not pip):" >&2
    echo "  macOS:  brew install uv" >&2
    echo "  Linux:  curl -LsSf https://astral.sh/uv/install.sh | sh" >&2
    echo "  Windows: winget install --id=astral-sh.uv -e" >&2
    echo "Then open a new terminal and re-run this script." >&2
    exit 1
fi

echo "==> Installing the MCP server into .venv (uv sync --frozen)..."
uv sync --frozen

echo "==> Installing the Blender addon (skipped gracefully if Blender is not found)..."
if ! uv run mcp-for-blender install-addon; then
    echo "warning: addon install did not find a Blender addons folder." >&2
    echo "Install it manually later: Blender > Edit > Preferences > Add-ons > Install... > addon.py" >&2
fi

echo "==> Verifying the MCP server..."
uv run python scripts/verify_mcp.py

cat <<'EOF'

Done. Remaining manual steps:
  1. Open Blender > Edit > Preferences > Add-ons, enable "Interface: MCP for Blender"
     (search "MCP for Blender"; restart Blender if it does not appear yet).
  2. In the 3D viewport press N > "MCP for Blender" tab > Start MCP Server
     (listens on localhost:9876 by default).
  3. Fully quit and reopen your MCP client (Claude Desktop / Cursor / VS Code / Codex...)
     using one of the ready-made configs in configs/ (or .mcp.json / .cursor/mcp.json /
     .vscode/mcp.json in this repo). Run only ONE blender MCP server instance at a time.
  4. Ask your AI to build something in Blender.
EOF
