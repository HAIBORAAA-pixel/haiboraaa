# Office Studio 3D — Architecture & Status

**Governing principle:** one central brain runs the company, many specialised brains execute, a verification system reviews everything, and durable memory prevents lost work.

```
 ┌─────────────── Clients (all optional — the company runs without them) ───────────────┐
 │  3D Office UI (existing/planned)   Monitor dashboard (/public)   CLI   Claude Desktop │
 │            │  REST + SSE /api/events            │                       │ MCP stdio   │
 └────────────┼────────────────────────────────────┼───────────────────────┼─────────────┘
              ▼                                    ▼                       ▼
 ┌──────────────────────────── backend/ (Node ≥22, headless) ─────────────────────────────┐
 │ Chief Intelligence (chief.js) — route · plan · assign · review every task             │
 │ Scheduler (scheduler.js) — priorities · deps · concurrency · RAM guard · cancellation │
 │ Worker (tasks/worker.js) — step loop · handoff on failover · revision loop            │
 │ Persistent Task Engine (tasks/engine.js) — leases · hash-chained checkpoints ·        │
 │     operations ledger (at-most-once side effects) · Git snapshot refs                 │
 │ Reviewer (tasks/review.js + verifiers.js) — objective checks + LLM review, no self-   │
 │     approval, never approves unverified work                                          │
 │ Approvals (approvals.js) · Policy (policy.js) · Agents (agents.js) · Memory           │
 │ Audit log (audit.js, hash chain) · Metrics (metrics.js)                               │
 │ Model Gateway (gateway/gateway.js) — STRICT ZERO-COST, cooldowns, failover            │
 └──────────────────────────────────────┬─────────────────────────────────────────────────┘
                                        │ OpenAI-compatible HTTP
           ┌────────────────────────────┼────────────────────────────┐
           ▼                            ▼                            ▼
   OmniRoute :20128 (strict,      Gemini direct (only if       llama.cpp :8080
   auto/*:free → Groq, …)         owner-verified no-billing)   (local GGUF, 1 slot)
                        SQLite (WAL) data/office-studio.db — single source of truth
```

## Key design decisions

| Decision | Why |
|---|---|
| Node.js + built-in `node:sqlite` | Same runtime OmniRoute needs; zero native builds on Windows; WAL lets the backend and MCP server share one DB safely. |
| Agent identity ≠ model | `agents` table holds identity, instructions, permissions; `model_policy` is only a preference. Changing a model never touches memory or permissions (tested). |
| Failover at the gateway, **checkpoint at the engine** | Before switching models, the worker verifies the checkpoint chain and writes a `handoff` checkpoint with a summary; the next model gets only the completed steps, so nothing is redone. |
| Leases instead of "running" flags | A crashed process's lease expires and another process resumes from the last checkpoint (tested with a real `SIGKILL`). |
| Operations ledger | Any external side effect (email, upload, CAD save, …) goes through `runOperation()` with an idempotency key. An interrupted op is verified, never blindly repeated; if it can't be verified, the task goes to `needs_owner`. |
| Review cannot be bypassed | Failing objective check → rejected even if the LLM reviewer says "approve". No checks + no reviewer → `needs_review` (manual), never auto-approved. |
| Approvals bound to sha256(payload) + destination, single-use, expiring, owner-only | Prevents "approve everything" and prevents agents/MCP clients approving for themselves. |
| Personal vs company memory | `personal` scope readable only by owner, Chief, personal-department agents, or explicit owner grants. `local-only` tasks are routed only to local models. |

## Task lifecycle

`pending → running → in_review → approved`
with branches: `changes_requested` (revision step appended, loops to running) · `waiting_for_model` (safe pause, resumes after cooldown) · `needs_review` (manual/MCP reviewer) · `needs_owner` (unknown external op, corrupted checkpoint, policy block) · `failed` (out of attempts) · `cancelled` · `blocked` (dependency failed).

## Status matrix (honest)

| Area | Status | Notes |
|---|---|---|
| Persistent Task Engine (checkpoints, leases, resume after crash, idempotent ops, Git snapshot refs) | **Implemented + tested** | `test/acceptance.test.js`, `test/runtime.test.js` |
| Model Gateway: free-only policy, failover, cooldowns persisted, actual-model logging, local-only privacy | **Implemented + tested** (against mock HTTP providers) | Not yet run against real OmniRoute/Groq/Gemini — needs your keys (Phase 2–4). |
| Mandatory review (verifiers + Chief LLM review + optional independent reviewer), revision loop | **Implemented + tested** | Verifiers: contains, regex, numeric_answer, json, file_exists, file_sha256, allow-listed command, custom. |
| Owner approvals & sensitive-action policy | **Implemented + tested** | Dashboard approve buttons: Planned (API exists). |
| Memory (agent/company/project/task/personal × working/episodic/semantic/procedural, grants) | **Implemented + tested** | Retrieval is keyword-based; embeddings/semantic search: Planned. |
| Scheduler (priority, deps, concurrency, RAM guard, cancellation, shared local slot) | **Implemented + tested** | GPU VRAM is reported via `nvidia-smi` (doctor) but not yet used for admission control: Experimental. |
| Audit log (hash chain) + agent metrics | **Implemented + tested** | |
| Office Studio MCP Server (8 tools, per-client permission profiles) | **Implemented + tested over real stdio with the MCP SDK client** | Claude Desktop itself: **manual test pending** (acceptance #11, see SETUP-WINDOWS). |
| HTTP API + SSE + monitor dashboard | **Implemented + tested** | |
| Chief planning & routing | **Implemented** (LLM plan with safe fallback; keyword router incl. Arabic) | Quality depends on the free model used: Experimental. |
| 3D office integration | **Missing here** | No 3D code in this repo. Contract ready: `GET /api/status`, `GET /api/events`. |
| Personal chat UI, file upload, voice (whisper.cpp / Piper) | **Planned** (Phase 1–2) | |
| Study engine (lecture analysis, exams, weakness tracking) | **Planned** (Phase 6) | `tutor` agent + `study` routing exist. |
| Windows Computer Operator (UI Automation) | **Planned** (Phase 5) | Must run as a separate local runtime on Windows; will use the approvals + operations ledger. |
| AutoCAD / SolidWorks agents | **Planned** (Phase 7) | `engineer` agent exists; real connectors need your installed versions (.NET API / COM). |

## Mandatory acceptance tests (§17)

| # | Test | Status |
|---|---|---|
| 1 | Task on a free model | ✅ automated |
| 2 | Simulated quota exhaustion | ✅ automated (HTTP 429 RESOURCE_EXHAUSTED) |
| 3 | Failover to alternate model | ✅ automated |
| 4 | Continue without losing files/steps | ✅ automated (file hashes verified) |
| 5 | Restart & recover | ✅ automated (child process `SIGKILL`) |
| 6 | No duplicate operations | ✅ automated (steps + external ops) |
| 7 | Detect deliberate error | ✅ automated |
| 8 | Return for correction | ✅ automated |
| 9 | Chief reviews final result | ✅ automated |
| 10 | Block unauthorised paid calls | ✅ automated (0 requests reach the paid mock) |
| 11 | MCP from Claude Desktop | 🟡 automated over stdio with the MCP SDK; **manual Claude Desktop check pending** |
| 12 | Backend continues with UI closed | ✅ automated (headless HTTP) |

Run: `cd backend && npm install && npm test`.
