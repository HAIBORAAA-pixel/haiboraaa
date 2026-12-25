# Install MCP for Blender from THIS checkout (Windows).
#
#   powershell -ExecutionPolicy ByPass -File .\scripts\setup_local.ps1
#
# Steps: check for uv -> `uv sync --frozen` (creates .venv from uv.lock)
# -> copy the Blender addon if a Blender install is found -> verify the
# MCP handshake. Afterwards: enable the addon in Blender (see INSTALL.md)
# and restart your MCP client.
$ErrorActionPreference = "Stop"

Set-Location (Split-Path $PSScriptRoot -Parent)

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Error @"
uv not found. Install it first (official installer, not pip):
  winget install --id=astral-sh.uv -e
Then open a new terminal and re-run this script.
"@
    exit 1
}

Write-Host "==> Installing the MCP server into .venv (uv sync --frozen)..."
uv sync --frozen
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "==> Installing the Blender addon (skipped gracefully if Blender is not found)..."
uv run mcp-for-blender install-addon
if ($LASTEXITCODE -ne 0) {
    Write-Warning "Addon install did not find a Blender addons folder. Install manually later: Blender > Edit > Preferences > Add-ons > Install... > addon.py"
}

Write-Host "==> Verifying the MCP server..."
uv run python scripts/verify_mcp.py
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

@"

Done. Remaining manual steps:
  1. Open Blender > Edit > Preferences > Add-ons, enable "Interface: MCP for Blender"
     (search "MCP for Blender"; restart Blender if it does not appear yet).
  2. In the 3D viewport press N > "MCP for Blender" tab > Start MCP Server
     (listens on localhost:9876 by default).
  3. Fully quit and reopen your MCP client (Claude Desktop / Cursor / VS Code / Codex...)
     using one of the ready-made configs in configs/ (or .mcp.json / .cursor/mcp.json /
     .vscode/mcp.json in this repo). If the client cannot find uvx, use its full path
     (run: where uvx) - on Windows Cursor examples wrap it as cmd /c uvx.
     Run only ONE blender MCP server instance at a time.
  4. Ask your AI to build something in Blender.
"@
