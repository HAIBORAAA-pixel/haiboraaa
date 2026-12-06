// Permissions, approvals, memory isolation, audit integrity, checkpoint tamper detection.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeCompany, mockProvider, freeProvider, APPROVE } from "./helpers/harness.js";
import { classifyHttpError } from "../src/gateway/gateway.js";

test("approvals are owner-only, bound to exact payload + destination, single-use", async () => {
  const { company } = makeCompany();
  try {
    const perms = { readMemory: ["company"], writeWorkspace: false };
    // No approval → refused
    assert.throws(() => company.agents.updatePermissions("coder", perms, "chief"), /No valid owner approval/);
    // An agent can never modify itself, even with approval
    assert.throws(() => company.agents.updatePermissions("coder", perms, "coder"), /cannot change its own/);
    const apr = company.approvals.request({ action: "change_agent_permissions", destination: "coder", payload: perms, requestedBy: "chief", summary: "restrict coder" });
    assert.throws(() => company.approvals.decide(apr.id, { approve: true, actor: "mcp:claude-desktop" }), /Only the owner/);
    company.approvals.decide(apr.id, { approve: true, actor: "owner" });
    // Different payload or destination → refused
    assert.throws(() => company.agents.updatePermissions("coder", { ...perms, writeWorkspace: true }, "chief"), /No valid owner approval/);
    assert.throws(() => company.agents.updatePermissions("data", perms, "chief"), /No valid owner approval/);
    // Exact match works once
    assert.deepEqual(company.agents.updatePermissions("coder", perms, "chief").permissions, perms);
    assert.throws(() => company.agents.updatePermissions("coder", perms, "chief"), /No valid owner approval/);
    // Non-sensitive actions can't be laundered through approvals
    assert.throws(() => company.approvals.request({ action: "approve_everything", destination: "*", payload: {}, requestedBy: "chief" }), /not a sensitive action/);
    // Model change is not sensitive and keeps identity/permissions/memory
    company.memory.write({ scope: "agent", scopeId: "coder", content: "prefers small PRs", actor: "coder" });
    const a = company.agents.setModelPolicy("coder", { taskType: "coding", preferProviders: ["llamacpp"] }, "chief");
    assert.equal(a.name, "Coding Agent");
    assert.deepEqual(a.permissions, perms);
    assert.equal(company.memory.read({ scope: "agent", scopeId: "coder", actor: "coder" }).length, 1);
  } finally {
    await company.close();
  }
});

test("expired approvals cannot be used", async () => {
  const { company } = makeCompany();
  try {
    const apr = company.approvals.request({ action: "publish", destination: "vercel:prod", payload: { v: 1 }, requestedBy: "chief", ttlMs: -1 });
    const decided = company.approvals.decide(apr.id, { approve: true, actor: "owner" });
    assert.equal(decided.status, "expired");
    assert.throws(() => company.approvals.consume({ action: "publish", destination: "vercel:prod", payload: { v: 1 }, actor: "chief" }), /No valid owner approval/);
  } finally {
    await company.close();
  }
});

test("personal memory is isolated from company agents unless the owner grants access", async () => {
  const { company } = makeCompany();
  try {
    company.memory.write({ scope: "personal", scopeId: "owner", kind: "semantic", content: "Exam: Thermodynamics on 2026-12-20", source: "owner", confidence: 1, actor: "owner" });
    assert.equal(company.memory.read({ scope: "personal", scopeId: "owner", actor: "tutor" }).length, 1, "personal study agent may read");
    assert.equal(company.memory.read({ scope: "personal", scopeId: "owner", actor: "chief" }).length, 1);
    assert.throws(() => company.memory.read({ scope: "personal", scopeId: "owner", actor: "business" }), /may not access/);
    assert.throws(() => company.memory.read({ scope: "personal", scopeId: "owner", actor: "mcp:claude-desktop" }), /may not access/);
    assert.throws(() => company.memory.grant({ scope: "personal", scopeId: "owner", grantee: "business", actor: "chief" }), /Only the owner/);
    company.memory.grant({ scope: "personal", scopeId: "owner", grantee: "business", actor: "owner" });
    assert.equal(company.memory.read({ scope: "personal", scopeId: "owner", actor: "business" }).length, 1);
    company.memory.revoke({ scope: "personal", scopeId: "owner", grantee: "business", actor: "owner" });
    assert.throws(() => company.memory.read({ scope: "personal", scopeId: "owner", actor: "business" }), /may not access/);
    // agent memory is private to the agent
    company.memory.write({ scope: "agent", scopeId: "data", kind: "procedural", content: "use SI units", actor: "data" });
    assert.throws(() => company.memory.read({ scope: "agent", scopeId: "data", actor: "creative" }), /may not access/);
    // company prompt context never leaks personal memory
    const ctx = company.memory.contextFor({ actor: "business", taskId: null, projectId: null });
    assert.ok(!ctx.includes("Thermodynamics"));
    assert.ok(company.audit.list().some((e) => e.action === "memory.access_denied"));
  } finally {
    await company.close();
  }
});

test("executor can never review its own task", async () => {
  const { company } = makeCompany();
  try {
    assert.throws(() => company.engine.createTask({ goal: "x", assignedAgent: "qa", reviewerAgent: "qa" }), /must be different/);
    const t = company.engine.createTask({ goal: "x", taskType: "research", steps: ["x"] });
    company.engine.update(t.id, { status: "needs_review" });
    assert.throws(() => company.reviewer.submitExternal(company.engine.get(t.id), { reviewer: "researcher", verdict: "approve", lastExecutor: "researcher" }), /own work/);
  } finally {
    await company.close();
  }
});

test("audit log is hash-chained and detects tampering", async () => {
  const { company } = makeCompany();
  try {
    company.engine.createTask({ goal: "a", taskType: "research" });
    company.engine.createTask({ goal: "b", taskType: "research" });
    assert.equal(company.audit.verifyChain().ok, true);
    company.db.prepare("UPDATE audit_log SET actor='someone-else' WHERE id = 1").run();
    assert.deepEqual(company.audit.verifyChain(), { ok: false, brokenAt: 1 });
  } finally {
    await company.close();
  }
});

test("tampered checkpoint files stop the task and escalate to the owner instead of continuing", async () => {
  const a = await mockProvider("free-a", ({ kind, n }) => (kind === "review" ? { content: APPROVE } : n === 0 ? { content: "step one" } : { status: 503, body: { error: { message: "down" } } }));
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const t = company.engine.createTask({ goal: "x", taskType: "research", steps: ["one", "two"] });
    await company.scheduler.drain();
    assert.equal(company.engine.get(t.id).status, "waiting_for_model");
    const file = company.engine.completedSteps(t.id)[0].files[0].path;
    fs.writeFileSync(file, "silently modified");
    company.db.prepare("UPDATE tasks SET not_before = 0 WHERE id = ?").run(t.id);
    company.gateway.resetProvider("free-a");
    await company.scheduler.drain();
    const task = company.engine.get(t.id);
    assert.equal(task.status, "needs_owner");
    assert.match(task.lastError, /modified file/);
  } finally {
    await company.close();
    await a.close();
  }
});

test("HTTP error classification drives failover decisions", () => {
  const h = (o = {}) => new Headers(o);
  assert.equal(classifyHttpError(429, "Rate limit reached: requests per minute", h()).kind, "rate_limited");
  assert.equal(classifyHttpError(429, "RESOURCE_EXHAUSTED: quota exceeded for requests per day", h()).kind, "quota_exhausted");
  assert.equal(classifyHttpError(402, "", h()).kind, "quota_exhausted");
  assert.equal(classifyHttpError(401, "invalid api key", h()).kind, "auth");
  assert.equal(classifyHttpError(503, "no free candidate: quota exhausted", h()).kind, "quota_exhausted");
  assert.equal(classifyHttpError(502, "bad gateway", h()).kind, "unavailable");
  assert.equal(classifyHttpError(429, "", h({ "retry-after": "7" })).retryAfterMs, 7000);
});
