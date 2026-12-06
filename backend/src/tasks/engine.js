// Persistent Task Engine — the source of truth for every task's state.
//
// • Stable task IDs, goal, success criteria, plan, current step.
// • Hash-chained checkpoints per task (step outputs, files + sha256, agent, provider, model, git ref).
// • Leases: a task is executed by exactly one worker at a time; an expired lease (crash, reboot)
//   makes the task resumable from its last verified checkpoint.
// • Operations ledger: external side effects run at most once (idempotency keys); an operation
//   interrupted mid-flight is VERIFIED, never blindly re-executed.
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { json, tx } from "../db.js";
import { newId, sha256 } from "../util.js";
import { PolicyError } from "../policy.js";

export const STATUSES = [
  "pending", // queued, nothing done yet
  "running", // a worker holds the lease
  "waiting_for_model", // paused safely: no zero-cost model available right now
  "in_review", // all steps done, review pending/in progress
  "changes_requested", // review rejected — a revision step will run
  "needs_review", // automatic review inconclusive — owner or external reviewer (e.g. Claude Desktop via MCP) must decide
  "needs_owner", // blocked on owner decision (approval, unknown external op state, corrupted checkpoint)
  "approved", // internally approved (final)
  "failed",
  "cancelled",
  "blocked", // a dependency failed or was cancelled
];
const TERMINAL = new Set(["approved", "failed", "cancelled", "blocked"]);
const CLAIMABLE = ["pending", "running", "waiting_for_model", "in_review", "changes_requested"];

function rowToTask(r) {
  if (!r) return null;
  return {
    id: r.id,
    parentId: r.parent_id,
    projectId: r.project_id,
    title: r.title,
    goal: r.goal,
    taskType: r.task_type,
    successCriteria: json.parse(r.success_criteria, []),
    verifiers: json.parse(r.verifiers, []),
    reviewPolicy: json.parse(r.review_policy, {}),
    privacy: r.privacy,
    priority: r.priority,
    status: r.status,
    assignedAgent: r.assigned_agent,
    reviewerAgent: r.reviewer_agent,
    dependsOn: json.parse(r.depends_on, []),
    plan: json.parse(r.plan, []),
    currentStep: r.current_step,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    failures: r.failures,
    maxFailures: r.max_failures,
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    notBefore: r.not_before,
    nextModelHint: r.next_model_hint,
    cancelRequested: Boolean(r.cancel_requested),
    workspaceDir: r.workspace_dir,
    repoPath: r.repo_path,
    result: json.parse(r.result, null),
    lastError: r.last_error,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  };
}

export class TaskEngine extends EventEmitter {
  constructor({ db, audit, agents, workspaceRoot, clock = Date }) {
    super();
    this.db = db;
    this.audit = audit;
    this.agents = agents;
    this.workspaceRoot = workspaceRoot;
    this.clock = clock;
  }

  // ---------------- creation & queries ----------------
  createTask(spec, actor = "owner") {
    if (!spec?.goal) throw new Error("Task needs a goal");
    const id = spec.id ?? newId("task");
    const now = this.clock.now();
    const taskType = spec.taskType ?? "general";
    const assigned = spec.assignedAgent ?? this.agents.pickFor(taskType);
    const reviewer = spec.reviewerAgent ?? "chief";
    if (assigned === reviewer) throw new PolicyError("Executor and reviewer must be different agents", "self_review");
    if (!this.agents.get(assigned)) throw new Error(`Unknown agent '${assigned}'`);
    const plan = (spec.steps ?? []).map((s, i) => normalizeStep(s, i, assigned));
    const workspaceDir = path.join(this.workspaceRoot, "tasks", id);
    this.db
      .prepare(
        `INSERT INTO tasks (id, parent_id, project_id, title, goal, task_type, success_criteria, verifiers, review_policy, privacy, priority, status,
           assigned_agent, reviewer_agent, depends_on, plan, max_attempts, max_failures, workspace_dir, repo_path, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        spec.parentId ?? null,
        spec.projectId ?? null,
        spec.title ?? spec.goal.slice(0, 80),
        spec.goal,
        taskType,
        json.str(spec.successCriteria ?? []),
        json.str(spec.verifiers ?? []),
        json.str(spec.reviewPolicy ?? {}),
        spec.privacy ?? "normal",
        spec.priority ?? 5,
        assigned,
        reviewer,
        json.str(spec.dependsOn ?? []),
        json.str(plan),
        spec.maxAttempts ?? 3,
        spec.maxFailures ?? 3,
        workspaceDir,
        spec.repoPath ?? null,
        actor,
        now,
        now,
      );
    this.event(id, "created", { actor, assigned, reviewer, steps: plan.length });
    this.audit.record({ actor, action: "task.created", taskId: id, agentId: assigned, data: { title: spec.title, taskType } });
    return this.get(id);
  }

  get(id) {
    return rowToTask(this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id));
  }

  list({ status, projectId, limit = 200 } = {}) {
    let sql = "SELECT * FROM tasks WHERE 1=1";
    const params = [];
    if (status) {
      const list = Array.isArray(status) ? status : [status];
      sql += ` AND status IN (${list.map(() => "?").join(",")})`;
      params.push(...list);
    }
    if (projectId) {
      sql += " AND project_id = ?";
      params.push(projectId);
    }
    sql += " ORDER BY priority ASC, created_at ASC LIMIT ?";
    params.push(limit);
    return this.db.prepare(sql).all(...params).map(rowToTask);
  }

  events(taskId, limit = 500) {
    return this.db
      .prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC LIMIT ?")
      .all(taskId, limit)
      .map((e) => ({ ...e, data: json.parse(e.data, {}) }));
  }

  event(taskId, type, data = {}) {
    this.db.prepare("INSERT INTO task_events (task_id, type, data, created_at) VALUES (?,?,?,?)").run(taskId, type, json.str(data), this.clock.now());
    this.emit("task_event", { taskId, type, data, at: this.clock.now() });
  }

  // ---------------- state updates ----------------
  update(taskId, fields) {
    const map = {
      status: "status",
      plan: "plan",
      currentStep: "current_step",
      attempts: "attempts",
      failures: "failures",
      notBefore: "not_before",
      nextModelHint: "next_model_hint",
      result: "result",
      lastError: "last_error",
      startedAt: "started_at",
      completedAt: "completed_at",
      title: "title",
      taskType: "task_type",
      successCriteria: "success_criteria",
    };
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(fields)) {
      const col = map[k];
      if (!col) throw new Error(`Unknown task field ${k}`);
      sets.push(`${col} = ?`);
      params.push(["plan", "result", "successCriteria"].includes(k) ? json.str(v) : v);
    }
    sets.push("updated_at = ?");
    params.push(this.clock.now(), taskId);
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    if (fields.status) {
      if (TERMINAL.has(fields.status)) this.releaseLease(taskId);
      this.event(taskId, "status", { status: fields.status });
    }
    return this.get(taskId);
  }

  // ---------------- leases / scheduling ----------------
  /**
   * Atomically claim the next runnable task: highest priority (1 = highest), dependencies approved,
   * not in backoff, lease free or expired. Safe across processes thanks to BEGIN IMMEDIATE.
   */
  claim(workerId, leaseMs = 60_000, { filter } = {}) {
    return tx(this.db, () => {
      const now = this.clock.now();
      const rows = this.db
        .prepare(
          `SELECT * FROM tasks WHERE status IN (${CLAIMABLE.map(() => "?").join(",")})
             AND cancel_requested = 0 AND not_before <= ?
             AND (lease_owner IS NULL OR lease_expires_at < ?)
           ORDER BY priority ASC, created_at ASC LIMIT 50`,
        )
        .all(...CLAIMABLE, now, now);
      for (const r of rows) {
        const task = rowToTask(r);
        const deps = this.#depsState(task.dependsOn);
        if (deps === "blocked") {
          this.db.prepare("UPDATE tasks SET status='blocked', updated_at=? WHERE id=?").run(now, task.id);
          this.event(task.id, "status", { status: "blocked", reason: "dependency failed or cancelled" });
          continue;
        }
        if (deps !== "ready") continue;
        if (filter && !filter(task)) continue;
        const resumed = r.lease_owner !== null; // previous holder died
        this.db.prepare("UPDATE tasks SET lease_owner=?, lease_expires_at=?, updated_at=? WHERE id=?").run(workerId, now + leaseMs, now, task.id);
        this.event(task.id, resumed ? "lease_recovered" : "claimed", { workerId, previousOwner: r.lease_owner });
        return { ...this.get(task.id), resumedFromCrash: resumed };
      }
      return null;
    });
  }

  renewLease(taskId, workerId, leaseMs = 60_000) {
    const res = this.db
      .prepare("UPDATE tasks SET lease_expires_at=? WHERE id=? AND lease_owner=?")
      .run(this.clock.now() + leaseMs, taskId, workerId);
    return res.changes === 1;
  }

  releaseLease(taskId) {
    this.db.prepare("UPDATE tasks SET lease_owner=NULL, lease_expires_at=NULL WHERE id=?").run(taskId);
  }

  #depsState(dependsOn) {
    if (!dependsOn?.length) return "ready";
    const rows = this.db.prepare(`SELECT status FROM tasks WHERE id IN (${dependsOn.map(() => "?").join(",")})`).all(...dependsOn);
    if (rows.length !== dependsOn.length) return "blocked";
    if (rows.some((r) => ["failed", "cancelled", "blocked"].includes(r.status))) return "blocked";
    return rows.every((r) => r.status === "approved") ? "ready" : "waiting";
  }

  cancel(taskId, actor) {
    const t = this.get(taskId);
    if (!t) throw new Error(`Task ${taskId} not found`);
    if (TERMINAL.has(t.status)) return t;
    this.db.prepare("UPDATE tasks SET cancel_requested=1, updated_at=? WHERE id=?").run(this.clock.now(), taskId);
    this.audit.record({ actor, action: "task.cancel_requested", taskId });
    if (!t.leaseOwner || (t.leaseExpiresAt ?? 0) < this.clock.now()) return this.update(taskId, { status: "cancelled" });
    this.event(taskId, "cancel_requested", { actor });
    return this.get(taskId);
  }

  /** Owner unblocks a task in needs_owner / needs_review / failed and lets it run again. */
  retry(taskId, actor) {
    const t = this.get(taskId);
    if (!["needs_owner", "failed", "waiting_for_model"].includes(t?.status)) throw new Error(`Task ${taskId} cannot be retried from ${t?.status}`);
    this.audit.record({ actor, action: "task.retry", taskId });
    return this.update(taskId, { status: t.currentStep >= t.plan.length && t.plan.length ? "in_review" : "pending", failures: 0, notBefore: 0, lastError: null });
  }

  // ---------------- checkpoints ----------------
  addCheckpoint(taskId, { stepIndex, kind, state = {}, output = null, files = [], agentId = null, provider = null, model = null, gitRef = null }) {
    return tx(this.db, () => {
      const prev = this.db.prepare("SELECT hash FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 1").get(taskId);
      const createdAt = this.clock.now();
      const body = { taskId, stepIndex, kind, state, output, files, agentId, provider, model, gitRef, prevHash: prev?.hash ?? null, createdAt };
      const hash = sha256(body);
      const { lastInsertRowid } = this.db
        .prepare(
          `INSERT INTO checkpoints (task_id, step_index, kind, state, output, files, agent_id, provider, model, git_ref, prev_hash, hash, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(taskId, stepIndex, kind, json.str(state), output, json.str(files), agentId, provider, model, gitRef, body.prevHash, hash, createdAt);
      this.event(taskId, `checkpoint.${kind}`, { stepIndex, provider, model, checkpointId: Number(lastInsertRowid) });
      return { id: Number(lastInsertRowid), ...body, hash };
    });
  }

  checkpoints(taskId) {
    return this.db
      .prepare("SELECT * FROM checkpoints WHERE task_id=? ORDER BY id ASC")
      .all(taskId)
      .map((c) => ({ ...c, state: json.parse(c.state, {}), files: json.parse(c.files, []) }));
  }

  /** Verifies the hash chain AND that every recorded artifact file still exists with the same sha256. */
  verifyCheckpoints(taskId) {
    let prevHash = null;
    const problems = [];
    for (const c of this.checkpoints(taskId)) {
      const body = {
        taskId: c.task_id,
        stepIndex: c.step_index,
        kind: c.kind,
        state: c.state,
        output: c.output,
        files: c.files,
        agentId: c.agent_id,
        provider: c.provider,
        model: c.model,
        gitRef: c.git_ref,
        prevHash: c.prev_hash,
        createdAt: c.created_at,
      };
      if (c.prev_hash !== prevHash || sha256(body) !== c.hash) problems.push({ checkpointId: c.id, problem: "hash chain broken" });
      prevHash = c.hash;
      for (const f of c.files) {
        if (!fs.existsSync(f.path)) problems.push({ checkpointId: c.id, problem: `missing file ${f.path}` });
        else if (sha256(fs.readFileSync(f.path, "utf8")) !== f.sha256) problems.push({ checkpointId: c.id, problem: `modified file ${f.path}` });
      }
    }
    return { ok: problems.length === 0, problems };
  }

  /** Completed steps (latest output per step index) — the resume point is derived from here, not from memory. */
  completedSteps(taskId) {
    const byStep = new Map();
    for (const c of this.checkpoints(taskId)) if (c.kind === "step_complete") byStep.set(c.step_index, c);
    return [...byStep.values()].sort((a, b) => a.step_index - b.step_index);
  }

  /** Human/LLM-readable handoff summary for whichever model continues the task. */
  handoffSummary(taskId) {
    const t = this.get(taskId);
    const done = this.completedSteps(taskId);
    const lastReview = this.db.prepare("SELECT * FROM reviews WHERE task_id=? ORDER BY id DESC LIMIT 1").get(taskId);
    const next = t.plan.find((s) => !done.some((d) => d.step_index === s.index));
    return [
      `Task ${t.id}: ${t.title}`,
      `Goal: ${t.goal}`,
      `Completed steps (${done.length}/${t.plan.length}):`,
      ...done.map((d) => `  - Step ${d.step_index + 1} "${t.plan[d.step_index]?.title}" by ${d.agent_id} on ${d.provider}/${d.model}; files: ${d.files.map((f) => path.basename(f.path)).join(", ") || "none"}`),
      lastReview ? `Last review (${lastReview.verdict}): ${lastReview.feedback ?? ""}` : "No review yet.",
      next ? `Next step: ${next.index + 1} "${next.title}"` : "All steps complete — next phase is review.",
    ].join("\n");
  }

  // ---------------- idempotent external operations ----------------
  /**
   * Run an external side effect at most once.
   *   committed → returns the stored result, fn is NOT called again
   *   pending   → the previous attempt was interrupted; `verify(payload)` must tell us what happened.
   *               If it can't (returns undefined / not provided), the task goes to needs_owner.
   */
  async runOperation(taskId, idempotencyKey, kind, payload, fn, { verify } = {}) {
    const payloadHash = sha256(payload ?? null);
    const existing = this.db.prepare("SELECT * FROM operations WHERE idempotency_key=?").get(idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) throw new Error(`Idempotency key ${idempotencyKey} reused with a different payload`);
      if (existing.status === "committed") {
        this.event(taskId, "operation.skipped_already_committed", { idempotencyKey, kind });
        return json.parse(existing.result);
      }
      if (existing.status === "pending" || existing.status === "unknown") {
        const verified = verify ? await verify(payload) : undefined;
        if (verified && verified.done) {
          this.#finishOp(idempotencyKey, "committed", verified.result ?? null);
          this.event(taskId, "operation.verified_committed", { idempotencyKey, kind });
          return verified.result ?? null;
        }
        if (verified && verified.done === false) {
          this.event(taskId, "operation.verified_not_done_retrying", { idempotencyKey, kind });
        } else {
          this.#finishOp(idempotencyKey, "unknown", null);
          this.update(taskId, { status: "needs_owner", lastError: `External operation ${kind} (${idempotencyKey}) state unknown after interruption` });
          throw new PolicyError(`Operation ${idempotencyKey} was interrupted and cannot be verified — owner must check`, "operation_unknown");
        }
      }
    } else {
      const now = this.clock.now();
      this.db
        .prepare("INSERT INTO operations (idempotency_key, task_id, kind, payload_hash, status, created_at, updated_at) VALUES (?,?,?,?, 'pending', ?, ?)")
        .run(idempotencyKey, taskId, kind, payloadHash, now, now);
    }
    try {
      const result = await fn(payload);
      this.#finishOp(idempotencyKey, "committed", result ?? null);
      this.audit.record({ actor: "engine", action: "operation.committed", taskId, data: { idempotencyKey, kind } });
      return result;
    } catch (err) {
      this.#finishOp(idempotencyKey, "failed", { error: err.message });
      this.db.prepare("DELETE FROM operations WHERE idempotency_key=? AND status='failed'").run(idempotencyKey); // a clean failure may be retried
      throw err;
    }
  }

  #finishOp(key, status, result) {
    this.db.prepare("UPDATE operations SET status=?, result=?, updated_at=? WHERE idempotency_key=?").run(status, json.str(result), this.clock.now(), key);
  }
}

function normalizeStep(s, i, defaultAgent) {
  const step = typeof s === "string" ? { title: s, instructions: s } : s;
  return { index: i, title: step.title ?? `Step ${i + 1}`, instructions: step.instructions ?? step.title ?? "", agent: step.agent ?? defaultAgent, revision: Boolean(step.revision) };
}
export { normalizeStep };

/**
 * Non-destructive Git checkpoint: snapshots the working tree into a commit object with
 * `git stash create` (does NOT touch the working tree, index, branch or stash list) and pins it under
 * refs/office-studio/checkpoints/<task>/<step>. Returns the commit hash, or null if not a git repo.
 */
export function gitCheckpoint(repoPath, taskId, stepIndex) {
  try {
    const run = (...args) => execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    run("rev-parse", "--is-inside-work-tree");
    // include untracked files in the snapshot without touching the real index
    const tmpIndex = path.join(repoPath, ".git", `office-studio-index-${process.pid}`);
    let snapshot;
    try {
      const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
      execFileSync("git", ["-C", repoPath, "read-tree", "HEAD"], { env, stdio: "ignore" });
      execFileSync("git", ["-C", repoPath, "add", "-A"], { env, stdio: "ignore" });
      const tree = execFileSync("git", ["-C", repoPath, "write-tree"], { env, encoding: "utf8" }).trim();
      const head = run("rev-parse", "HEAD");
      snapshot = execFileSync("git", ["-C", repoPath, "commit-tree", tree, "-p", head, "-m", `office-studio checkpoint ${taskId} step ${stepIndex + 1}`], {
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_NAME: "Office Studio", GIT_AUTHOR_EMAIL: "office-studio@localhost", GIT_COMMITTER_NAME: "Office Studio", GIT_COMMITTER_EMAIL: "office-studio@localhost" },
      }).trim();
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
    run("update-ref", `refs/office-studio/checkpoints/${taskId}/step-${stepIndex + 1}`, snapshot);
    return snapshot;
  } catch {
    return null;
  }
}
