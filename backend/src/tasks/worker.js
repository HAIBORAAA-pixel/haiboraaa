// Worker: executes a claimed task step-by-step from its last verified checkpoint, hands off to
// another model on quota exhaustion, then sends the result through mandatory review.
import fs from "node:fs";
import path from "node:path";
import { NoProviderAvailableError, GatewayError } from "../gateway/gateway.js";
import { PolicyError } from "../policy.js";
import { sha256, truncate } from "../util.js";
import { gitCheckpoint, normalizeStep } from "./engine.js";

export class CancelledError extends Error {
  constructor() {
    super("Task cancelled");
    this.name = "CancelledError";
  }
}

/** Shutdown/abort without a cancel request: leave the task resumable from its last checkpoint. */
export class InterruptedError extends Error {
  constructor() {
    super("Worker interrupted");
    this.name = "InterruptedError";
  }
}

export class Worker {
  constructor({ engine, gateway, reviewer, agents, memory, audit, chief, clock = Date, workerId = `worker-${process.pid}`, leaseMs = 60_000 }) {
    Object.assign(this, { engine, gateway, reviewer, agents, memory, audit, chief, clock, workerId, leaseMs });
  }

  /** Process one claimed task until it reaches a resting state. Never throws for task-level problems. */
  async process(task, { signal } = {}) {
    const heartbeat = setInterval(() => this.engine.renewLease(task.id, this.workerId, this.leaseMs), Math.max(1000, this.leaseMs / 3));
    heartbeat.unref?.();
    try {
      return await this.#run(task, signal);
    } catch (err) {
      return this.#handleError(task.id, err);
    } finally {
      clearInterval(heartbeat);
      const t = this.engine.get(task.id);
      if (t && t.leaseOwner === this.workerId) this.engine.releaseLease(task.id);
    }
  }

  #checkCancel(taskId, signal) {
    if (this.engine.get(taskId).cancelRequested) throw new CancelledError();
    if (signal?.aborted) throw new InterruptedError();
  }

  async #run(claimed, signal) {
    const { engine } = this;
    let task = engine.get(claimed.id);

    // 1. Integrity of the saved state BEFORE doing anything else.
    const integrity = engine.verifyCheckpoints(task.id);
    if (!integrity.ok) {
      engine.update(task.id, { status: "needs_owner", lastError: `Checkpoint integrity failure: ${integrity.problems.map((p) => p.problem).join("; ")}` });
      this.audit.record({ actor: "engine", action: "task.checkpoint_corrupted", taskId: task.id, data: integrity });
      return engine.get(task.id);
    }
    if (claimed.resumedFromCrash) {
      engine.addCheckpoint(task.id, { stepIndex: engine.completedSteps(task.id).length, kind: "resume", state: { summary: engine.handoffSummary(task.id), reason: "lease expired (crash/restart)" } });
      this.audit.record({ actor: "engine", action: "task.resumed_after_crash", taskId: task.id });
    }
    if (!task.startedAt) engine.update(task.id, { startedAt: this.clock.now() });

    // 2. Plan (Chief) if the task has no steps yet.
    if (!task.plan.length) {
      const plan = await this.chief.planSteps(task, { signal });
      engine.update(task.id, { plan: plan.map((s, i) => normalizeStep(s, i, task.assignedAgent)) });
      task = engine.get(task.id);
      engine.event(task.id, "planned", { steps: task.plan.length });
    }

    // 3. Execute remaining steps (skip phase if we crashed during review).
    if (task.status !== "in_review") {
      engine.update(task.id, { status: "running" });
      await this.#executeRemainingSteps(task.id, signal);
      engine.update(task.id, { status: "in_review" });
    }

    // 4. Mandatory review.
    task = engine.get(task.id);
    const done = engine.completedSteps(task.id);
    const last = done.at(-1);
    this.#checkCancel(task.id, signal);
    const result = await this.reviewer.review(task, { output: last?.output ?? "", executor: last?.agent_id ?? task.assignedAgent, executorProvider: last?.provider, attempt: task.attempts + 1, signal });
    engine.addCheckpoint(task.id, { stepIndex: done.length, kind: "review", state: { verdict: result.verdict, feedback: result.feedback, checks: result.checks } });

    if (result.verdict === "approved") {
      engine.update(task.id, {
        status: "approved",
        attempts: task.attempts + 1,
        completedAt: this.clock.now(),
        result: { output: last?.output ?? "", files: done.flatMap((d) => d.files), approvedBy: task.reviewerAgent, provider: last?.provider, model: last?.model },
      });
      this.memory.write({ scope: "task", scopeId: task.id, kind: "episodic", content: `Approved after ${task.attempts + 1} attempt(s). Final model: ${last?.provider}/${last?.model}.`, source: "review", confidence: 1, actor: "chief" });
      this.audit.record({ actor: task.reviewerAgent, action: "task.approved", taskId: task.id, agentId: task.assignedAgent });
      return engine.get(task.id);
    }
    if (result.verdict === "needs_review") {
      engine.update(task.id, { status: "needs_review", attempts: task.attempts + 1, lastError: result.feedback });
      return engine.get(task.id);
    }
    // changes requested → revision step, unless out of attempts
    const attempts = task.attempts + 1;
    if (attempts >= task.maxAttempts) {
      engine.update(task.id, { status: "failed", attempts, lastError: `Rejected ${attempts} time(s): ${result.feedback}` });
      this.audit.record({ actor: task.reviewerAgent, action: "task.failed_review", taskId: task.id, data: { attempts } });
      return engine.get(task.id);
    }
    const plan = [...task.plan, normalizeStep({ title: `Revision ${attempts}`, instructions: `The reviewer rejected the previous result. Fix ALL of these issues and deliver the complete corrected result:\n${result.feedback}`, revision: true, agent: last?.agent_id ?? task.assignedAgent }, task.plan.length, task.assignedAgent)];
    engine.update(task.id, { status: "changes_requested", attempts, plan, lastError: result.feedback });
    // Continue immediately in the same claim: run the revision and review again.
    return this.#run({ id: task.id }, signal);
  }

  async #executeRemainingSteps(taskId, signal) {
    const { engine } = this;
    for (;;) {
      const task = engine.get(taskId);
      const done = engine.completedSteps(taskId);
      const doneIdx = new Set(done.map((d) => d.step_index));
      const step = task.plan.find((s) => !doneIdx.has(s.index));
      if (!step) return;
      this.#checkCancel(taskId, signal);
      engine.update(taskId, { currentStep: step.index });
      engine.event(taskId, "step_started", { step: step.index, title: step.title, agent: step.agent });

      const resumedNote = engine.checkpoints(taskId).some((c) => c.kind === "handoff" || c.kind === "resume")
        ? `\n\nHANDOFF CONTEXT (you are continuing work that may have been started by another model — do NOT redo completed steps):\n${engine.handoffSummary(taskId)}`
        : "";
      const messages = this.#buildMessages(task, step, done, resumedNote);
      const res = await this.gateway.chat({
        messages,
        taskType: task.taskType === "general" ? "general" : this.#modelTaskType(task, step),
        agentId: step.agent,
        taskId,
        privacy: task.privacy,
        preferProviders: this.agents.get(step.agent)?.modelPolicy?.preferProviders ?? [],
        signal,
        onFailover: async ({ from, to, reason }) => {
          // Quota/outage on `from`: persist a verified handoff checkpoint before the next model starts.
          const integrity = engine.verifyCheckpoints(taskId);
          if (!integrity.ok) throw new PolicyError("Checkpoint integrity failure during handoff", "checkpoint_corrupted");
          const summary = engine.handoffSummary(taskId);
          engine.addCheckpoint(taskId, { stepIndex: step.index, kind: "handoff", state: { from, to, reason, summary } });
          engine.update(taskId, { nextModelHint: to });
          this.audit.record({ actor: "engine", action: "task.model_handoff", taskId, agentId: step.agent, provider: to, data: { from, to, reason, step: step.index } });
          return this.#buildMessages(engine.get(taskId), step, engine.completedSteps(taskId), `\n\nHANDOFF CONTEXT (the previous model became unavailable: ${reason}. Continue from here, do NOT redo completed steps):\n${summary}`);
        },
      });
      this.#checkCancel(taskId, signal);

      // Persist artifact in the task workspace (new files only — never touches user files).
      fs.mkdirSync(task.workspaceDir, { recursive: true });
      const file = path.join(task.workspaceDir, `step-${String(step.index + 1).padStart(2, "0")}-${slug(step.title)}.md`);
      fs.writeFileSync(file, res.content, "utf8");
      const gitRef = task.repoPath ? gitCheckpoint(task.repoPath, taskId, step.index) : null;
      engine.addCheckpoint(taskId, {
        stepIndex: step.index,
        kind: "step_complete",
        state: { title: step.title, attempts: res.attempts },
        output: res.content,
        files: [{ path: file, sha256: sha256(res.content) }],
        agentId: step.agent,
        provider: res.provider,
        model: res.model,
        gitRef,
      });
      engine.update(taskId, { failures: 0 });
      this.audit.record({ actor: step.agent, action: "task.step_completed", taskId, agentId: step.agent, provider: res.provider, model: res.model, data: { step: step.index } });
    }
  }

  #modelTaskType(task, step) {
    const map = { coding: "coding", engineering: "coding", cad: "coding", research: "reasoning", analysis: "reasoning", data: "reasoning", math: "reasoning", study: "reasoning", creative: "creative", writing: "creative" };
    return map[task.taskType] ?? this.agents.get(step.agent)?.modelPolicy?.taskType ?? "general";
  }

  #buildMessages(task, step, done, extra = "") {
    const memoryContext = this.memory.contextFor({ actor: step.agent, taskId: task.id, projectId: task.projectId });
    const previous = done
      .map((d) => `--- Step ${d.step_index + 1}: ${task.plan[d.step_index]?.title} (by ${d.agent_id} on ${d.provider}/${d.model}) ---\n${truncate(d.output, 6000)}`)
      .join("\n\n");
    const user = [
      `TASK ${task.id}: ${task.title}`,
      `GOAL: ${task.goal}`,
      task.successCriteria.length ? `SUCCESS CRITERIA:\n${task.successCriteria.map((c) => `- ${c}`).join("\n")}` : "",
      memoryContext ? `CONTEXT FROM MEMORY:\n${memoryContext}` : "",
      previous ? `COMPLETED STEPS (verified checkpoints):\n${previous}` : "",
      `CURRENT STEP ${step.index + 1}/${task.plan.length}: ${step.title}\n${step.instructions}`,
      "Deliver the complete result of the current step only.",
    ]
      .filter(Boolean)
      .join("\n\n");
    return [
      { role: "system", content: this.agents.systemPrompt(step.agent) },
      { role: "user", content: user + extra },
    ];
  }

  #handleError(taskId, err) {
    const { engine } = this;
    const task = engine.get(taskId);
    if (err instanceof CancelledError || (err instanceof GatewayError && err.kind === "aborted" && task.cancelRequested)) {
      this.audit.record({ actor: "engine", action: "task.cancelled", taskId });
      return engine.update(taskId, { status: "cancelled" });
    }
    if (err instanceof InterruptedError || (err instanceof GatewayError && err.kind === "aborted")) {
      engine.event(taskId, "interrupted", { reason: "worker shutdown — will resume from last checkpoint" });
      return task;
    }
    if (err instanceof NoProviderAvailableError) {
      // Safe stop: all completed steps are already checkpointed; resume when a provider is back.
      const notBefore = err.retryAt ?? this.clock.now() + 60_000;
      engine.addCheckpoint(taskId, { stepIndex: task.currentStep, kind: "paused", state: { reason: err.message, retryAt: notBefore, summary: engine.handoffSummary(taskId) } });
      this.audit.record({ actor: "engine", action: "task.paused_no_model", taskId, data: { retryAt: notBefore, reason: err.message.slice(0, 300) } });
      return engine.update(taskId, { status: "waiting_for_model", notBefore, lastError: err.message });
    }
    if (err instanceof PolicyError) {
      this.audit.record({ actor: "engine", action: "task.policy_blocked", taskId, data: { code: err.code, message: err.message } });
      const current = engine.get(taskId);
      return current.status === "needs_owner" ? current : engine.update(taskId, { status: "needs_owner", lastError: err.message });
    }
    const failures = task.failures + 1;
    const backoff = Math.min(5_000 * 2 ** (failures - 1), 300_000);
    this.audit.record({ actor: "engine", action: "task.error", taskId, data: { message: String(err?.message ?? err).slice(0, 500), failures } });
    if (failures >= task.maxFailures) return engine.update(taskId, { status: "failed", failures, lastError: String(err?.message ?? err) });
    return engine.update(taskId, { failures, notBefore: this.clock.now() + backoff, lastError: String(err?.message ?? err) });
  }
}

function slug(s) {
  return (
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "step"
  );
}
