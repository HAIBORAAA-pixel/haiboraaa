// Mandatory acceptance tests from the master prompt (§17), automated end-to-end against real
// HTTP mock providers. Numbers refer to the acceptance list.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fork } from "node:child_process";
import { mockProvider, makeCompany, freeProvider, APPROVE } from "./helpers/harness.js";

const twoSteps = [
  { title: "Draft", instructions: "Write the draft" },
  { title: "Finalize", instructions: "Finalize the draft" },
];

test("#1 a task executes on a free model and is approved only after review", async () => {
  const a = await mockProvider("groq-free", ({ kind }) => (kind === "review" ? { content: APPROVE } : { content: "Result: done" }));
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const t = company.engine.createTask({ title: "hello", goal: "Say done", taskType: "research", steps: twoSteps, verifiers: [{ type: "contains", text: "done" }] });
    await company.scheduler.drain();
    const done = company.engine.get(t.id);
    assert.equal(done.status, "approved");
    assert.equal(done.result.approvedBy, "chief");
    assert.equal(a.stepCalls().length, 2);
    const calls = company.db.prepare("SELECT * FROM model_calls WHERE task_id=? AND status='ok'").all(t.id);
    assert.ok(calls.every((c) => c.provider === "groq-free" && c.actual_model === "groq-free-model" && c.cost_usd === 0));
    const reviews = company.db.prepare("SELECT * FROM reviews WHERE task_id=?").all(t.id);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].reviewer, "chief");
    assert.notEqual(reviews[0].reviewer, reviews[0].executor);
  } finally {
    await company.close();
    await a.close();
  }
});

test("#2 #3 #4 quota exhaustion → handoff checkpoint → failover → task completes without losing steps/files", async () => {
  // Provider A completes step 1, then its quota runs out (429 RESOURCE_EXHAUSTED) for everything after.
  const a = await mockProvider("gemini-free", ({ n }) =>
    n === 0 ? { content: "STEP-1-OUTPUT by A" } : { status: 429, body: { error: { message: "Quota exceeded: RESOURCE_EXHAUSTED daily limit" } } },
  );
  const b = await mockProvider("groq-free", ({ kind, user }) => (kind === "review" ? { content: APPROVE } : { content: `STEP-2-OUTPUT by B (saw: ${user.includes("STEP-1-OUTPUT by A")})` }));
  const { company } = makeCompany({ providers: [freeProvider(a, { priority: 1 }), freeProvider(b, { priority: 2 })] });
  try {
    const t = company.engine.createTask({ title: "failover", goal: "two steps", taskType: "research", steps: twoSteps });
    await company.scheduler.drain();
    const done = company.engine.get(t.id);
    assert.equal(done.status, "approved");

    const steps = company.engine.completedSteps(t.id);
    assert.deepEqual(steps.map((s) => s.provider), ["gemini-free", "groq-free"], "each step records the model that ran it");
    assert.equal(a.stepCalls().length, 2, "A: step 1 succeeded, then one 429");
    assert.equal(b.stepCalls().length, 1, "B ran ONLY step 2 — step 1 was not redone");
    assert.match(steps[1].output, /saw: true/, "B received step 1's output via the handoff context");

    const handoff = company.engine.checkpoints(t.id).find((c) => c.kind === "handoff");
    assert.ok(handoff, "a handoff checkpoint was written before switching");
    assert.equal(handoff.state.from, "gemini-free");
    assert.equal(handoff.state.to, "groq-free");
    assert.equal(handoff.state.reason, "quota_exhausted");

    // A is in cooldown, so no new requests go to it.
    const st = company.gateway.state("gemini-free");
    assert.equal(st.status, "quota_exhausted");
    assert.ok(st.cooldown_until > Date.now());

    // Files from both steps still exist with the recorded hashes.
    assert.deepEqual(company.engine.verifyCheckpoints(t.id), { ok: true, problems: [] });
    for (const s of steps) assert.ok(fs.existsSync(s.files[0].path));
    const failover = company.db.prepare("SELECT * FROM model_calls WHERE failover_from IS NOT NULL").all();
    assert.equal(failover[0].failover_from, "gemini-free");
  } finally {
    await company.close();
    await a.close();
    await b.close();
  }
});

test("#5 #6 restart: a hard-killed process's task resumes from its last checkpoint; completed steps are not re-run", async () => {
  let hang = true;
  let release;
  const hanging = new Promise((r) => (release = r));
  const a = await mockProvider("free-a", async ({ kind, user }) => {
    if (kind === "review") return { content: APPROVE };
    if (user.includes("CURRENT STEP 2/") && hang) await hanging; // process 1 dies while waiting here
    return { content: user.includes("CURRENT STEP 1/") ? "first" : "second" };
  });
  const run = makeCompany({ providers: [freeProvider(a)], workerId: "process-2", leaseMs: 400 });
  const { company } = run;
  const t = company.engine.createTask({ title: "restart", goal: "survive restart", taskType: "research", steps: twoSteps, verifiers: [{ type: "contains", text: "second" }] });
  const child = fork(new URL("./helpers/crash-child.js", import.meta.url), [run.dir, a.url], { execArgv: ["--disable-warning=ExperimentalWarning"], stdio: "ignore" });
  try {
    for (let i = 0; i < 300 && !a.stepCalls().some((c) => c.user.includes("CURRENT STEP 2/")); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(company.engine.completedSteps(t.id).length, 1, "process 1 checkpointed step 1");
    assert.equal(company.engine.get(t.id).leaseOwner, "process-1");
    child.kill("SIGKILL"); // hard crash: no cleanup, lease still held
    await new Promise((r) => child.once("exit", r));
    hang = false;
    release();
    await new Promise((r) => setTimeout(r, 500)); // lease expires

    const step1Before = a.stepCalls().filter((c) => c.user.includes("CURRENT STEP 1/")).length;
    await company.scheduler.drain();
    const done = company.engine.get(t.id);
    assert.equal(done.status, "approved");
    assert.equal(a.stepCalls().filter((c) => c.user.includes("CURRENT STEP 1/")).length, step1Before, "step 1 was NOT executed again");
    assert.equal(step1Before, 1);
    assert.ok(company.engine.checkpoints(t.id).some((c) => c.kind === "resume"), "a resume checkpoint documents the recovery");
    assert.ok(company.engine.events(t.id).some((e) => e.type === "lease_recovered" && e.data.previousOwner === "process-1"));
    assert.ok(company.audit.verifyChain().ok);
  } finally {
    release();
    child.kill("SIGKILL");
    await company.close();
    await a.close();
  }
});

test("#6 external operations run at most once; an interrupted one is verified, never blindly repeated", async () => {
  const { company } = makeCompany();
  try {
    const t = company.engine.createTask({ title: "ops", goal: "send report", taskType: "research", steps: ["x"] });
    let sends = 0;
    const send = async () => ({ messageId: `m${++sends}` });
    const r1 = await company.engine.runOperation(t.id, "email:report:1", "send_email", { to: "a@b.c" }, send);
    const r2 = await company.engine.runOperation(t.id, "email:report:1", "send_email", { to: "a@b.c" }, send);
    assert.equal(sends, 1);
    assert.deepEqual(r1, r2);

    // Simulate a crash after the external call started but before it was committed.
    company.db.prepare("INSERT INTO operations (idempotency_key, task_id, kind, payload_hash, status, created_at, updated_at) VALUES (?,?,?,?, 'pending', 0, 0)").run(
      "upload:1",
      t.id,
      "upload",
      (await import("../src/util.js")).sha256({ file: "a.pdf" }),
    );
    const r3 = await company.engine.runOperation(t.id, "upload:1", "upload", { file: "a.pdf" }, async () => assert.fail("must not re-run"), { verify: async () => ({ done: true, result: { url: "x" } }) });
    assert.deepEqual(r3, { url: "x" });

    // Unverifiable interrupted op → owner must decide.
    company.db.prepare("INSERT INTO operations (idempotency_key, task_id, kind, payload_hash, status, created_at, updated_at) VALUES ('pay:1', ?, 'pay', ?, 'pending', 0, 0)").run(t.id, (await import("../src/util.js")).sha256({ amount: 5 }));
    await assert.rejects(company.engine.runOperation(t.id, "pay:1", "pay", { amount: 5 }, async () => assert.fail("must not re-run")), /cannot be verified/);
    assert.equal(company.engine.get(t.id).status, "needs_owner");
  } finally {
    await company.close();
  }
});

test("#7 #8 #9 a deliberate error is detected by verification, sent back for correction, re-tested and approved", async () => {
  const a = await mockProvider("free-a", ({ kind, user }) => {
    if (kind === "review") return { content: APPROVE }; // even a lenient LLM reviewer can't override a failed objective check
    if (user.includes("Revision")) return { content: "Corrected: 6 × 7 = 42\nAnswer: 42" };
    return { content: "6 × 7 = 41\nAnswer: 41" }; // deliberate mistake
  });
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const t = company.engine.createTask({ title: "math", goal: "Compute 6×7", taskType: "math", steps: ["Compute"], verifiers: [{ type: "numeric_answer", expected: 42 }] });
    await company.scheduler.drain();
    const done = company.engine.get(t.id);
    assert.equal(done.status, "approved");
    assert.equal(done.attempts, 2);
    assert.match(done.result.output, /Answer: 42/);
    const reviews = company.db.prepare("SELECT verdict, feedback FROM reviews WHERE task_id=? ORDER BY id").all(t.id);
    assert.deepEqual(reviews.map((r) => r.verdict), ["changes_requested", "approved"]);
    assert.match(reviews[0].feedback, /41 ≠ expected 42/);
    const revisionPrompt = a.stepCalls().find((c) => c.user.includes("Revision"));
    assert.match(revisionPrompt.user, /41 ≠ expected 42/, "the executor received the concrete feedback");
  } finally {
    await company.close();
    await a.close();
  }
});

test("#9 LLM reviewer rejection also triggers a revision; repeated failure ends in 'failed', never 'approved'", async () => {
  const a = await mockProvider("free-a", ({ kind }) => (kind === "review" ? { content: JSON.stringify({ verdict: "changes_requested", issues: ["missing section"], feedback: "add section 2" }) } : { content: "incomplete" }));
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const t = company.engine.createTask({ title: "doc", goal: "write doc", taskType: "writing", steps: ["Write"], maxAttempts: 2 });
    await company.scheduler.drain();
    const done = company.engine.get(t.id);
    assert.equal(done.status, "failed");
    assert.equal(done.attempts, 2);
  } finally {
    await company.close();
    await a.close();
  }
});

test("#10 paid / unverified providers are never contacted without a task-specific owner approval", async () => {
  const paid = await mockProvider("paid-api", () => ({ content: "PAID" }));
  const unverified = await mockProvider("maybe-free", () => ({ content: "UNVERIFIED" }));
  const { company } = makeCompany({
    providers: [
      { id: "paid-api", baseUrl: paid.url, billing: "paid", priority: 1 },
      { id: "maybe-free", baseUrl: unverified.url, billing: "free", freeVerified: false, priority: 2 },
    ],
  });
  try {
    const t = company.engine.createTask({ title: "x", goal: "x", taskType: "research", steps: ["x"] });
    await company.scheduler.drain();
    const task = company.engine.get(t.id);
    assert.equal(task.status, "waiting_for_model", "task stops safely instead of spending money");
    assert.equal(paid.calls.length, 0, "no request ever reached the paid provider");
    assert.equal(unverified.calls.length, 0, "no request reached the unverified provider");
    assert.ok(company.audit.list().some((e) => e.action === "gateway.provider_refused" && e.provider === "paid-api"));

    // A generic approval for another task does not unlock it.
    const other = company.approvals.request({ action: "use_paid_provider", destination: "paid-api", payload: { taskId: "task_other" }, requestedBy: "chief" });
    company.approvals.decide(other.id, { approve: true, actor: "owner" });
    assert.equal(company.gateway.policyCheck(company.gateway.providers[0], { taskId: t.id }).allowed, false);

    // Agents / Chief cannot approve for themselves.
    const mine = company.approvals.request({ action: "use_paid_provider", destination: "paid-api", payload: { taskId: t.id }, requestedBy: "chief", taskId: t.id });
    assert.throws(() => company.approvals.decide(mine.id, { approve: true, actor: "chief" }), /Only the owner/);
    // Owner approves this exact task → exactly one paid call is allowed (single use).
    company.approvals.decide(mine.id, { approve: true, actor: "owner" });
    const r = await company.gateway.chat({ messages: [{ role: "user", content: "hi" }], taskId: t.id });
    assert.equal(r.provider, "paid-api");
    await assert.rejects(company.gateway.chat({ messages: [{ role: "user", content: "again" }], taskId: t.id }), /No eligible/);
    assert.equal(paid.calls.length, 1);
  } finally {
    await company.close();
    await paid.close();
    await unverified.close();
  }
});

test("local-only (personal) tasks never leave the machine", async () => {
  const cloud = await mockProvider("cloud", () => ({ content: "cloud" }));
  const local = await mockProvider("llamacpp", ({ kind }) => (kind === "review" ? { content: APPROVE } : { content: "local answer" }));
  const { company } = makeCompany({ providers: [freeProvider(cloud, { priority: 1 }), { id: "llamacpp", baseUrl: local.url, billing: "local", priority: 9 }] });
  try {
    const t = company.engine.createTask({ title: "diary", goal: "summarise my notes", taskType: "study", privacy: "local-only", steps: ["Summarise"] });
    await company.scheduler.drain();
    assert.equal(company.engine.get(t.id).status, "approved");
    assert.equal(cloud.calls.length, 0);
    assert.ok(local.calls.length >= 2);
  } finally {
    await company.close();
    await cloud.close();
    await local.close();
  }
});

test("when every free provider is exhausted the task pauses safely and resumes after cooldown", async () => {
  let exhausted = true;
  const a = await mockProvider("free-a", ({ kind }) => (exhausted ? { status: 429, headers: { "retry-after": "1" }, body: { error: { message: "rate limit per minute" } } } : kind === "review" ? { content: APPROVE } : { content: "ok" }));
  const { company } = makeCompany({ providers: [freeProvider(a)] });
  try {
    const t = company.engine.createTask({ title: "pause", goal: "x", taskType: "research", steps: ["x"] });
    await company.scheduler.drain();
    let task = company.engine.get(t.id);
    assert.equal(task.status, "waiting_for_model");
    assert.ok(task.notBefore > Date.now());
    assert.ok(company.engine.checkpoints(t.id).some((c) => c.kind === "paused"));
    exhausted = false;
    await new Promise((r) => setTimeout(r, 1100));
    await company.scheduler.drain();
    task = company.engine.get(t.id);
    assert.equal(task.status, "approved");
  } finally {
    await company.close();
    await a.close();
  }
});
