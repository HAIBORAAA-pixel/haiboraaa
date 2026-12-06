# Office Studio 3D — AI Company Core

A headless backend for a virtual company staffed by AI agents. A **Chief Intelligence** plans and assigns work, specialist agents carry it out on free or local models, every result goes through **mandatory review**, and a **Persistent Task Engine** saves checkpoints so work resumes after quota exhaustion, provider outages, crashes or reboots. Nothing costs money unless the owner explicitly approves it.

> عقل مركزي واحد يدير الشركة، وعقول متعددة تنفّذ، ونظام تحقّق يراجع كل شيء، وذاكرة دائمة تمنع ضياع العمل.

## Quick start

```bash
cd backend
npm install
npm test        # 24 tests, including all automatable acceptance tests
npm run demo    # watch the company work against simulated providers → http://127.0.0.1:4319
```

For real providers (OmniRoute + Groq, optional Gemini, local llama.cpp) and Claude Desktop, see **[docs/SETUP-WINDOWS.md](docs/SETUP-WINDOWS.md)**.

## Documents

| | |
|---|---|
| [docs/PHASE0-AUDIT.md](docs/PHASE0-AUDIT.md) | Audit of the repo, OmniRoute (verified against its source) and Gemini terms |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architecture, design decisions, **Implemented / Experimental / Planned / Missing** matrix, acceptance-test status |
| [docs/SETUP-WINDOWS.md](docs/SETUP-WINDOWS.md) | Step-by-step Windows 11 setup with a success check for each phase |

## Layout

```
backend/
  src/
    company.js          wiring (createCompany)
    chief.js            Chief Intelligence: routing + planning
    scheduler.js        task queue, concurrency, RAM guard, cancellation
    tasks/engine.js     Persistent Task Engine (leases, checkpoints, ops ledger, git refs)
    tasks/worker.js     step execution, model handoff, revision loop
    tasks/review.js     mandatory review   tasks/verifiers.js objective checks
    gateway/gateway.js  zero-cost model gateway with failover
    approvals.js policy.js agents.js memory.js audit.js metrics.js
    server.js           REST + SSE API (for the 3D office / dashboard)
    mcp/server.js       Office Studio MCP server (Claude Desktop)
    cli.js              serve | status | doctor | request | task
  config/*.example.json
  public/index.html     monitor dashboard
  scripts/demo.js       simulated end-to-end demo
  test/                 node:test suites
```
