#!/usr/bin/env node
// Office Studio MCP Server (stdio) — lets Claude Desktop (or any MCP client) observe the company,
// create tasks and act as an independent reviewer, within an explicit permission profile.
//
// It opens the SAME SQLite database as the backend (WAL mode), so tasks created here are picked up
// by the running scheduler. It never executes tasks itself, never approves sensitive actions
// (owner-only), and cannot read personal memory unless the owner granted `mcp:<client>` access.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createCompany } from "../company.js";
import { applyExternalReview } from "../server.js";
import { PolicyError } from "../policy.js";

export const DEFAULT_PROFILE = {
  read: true, // get_company_status, get_pending_tasks, inspect_project
  createTask: true,
  submitReview: true,
  memoryScopes: ["company", "project", "task", "agent"], // never 'personal' by default
  maxTaskPriority: 3, // MCP-created tasks cannot jump above priority 3 (1 = highest)
};

function loadProfile(clientId) {
  const file = process.env.OFFICE_STUDIO_MCP_CLIENTS ?? path.resolve(import.meta.dirname, "..", "..", "config", "mcp-clients.json");
  if (fs.existsSync(file)) {
    const all = JSON.parse(fs.readFileSync(file, "utf8"));
    if (all[clientId]) return { ...DEFAULT_PROFILE, ...all[clientId] };
  }
  return DEFAULT_PROFILE;
}

export function buildMcpServer(company, { clientId = "claude-desktop", profile = loadProfile(clientId) } = {}) {
  const actor = `mcp:${clientId}`;
  const server = new McpServer({ name: "office-studio", version: "0.1.0" });
  const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
  const fail = (msg) => ({ content: [{ type: "text", text: `DENIED: ${msg}` }], isError: true });
  const guarded = (permission, toolName, fn) => async (args) => {
    if (permission && !profile[permission]) {
      company.audit.record({ actor, action: "mcp.denied", data: { tool: toolName, permission } });
      return fail(`client '${clientId}' lacks permission '${permission}'`);
    }
    try {
      const out = await fn(args ?? {});
      company.audit.record({ actor, action: "mcp.tool", data: { tool: toolName } });
      return ok(out);
    } catch (err) {
      company.audit.record({ actor, action: "mcp.error", data: { tool: toolName, error: err.message } });
      return err instanceof PolicyError ? fail(err.message) : { content: [{ type: "text", text: `ERROR: ${err.message}` }], isError: true };
    }
  };

  server.registerTool(
    "get_company_status",
    { description: "Overview of Office Studio: agents and what they are doing, task counts, provider/model health, pending owner approvals.", inputSchema: {} },
    guarded("read", "get_company_status", () => company.status()),
  );

  server.registerTool(
    "get_pending_tasks",
    { description: "Tasks that are queued, running, waiting for a model, or waiting for review/owner.", inputSchema: { limit: z.number().int().min(1).max(100).optional() } },
    guarded("read", "get_pending_tasks", ({ limit = 50 }) =>
      company.engine
        .list({ status: ["pending", "running", "waiting_for_model", "in_review", "changes_requested", "needs_review", "needs_owner"], limit })
        .map((t) => ({ id: t.id, title: t.title, status: t.status, agent: t.assignedAgent, step: `${Math.min(t.currentStep + 1, t.plan.length)}/${t.plan.length}`, priority: t.priority, lastError: t.lastError })),
    ),
  );

  server.registerTool(
    "inspect_project",
    { description: "All tasks of a project (or one task by id) with status, checkpoints summary, reviews and handoff summary.", inputSchema: { projectId: z.string().optional(), taskId: z.string().optional() } },
    guarded("read", "inspect_project", ({ projectId, taskId }) => {
      if (taskId) {
        const t = company.engine.get(taskId);
        if (!t) throw new PolicyError(`Task ${taskId} not found`);
        if (t.privacy === "local-only") throw new PolicyError("Task is local-only/personal");
        return { task: t, handoff: company.engine.handoffSummary(taskId), checkpoints: company.engine.checkpoints(taskId).map((c) => ({ kind: c.kind, step: c.step_index + 1, provider: c.provider, model: c.model, at: c.created_at })), integrity: company.engine.verifyCheckpoints(taskId) };
      }
      if (!projectId) throw new PolicyError("projectId or taskId required");
      return company.engine.list({ projectId }).filter((t) => t.privacy !== "local-only").map((t) => ({ id: t.id, title: t.title, status: t.status, agent: t.assignedAgent, attempts: t.attempts }));
    }),
  );

  server.registerTool(
    "read_agent_memory",
    {
      description: "Read memory entries for a scope the client is allowed to see (company | project | task | agent). Personal memory requires an explicit owner grant.",
      inputSchema: { scope: z.enum(["agent", "company", "project", "task", "personal"]), scopeId: z.string(), query: z.string().optional(), limit: z.number().int().min(1).max(50).optional() },
    },
    guarded(null, "read_agent_memory", ({ scope, scopeId, query, limit = 20 }) => {
      let readAs;
      if (scope === "personal") {
        // Personal memory: ONLY with an explicit owner grant to this MCP client.
        if (!company.memory.canAccess(actor, "personal", scopeId)) {
          company.audit.record({ actor, action: "memory.access_denied", data: { scope, scopeId } });
          throw new PolicyError(`no owner grant for ${actor} on personal memory`);
        }
        readAs = actor;
      } else {
        if (!profile.memoryScopes.includes(scope)) throw new PolicyError(`scope '${scope}' not allowed for ${clientId}`);
        readAs = "chief"; // company/project/task/agent memory with Chief-level visibility, as configured in the profile
      }
      return company.memory.read({ scope, scopeId, query, limit, actor: readAs }).map((m) => ({ kind: m.kind, key: m.key, content: m.content, source: m.source, confidence: m.confidence, at: m.created_at }));
    }),
  );

  server.registerTool(
    "review_agent_output",
    { description: "Get the latest output of a task plus its objective check results, so you can review it independently.", inputSchema: { taskId: z.string() } },
    guarded("read", "review_agent_output", ({ taskId }) => {
      const t = company.engine.get(taskId);
      if (!t) throw new PolicyError(`Task ${taskId} not found`);
      if (t.privacy === "local-only") throw new PolicyError("Task is local-only/personal");
      const last = company.engine.completedSteps(taskId).at(-1);
      const review = company.db.prepare("SELECT verdict, checks, feedback, reviewer FROM reviews WHERE task_id=? ORDER BY id DESC LIMIT 1").get(taskId);
      return { task: { id: t.id, title: t.title, goal: t.goal, successCriteria: t.successCriteria, status: t.status }, output: last?.output ?? null, producedBy: last ? `${last.agent_id} on ${last.provider}/${last.model}` : null, lastReview: review ? { ...review, checks: JSON.parse(review.checks) } : null };
    }),
  );

  server.registerTool(
    "create_task",
    {
      description: "Create a task for the company. The Chief plans it, an employee executes it, and it is reviewed before approval. Cannot request sensitive actions.",
      inputSchema: {
        title: z.string().min(3).max(200),
        goal: z.string().min(3).max(8000),
        taskType: z.string().optional(),
        projectId: z.string().optional(),
        successCriteria: z.array(z.string()).optional(),
        priority: z.number().int().min(1).max(10).optional(),
      },
    },
    guarded("createTask", "create_task", (args) => {
      const t = company.engine.createTask({ ...args, priority: Math.max(args.priority ?? 5, profile.maxTaskPriority) }, actor);
      return { id: t.id, status: t.status, assignedAgent: t.assignedAgent, reviewer: t.reviewerAgent };
    }),
  );

  server.registerTool(
    "submit_review",
    {
      description: "Submit an independent review for a task awaiting review. 'approve' is rejected if objective checks are failing; 'changes_requested' sends it back for a revision.",
      inputSchema: { taskId: z.string(), verdict: z.enum(["approve", "changes_requested"]), feedback: z.string().max(8000).optional() },
    },
    guarded("submitReview", "submit_review", ({ taskId, verdict, feedback = "" }) => {
      const t = applyExternalReview(company, taskId, { reviewer: actor, verdict, feedback });
      return { id: t.id, status: t.status };
    }),
  );

  server.registerTool(
    "list_owner_approvals",
    { description: "Read-only list of sensitive actions waiting for the human owner. MCP clients can never approve them.", inputSchema: {} },
    guarded("read", "list_owner_approvals", () => company.approvals.list({ status: "pending" }).map((a) => ({ id: a.id, action: a.action, destination: a.destination, summary: a.payload_summary, requestedBy: a.requested_by }))),
  );

  return server;
}

// Entry point: `node src/mcp/server.js [--client claude-desktop]`
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const idx = process.argv.indexOf("--client");
  const clientId = idx > -1 ? process.argv[idx + 1] : (process.env.OFFICE_STUDIO_MCP_CLIENT ?? "claude-desktop");
  const company = createCompany({ workerId: `mcp-${process.pid}` }); // scheduler NOT started: MCP never executes tasks
  const server = buildMcpServer(company, { clientId });
  await server.connect(new StdioServerTransport());
}
