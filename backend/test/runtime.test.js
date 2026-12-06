// Scheduler (deps, priority, cancellation, shared local runtime), headless HTTP backend, Git checkpoints, Chief planning.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeCompany, mockProvider, freeProvider, APPROVE, tempDir } from "./helpers/harness.js";
import { createServer } from "../src/server.js";
import { gitCheckpoint } from "../src/tasks/engine.js";

test("dependencies are respected; a failed dependency blocks dependants", async () => {
  const order = [];
  const a = await mockProvider("free-a", ({ kind, user }) => {
    if (kind === "review") return { content: APPROVE };
    order.push(user.match(/GOAL: (\w+)/)[1]);
    return { content: "ok" };
  });
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const first = company.engine.createTask({ goal: "FIRST", taskType: "research", steps: ["x"], verifiers: [{ type: "contains", text: "ok" }] });
    const second = company.engine.createTask({ goal: "SECOND", taskType: "research", steps: ["x"], dependsOn: [first.id], priority: 1, verifiers: [{ type: "contains", text: "ok" }] });
    const bad = company.engine.createTask({ goal: "BAD", taskType: "research", steps: ["x"], verifiers: [{ type: "contains", text: "never" }], maxAttempts: 1 });
    const dependant = company.engine.createTask({ goal: "DEPENDANT", taskType: "research", steps: ["x"], dependsOn: [bad.id] });
    await company.scheduler.drain();
    assert.ok(order.indexOf("FIRST") < order.indexOf("SECOND"), "SECOND waited for FIRST despite higher priority");
    assert.equal(company.engine.get(second.id).status, "approved");
    assert.equal(company.engine.get(bad.id).status, "failed");
    assert.equal(company.engine.get(dependant.id).status, "blocked");
    assert.ok(!order.includes("DEPENDANT"));
  } finally {
    await company.close();
    await a.close();
  }
});

test("cancellation aborts the in-flight model request and keeps completed checkpoints", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const a = await mockProvider("free-a", async ({ user }) => {
    if (user.includes("CURRENT STEP 2/")) await gate;
    return { content: "done" };
  });
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const t = company.engine.createTask({ goal: "long", taskType: "research", steps: ["one", "two"] });
    company.scheduler.start();
    for (let i = 0; i < 200 && !a.stepCalls().some((c) => c.user.includes("CURRENT STEP 2/")); i++) await new Promise((r) => setTimeout(r, 10));
    company.engine.cancel(t.id, "owner");
    for (let i = 0; i < 200 && company.engine.get(t.id).status !== "cancelled"; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(company.engine.get(t.id).status, "cancelled");
    assert.equal(company.engine.completedSteps(t.id).length, 1);
  } finally {
    release();
    await company.close();
    await a.close();
  }
});

test("a local model is shared: never more than one concurrent request to the local runtime", async () => {
  let active = 0;
  let peak = 0;
  const local = await mockProvider("llamacpp", async ({ kind }) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 30));
    active--;
    return { content: kind === "review" ? APPROVE : "local" };
  });
  const { company } = makeCompany({ providers: [{ id: "llamacpp", baseUrl: local.url, billing: "local" }] });
  company.scheduler.concurrency = 4;
  try {
    for (let i = 0; i < 4; i++) company.engine.createTask({ goal: `t${i}`, taskType: "research", steps: ["x"] });
    await company.scheduler.drain();
    assert.equal(company.engine.list({ status: "approved" }).length, 4);
    assert.equal(peak, 1);
  } finally {
    await company.close();
    await local.close();
  }
});

test("#12 the backend works headless: tasks complete via the HTTP API with no UI connected", async () => {
  const a = await mockProvider("free-a", ({ kind }) => (kind === "review" ? { content: APPROVE } : { content: "headless ok" }));
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  const server = createServer(company, { ownerToken: "secret" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  company.scheduler.start();
  try {
    // Writes need the owner token; reads don't.
    const denied = await fetch(`${base}/api/tasks`, { method: "POST", body: JSON.stringify({ goal: "x" }) });
    assert.equal(denied.status, 401);
    const res = await fetch(`${base}/api/tasks`, { method: "POST", headers: { "x-owner-token": "secret" }, body: JSON.stringify({ goal: "headless", taskType: "research", steps: ["x"] }) });
    assert.equal(res.status, 201);
    const { id } = await res.json();
    let status;
    for (let i = 0; i < 200; i++) {
      status = (await (await fetch(`${base}/api/tasks/${id}`)).json()).task.status;
      if (status === "approved") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(status, "approved");
    const list = await (await fetch(`${base}/api/tasks`)).json();
    assert.ok(Array.isArray(list) && list[0].id === id, "task list endpoint returns an array of tasks");
    assert.equal((await fetch(`${base}/api/tasks/nope`)).status, 404);
    const st = await (await fetch(`${base}/api/status`)).json();
    assert.equal(st.tasks.approved, 1);
    assert.ok(st.agents.find((x) => x.id === "researcher").lastModel.startsWith("free-a/"));
    const audit = await (await fetch(`${base}/api/audit`)).json();
    assert.equal(audit.verify.ok, true);
    // approvals decisions are owner-only
    const apr = company.approvals.request({ action: "publish", destination: "site", payload: {}, requestedBy: "chief" });
    assert.equal((await fetch(`${base}/api/approvals/${apr.id}/decision`, { method: "POST", body: JSON.stringify({ approve: true }) })).status, 401);
    assert.equal((await fetch(`${base}/api/approvals/${apr.id}/decision`, { method: "POST", headers: { "x-owner-token": "secret" }, body: JSON.stringify({ approve: true }) })).status, 200);
  } finally {
    server.close();
    await company.close();
    await a.close();
  }
});

test("Chief plans unplanned tasks into steps; planning failure falls back to a single step", async () => {
  const a = await mockProvider("free-a", ({ kind }) =>
    kind === "plan"
      ? { content: JSON.stringify({ taskType: "research", successCriteria: ["lists 3 options"], steps: [{ title: "Collect", instructions: "collect options" }, { title: "Compare", instructions: "compare them" }] }) }
      : kind === "review"
        ? { content: APPROVE }
        : { content: "options: a, b, c" },
  );
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const { task, engine } = company.chief.createFromRequest("Research and compare 3 free GGUF models for a 4GB GPU");
    assert.equal(engine, "company");
    assert.equal(company.chief.route("افتح SolidWorks وصمّم Shaft").engine, "engineering");
    assert.equal(company.chief.route("عندي امتحان بكرة").engine, "study");
    await company.scheduler.drain();
    const done = company.engine.get(task.id);
    assert.equal(done.status, "approved");
    assert.deepEqual(done.plan.map((s) => s.title), ["Collect", "Compare"]);
    assert.deepEqual(done.successCriteria, ["lists 3 options"]);
  } finally {
    await company.close();
    await a.close();
  }
});

test("Git checkpoints snapshot work without touching the user's branch, index or files", () => {
  const repo = tempDir();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "--allow-empty", "-qm", "init");
  fs.writeFileSync(path.join(repo, "work.txt"), "in progress");
  const headBefore = git("rev-parse", "HEAD");
  const statusBefore = git("status", "--porcelain");
  const ref = gitCheckpoint(repo, "task_1", 0);
  assert.match(ref, /^[0-9a-f]{40}$/);
  assert.equal(git("rev-parse", "HEAD"), headBefore);
  assert.equal(git("status", "--porcelain"), statusBefore);
  assert.equal(git("show", `${ref}:work.txt`), "in progress");
  assert.equal(git("rev-parse", "refs/office-studio/checkpoints/task_1/step-1"), ref);
  assert.equal(gitCheckpoint(tempDir(), "t", 0), null, "non-repo → null, no error");
});
