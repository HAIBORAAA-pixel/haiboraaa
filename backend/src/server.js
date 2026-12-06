// HTTP API + Server-Sent Events for the 3D office and dashboard.
// The UI is only an observer/controller: closing it never stops the scheduler.
// Owner-only endpoints (approvals, grants, retries) require the OFFICE_OWNER_TOKEN header.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { OWNER, PolicyError } from "./policy.js";

const PUBLIC_DIR = path.resolve(import.meta.dirname, "..", "public");

/** Explicit status wrapper — plain arrays/objects are always 200 bodies. */
class Reply {
  constructor(status, body) {
    this.status = status;
    this.body = body;
  }
}
const reply = (status, body) => new Reply(status, body);

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body, null, 2));
}

async function readBody(req) {
  let data = "";
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 1_000_000) throw new Error("body too large");
  }
  return data ? JSON.parse(data) : {};
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function createServer(company, { ownerToken = process.env.OFFICE_OWNER_TOKEN } = {}) {
  const { engine, approvals, audit, memory, chief, bus, gateway } = company;

  const isOwner = (req) => Boolean(ownerToken) && safeEqual(req.headers["x-owner-token"], ownerToken);
  const requireOwner = (req) => {
    if (!ownerToken) throw new PolicyError("OFFICE_OWNER_TOKEN is not configured on the server", "owner_token_missing");
    if (!isOwner(req)) throw new PolicyError("Owner token required", "owner_only");
  };
  const requireWrite = (req) => {
    if (ownerToken && !isOwner(req)) throw new PolicyError("Owner token required", "owner_only");
  };

  const routes = [
    ["GET", /^\/api\/health$/, () => ({ ok: true, scheduler: company.scheduler.stopped ? "stopped" : "running", time: new Date().toISOString() })],
    ["GET", /^\/api\/status$/, () => company.status()],
    ["GET", /^\/api\/agents$/, () => company.agents.list()],
    ["GET", /^\/api\/metrics$/, () => company.metrics()],
    ["GET", /^\/api\/providers$/, () => gateway.describe()],
    ["GET", /^\/api\/tasks$/, (req, url) => engine.list({ status: url.searchParams.get("status")?.split(",") ?? undefined, projectId: url.searchParams.get("project") ?? undefined })],
    [
      "GET",
      /^\/api\/tasks\/([\w-]+)$/,
      (req, url, [id]) => {
        const task = engine.get(id);
        if (!task) return reply(404, { error: "not found" });
        const reviews = company.db.prepare("SELECT * FROM reviews WHERE task_id=? ORDER BY id").all(id);
        return { task, checkpoints: engine.checkpoints(id), reviews, events: engine.events(id), integrity: engine.verifyCheckpoints(id), handoff: engine.handoffSummary(id) };
      },
    ],
    [
      "POST",
      /^\/api\/tasks$/,
      async (req) => {
        requireWrite(req);
        const body = await readBody(req);
        return reply(201, engine.createTask(body, "owner"));
      },
    ],
    [
      "POST",
      /^\/api\/requests$/,
      async (req) => {
        requireWrite(req);
        const { text, ...opts } = await readBody(req);
        if (!text) return reply(400, { error: "text required" });
        return reply(201, chief.createFromRequest(text, { actor: "owner", ...opts }));
      },
    ],
    [
      "POST",
      /^\/api\/tasks\/([\w-]+)\/cancel$/,
      (req, url, [id]) => {
        requireWrite(req);
        return engine.cancel(id, "owner");
      },
    ],
    [
      "POST",
      /^\/api\/tasks\/([\w-]+)\/retry$/,
      (req, url, [id]) => {
        requireOwner(req);
        return engine.retry(id, OWNER);
      },
    ],
    [
      "POST",
      /^\/api\/tasks\/([\w-]+)\/review$/,
      async (req, url, [id]) => {
        requireOwner(req);
        const { verdict, feedback } = await readBody(req);
        return applyExternalReview(company, id, { reviewer: OWNER, verdict, feedback });
      },
    ],
    ["GET", /^\/api\/approvals$/, (req, url) => approvals.list({ status: url.searchParams.get("status") ?? undefined })],
    [
      "POST",
      /^\/api\/approvals\/([\w-]+)\/decision$/,
      async (req, url, [id]) => {
        requireOwner(req);
        const { approve } = await readBody(req);
        return approvals.decide(id, { approve: approve === true, actor: OWNER });
      },
    ],
    [
      "POST",
      /^\/api\/providers\/([\w.-]+)\/reset$/,
      (req, url, [id]) => {
        requireOwner(req);
        gateway.resetProvider(id);
        return gateway.describe().find((p) => p.id === id) ?? reply(404, { error: "not found" });
      },
    ],
    [
      "POST",
      /^\/api\/memory\/grant$/,
      async (req) => {
        requireOwner(req);
        memory.grant({ ...(await readBody(req)), actor: OWNER });
        return { ok: true };
      },
    ],
    ["GET", /^\/api\/audit$/, (req, url) => ({ verify: audit.verifyChain(), entries: audit.list({ taskId: url.searchParams.get("task") ?? undefined, limit: Number(url.searchParams.get("limit") ?? 200) }) })],
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/api/events") return streamEvents(req, res, bus);
      for (const [method, re, handler] of routes) {
        const m = url.pathname.match(re);
        if (m && req.method === method) {
          const out = await handler(req, url, m.slice(1));
          return out instanceof Reply ? send(res, out.status, out.body) : send(res, 200, out);
        }
      }
      if (req.method === "GET") return serveStatic(url.pathname, res);
      send(res, 404, { error: "not found" });
    } catch (err) {
      const status = err instanceof PolicyError ? (err.code === "owner_only" || err.code === "owner_token_missing" ? 401 : 403) : err instanceof SyntaxError ? 400 : 500;
      send(res, status, { error: err.message, code: err.code ?? null });
    }
  });
  return server;
}

export function applyExternalReview(company, taskId, { reviewer, verdict, feedback }) {
  const { engine, reviewer: rv, audit } = company;
  const task = engine.get(taskId);
  if (!task) throw new PolicyError(`Task ${taskId} not found`, "not_found");
  if (!["needs_review", "in_review"].includes(task.status)) throw new PolicyError(`Task is ${task.status}, not awaiting review`, "not_reviewable");
  const lastExecutor = engine.completedSteps(taskId).at(-1)?.agent_id ?? task.assignedAgent;
  const final = rv.submitExternal(task, { reviewer, verdict, feedback, lastExecutor });
  if (final === "approved") {
    const done = engine.completedSteps(taskId);
    engine.update(taskId, { status: "approved", completedAt: Date.now(), result: { output: done.at(-1)?.output ?? "", files: done.flatMap((d) => d.files), approvedBy: reviewer } });
  } else {
    const plan = [...task.plan, { index: task.plan.length, title: `Revision ${task.attempts + 1}`, instructions: `Reviewer ${reviewer} requested changes:\n${feedback}`, agent: lastExecutor, revision: true }];
    engine.update(taskId, { status: "changes_requested", plan, attempts: task.attempts + 1, lastError: feedback });
  }
  audit.record({ actor: reviewer, action: "task.external_review_applied", taskId, data: { verdict: final } });
  return engine.get(taskId);
}

function streamEvents(req, res, bus) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  res.write(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
  const onEvent = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  bus.on("event", onEvent);
  req.on("close", () => {
    clearInterval(ping);
    bus.off("event", onEvent);
  });
}

function serveStatic(pathname, res) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) return send(res, 404, { error: "not found" });
  const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" }[path.extname(full)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": `${type}; charset=utf-8` });
  fs.createReadStream(full).pipe(res);
}
