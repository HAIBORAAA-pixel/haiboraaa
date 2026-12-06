// #11 (automated part): the real MCP server over stdio, driven by the official MCP client SDK —
// the same transport Claude Desktop uses. The manual Claude Desktop check is documented in docs/SETUP-WINDOWS.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeCompany } from "./helpers/harness.js";

const SERVER = path.resolve(import.meta.dirname, "..", "src", "mcp", "server.js");

async function connect(dir, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", SERVER, "--client", "claude-desktop"],
    env: { ...process.env, OFFICE_STUDIO_DB: path.join(dir, "office.db"), OFFICE_STUDIO_WORKSPACE: path.join(dir, "workspace"), OFFICE_STUDIO_CONFIG: path.join(dir, "none.json"), ...extraEnv },
    stderr: "ignore",
  });
  const client = new Client({ name: "test-claude-desktop", version: "1.0.0" });
  await client.connect(transport);
  return client;
}
const text = (r) => r.content[0].text;

test("#11 MCP: Claude Desktop can read status, create tasks, review — within its permission profile", async () => {
  const { company, dir } = makeCompany();
  company.memory.write({ scope: "company", scopeId: "company", content: "We only use free models", actor: "owner" });
  company.memory.write({ scope: "personal", scopeId: "owner", content: "private exam schedule", actor: "owner" });
  const client = await connect(dir);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    for (const name of ["get_company_status", "get_pending_tasks", "inspect_project", "read_agent_memory", "review_agent_output", "create_task", "submit_review"]) assert.ok(tools.includes(name), `missing tool ${name}`);

    const status = JSON.parse(text(await client.callTool({ name: "get_company_status", arguments: {} })));
    assert.equal(status.company, "Office Studio 3D");

    const created = JSON.parse(text(await client.callTool({ name: "create_task", arguments: { title: "From Claude", goal: "Summarise the roadmap", taskType: "research", priority: 1 } })));
    const task = company.engine.get(created.id);
    assert.equal(task.createdBy, "mcp:claude-desktop", "task landed in the shared DB, attributed to the MCP client");
    assert.equal(task.priority, 3, "MCP cannot jump the queue above its profile limit");

    const pending = JSON.parse(text(await client.callTool({ name: "get_pending_tasks", arguments: {} })));
    assert.ok(pending.some((t) => t.id === created.id));

    const mem = JSON.parse(text(await client.callTool({ name: "read_agent_memory", arguments: { scope: "company", scopeId: "company" } })));
    assert.equal(mem[0].content, "We only use free models");
    const personal = await client.callTool({ name: "read_agent_memory", arguments: { scope: "personal", scopeId: "owner" } });
    assert.equal(personal.isError, true);
    assert.match(text(personal), /DENIED/);

    // External review: allowed on a task awaiting review, refused when objective checks fail.
    const t2 = company.engine.createTask({ goal: "x", taskType: "research", steps: ["x"] });
    company.engine.addCheckpoint(t2.id, { stepIndex: 0, kind: "step_complete", output: "draft", agentId: "researcher", provider: "p", model: "m" });
    company.engine.update(t2.id, { status: "needs_review" });
    const out = JSON.parse(text(await client.callTool({ name: "review_agent_output", arguments: { taskId: t2.id } })));
    assert.equal(out.output, "draft");
    const reviewed = JSON.parse(text(await client.callTool({ name: "submit_review", arguments: { taskId: t2.id, verdict: "approve", feedback: "looks right" } })));
    assert.equal(reviewed.status, "approved");

    // MCP clients can see — but never decide — owner approvals.
    company.approvals.request({ action: "delete_file", destination: "C:/AI_Workspace/old.dwg", payload: {}, requestedBy: "engineer", summary: "remove old drawing" });
    const approvals = JSON.parse(text(await client.callTool({ name: "list_owner_approvals", arguments: {} })));
    assert.equal(approvals.length, 1);
    assert.ok(!tools.some((t) => /approve_action|decide/.test(t)));
    assert.ok(company.audit.list().some((e) => e.actor === "mcp:claude-desktop" && e.action === "mcp.tool"));
  } finally {
    await client.close();
    await company.close();
  }
});

test("MCP permission profiles restrict tools per client", async () => {
  const { company, dir } = makeCompany();
  const profiles = path.join(dir, "mcp-clients.json");
  fs.writeFileSync(profiles, JSON.stringify({ "claude-desktop": { createTask: false, submitReview: false } }));
  const client = await connect(dir, { OFFICE_STUDIO_MCP_CLIENTS: profiles });
  try {
    const r = await client.callTool({ name: "create_task", arguments: { title: "nope", goal: "should be denied" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /lacks permission 'createTask'/);
    assert.equal(company.engine.list().length, 0);
  } finally {
    await client.close();
    await company.close();
  }
});
