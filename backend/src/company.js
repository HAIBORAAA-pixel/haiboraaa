// Wires the whole headless company together. The 3D office, the dashboard, the CLI and the MCP
// server are all just clients of this object / its database — none of them is needed for work to run.
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { openDb } from "./db.js";
import { AuditLog } from "./audit.js";
import { Approvals } from "./approvals.js";
import { AgentRegistry } from "./agents.js";
import { Memory } from "./memory.js";
import { ModelGateway } from "./gateway/gateway.js";
import { TaskEngine } from "./tasks/engine.js";
import { Reviewer } from "./tasks/review.js";
import { Worker } from "./tasks/worker.js";
import { Chief } from "./chief.js";
import { Scheduler } from "./scheduler.js";
import { agentMetrics } from "./metrics.js";

export const DEFAULT_DATA_DIR = path.resolve(import.meta.dirname, "..", "data");

export function loadConfig(configPath) {
  const candidates = [configPath, process.env.OFFICE_STUDIO_CONFIG, path.resolve(import.meta.dirname, "..", "config", "providers.json"), path.resolve(import.meta.dirname, "..", "config", "providers.example.json")].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return { path: p, ...JSON.parse(fs.readFileSync(p, "utf8")) };
  }
  return { path: null, providers: [] };
}

export function createCompany({
  dbPath = process.env.OFFICE_STUDIO_DB ?? path.join(DEFAULT_DATA_DIR, "office-studio.db"),
  workspaceRoot = process.env.OFFICE_STUDIO_WORKSPACE ?? path.resolve(import.meta.dirname, "..", "workspace"),
  config = loadConfig(),
  env = process.env,
  clock = Date,
  workerId = `worker-${process.pid}`,
  fetchImpl,
} = {}) {
  const db = openDb(dbPath);
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const audit = new AuditLog(db, clock);
  const approvals = new Approvals(db, audit, clock);
  const agents = new AgentRegistry(db, audit, approvals, clock);
  agents.seedDefaults();
  const memory = new Memory(db, audit, agents, clock);
  const gateway = new ModelGateway({ providers: config.providers ?? [], db, audit, approvals, env, clock, ...(fetchImpl ? { fetchImpl } : {}) });
  const engine = new TaskEngine({ db, audit, agents, workspaceRoot, clock });
  const reviewer = new Reviewer({ db, audit, agents, gateway, clock, allowCommands: config.allowCommands ?? [] });
  const chief = new Chief({ gateway, agents, engine, audit });
  const leaseMs = config.scheduler?.leaseMs ?? 60_000;
  const worker = new Worker({ engine, gateway, reviewer, agents, memory, audit, chief, clock, workerId, leaseMs });
  const scheduler = new Scheduler({ engine, worker, leaseMs, concurrency: config.scheduler?.concurrency ?? 2, tickMs: config.scheduler?.tickMs ?? 1000, minFreeMemMb: config.scheduler?.minFreeMemMb ?? 1024 });

  engine.on("task_event", (e) => bus.emit("event", { kind: "task", ...e }));
  audit.on("entry", (e) => bus.emit("event", { kind: "audit", action: e.action, taskId: e.taskId, actor: e.actor, provider: e.provider, model: e.model, at: e.ts }));
  gateway.on("provider_cooldown", (e) => bus.emit("event", { kind: "provider", ...e }));

  function status() {
    const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) n FROM tasks GROUP BY status").all().map((r) => [r.status, r.n]));
    const active = engine.list({ status: ["running", "in_review", "changes_requested", "waiting_for_model", "needs_review", "needs_owner"] });
    const lastCall = db.prepare("SELECT agent_id, provider, actual_model, requested_model, status FROM model_calls WHERE id IN (SELECT MAX(id) FROM model_calls GROUP BY agent_id)").all();
    const lastByAgent = Object.fromEntries(lastCall.map((c) => [c.agent_id, c]));
    return {
      company: "Office Studio 3D",
      zeroCostPolicy: "STRICT (paid/unverified providers require a per-task owner approval)",
      tasks: counts,
      pendingApprovals: approvals.list({ status: "pending" }).length,
      agents: agents.list().map((a) => {
        const current = active.find((t) => t.assignedAgent === a.id || (t.status === "in_review" && t.reviewerAgent === a.id));
        return {
          id: a.id,
          name: a.name,
          role: a.role,
          department: a.department,
          state: current ? (current.status === "in_review" && current.reviewerAgent === a.id ? "reviewing" : current.status) : "idle",
          currentTask: current ? { id: current.id, title: current.title, step: current.currentStep + 1, steps: current.plan.length, status: current.status } : null,
          lastModel: lastByAgent[a.id] ? `${lastByAgent[a.id].provider}/${lastByAgent[a.id].actual_model ?? lastByAgent[a.id].requested_model}` : null,
        };
      }),
      providers: gateway.describe().map((p) => ({ id: p.id, billing: p.billing, allowed: p.policy.allowed, reason: p.policy.reason ?? null, state: p.state.status, cooldownUntil: p.state.cooldown_until || null })),
      resources: scheduler.resources(),
    };
  }

  return {
    db,
    bus,
    audit,
    approvals,
    agents,
    memory,
    gateway,
    engine,
    reviewer,
    chief,
    worker,
    scheduler,
    config,
    status,
    metrics: () => agentMetrics(db),
    async close() {
      await scheduler.stop({ abortRunning: true });
      db.close();
    },
  };
}
