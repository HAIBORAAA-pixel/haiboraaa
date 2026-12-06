// Mandatory review of EVERY task.
//
// Decision rules:
//   1. Any failing objective verifier                      → changes_requested
//   2. Chief (LLM) review says changes_requested           → changes_requested
//   3. Independent second reviewer (different provider) rejects → changes_requested
//   4. Nothing objective AND no LLM review possible        → needs_review (owner / Claude Desktop via MCP)
//   5. LLM review output unparseable                       → needs_review (never silently approved)
//   6. Otherwise                                           → approved
// The executor can never be its own reviewer.
import { json } from "../db.js";
import { PolicyError } from "../policy.js";
import { truncate } from "../util.js";
import { runVerifiers } from "./verifiers.js";

export function parseReviewJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    const obj = JSON.parse(candidate);
    const verdict = String(obj.verdict ?? "").toLowerCase();
    if (!["approve", "approved", "changes_requested", "reject", "rejected"].includes(verdict)) return null;
    return {
      verdict: verdict.startsWith("approv") ? "approve" : "changes_requested",
      issues: Array.isArray(obj.issues) ? obj.issues.map(String) : [],
      feedback: typeof obj.feedback === "string" ? obj.feedback : "",
    };
  } catch {
    return null;
  }
}

export class Reviewer {
  constructor({ db, audit, agents, gateway, clock = Date, allowCommands = [] }) {
    this.db = db;
    this.audit = audit;
    this.agents = agents;
    this.gateway = gateway;
    this.clock = clock;
    this.allowCommands = allowCommands;
  }

  async #llmReview({ task, output, checks, reviewerId, excludeProviders = [], signal }) {
    const system =
      `${this.agents.systemPrompt(reviewerId)}\n\nYou are now acting as REVIEWER. You did not write this work. ` +
      `Check it strictly against the goal and success criteria. Objective check results are ground truth — never override a failed check. ` +
      `Reply with ONLY a JSON object: {"verdict":"approve"|"changes_requested","issues":["..."],"feedback":"concrete instructions for the fix"}`;
    const user = [
      `REVIEW TASK ${task.id}: ${task.title}`,
      `GOAL: ${task.goal}`,
      `SUCCESS CRITERIA:\n${(task.successCriteria.length ? task.successCriteria : ["Fully and correctly achieves the goal"]).map((c) => `- ${c}`).join("\n")}`,
      `OBJECTIVE CHECKS:\n${checks.length ? checks.map((c) => `- [${c.passed ? "PASS" : "FAIL"}] ${c.type}: ${c.detail}`).join("\n") : "- none configured"}`,
      `WORK TO REVIEW:\n${truncate(output, 12000)}`,
    ].join("\n\n");
    const res = await this.gateway.chat({
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      taskType: "reasoning",
      agentId: reviewerId,
      taskId: task.id,
      privacy: task.privacy,
      excludeProviders,
      temperature: 0,
      maxTokens: 1024,
      signal,
    });
    return { parsed: parseReviewJson(res.content), provider: res.provider, model: res.model, raw: res.content };
  }

  /**
   * @returns {Promise<{verdict:'approved'|'changes_requested'|'needs_review', feedback:string, checks:Array}>}
   * Throws NoProviderAvailableError if an LLM review is required but no model is available (caller pauses the task).
   */
  async review(task, { output, executor, executorProvider, attempt, signal }) {
    const reviewerId = task.reviewerAgent;
    if (reviewerId === executor) throw new PolicyError("Self-review is not allowed", "self_review");
    const checks = await runVerifiers(task.verifiers, { output, task, allowCommands: this.allowCommands });
    const failed = checks.filter((c) => !c.passed);
    const policy = { llm: true, independent: false, ...task.reviewPolicy };

    let llm = null;
    let independent = null;
    if (policy.llm) {
      llm = await this.#llmReview({ task, output, checks, reviewerId, signal });
      if (policy.independent && llm.parsed?.verdict === "approve" && failed.length === 0) {
        // Second opinion from a different provider when one is available.
        const others = this.gateway.plan({ privacy: task.privacy, taskId: task.id, excludeProviders: [executorProvider, llm.provider] }).usable;
        independent = await this.#llmReview({
          task,
          output,
          checks,
          reviewerId: "qa" === executor ? "chief" : "qa",
          excludeProviders: others.length ? [executorProvider, llm.provider] : [],
          signal,
        });
      }
    }

    let verdict;
    const feedbackParts = [];
    if (failed.length) {
      verdict = "changes_requested";
      feedbackParts.push(...failed.map((c) => `Failed check ${c.type}: ${c.detail}`));
    }
    for (const r of [llm, independent].filter(Boolean)) {
      if (!r.parsed) {
        if (!verdict) verdict = "needs_review";
        feedbackParts.push(`Reviewer output on ${r.provider}/${r.model} was not valid review JSON`);
      } else if (r.parsed.verdict === "changes_requested") {
        verdict = "changes_requested";
        feedbackParts.push(...r.parsed.issues, r.parsed.feedback);
      }
    }
    if (!verdict) {
      const objectivePassed = checks.length > 0 && failed.length === 0;
      const llmApproved = Boolean(llm?.parsed) && llm.parsed.verdict === "approve";
      verdict = objectivePassed || llmApproved ? "approved" : "needs_review";
      if (verdict === "needs_review") feedbackParts.push("No objective verifier and no automatic reviewer — manual review required");
    }
    const feedback = feedbackParts.filter(Boolean).join("\n");
    this.db
      .prepare(
        `INSERT INTO reviews (task_id, attempt, reviewer, executor, verdict, checks, feedback, provider, model, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(task.id, attempt, reviewerId, executor, verdict, json.str(checks), feedback || null, llm?.provider ?? null, llm?.model ?? null, this.clock.now());
    this.audit.record({
      actor: reviewerId,
      action: `review.${verdict}`,
      taskId: task.id,
      agentId: executor,
      provider: llm?.provider,
      model: llm?.model,
      data: { attempt, failedChecks: failed.length, totalChecks: checks.length, independent: Boolean(independent) },
    });
    return { verdict, feedback, checks };
  }

  /** External/owner review (Claude Desktop via MCP, or the dashboard). */
  submitExternal(task, { reviewer, verdict, feedback = "", lastExecutor }) {
    if (!["approve", "changes_requested"].includes(verdict)) throw new Error("verdict must be approve | changes_requested");
    if (reviewer === lastExecutor || reviewer === task.assignedAgent) throw new PolicyError("An agent cannot review its own work", "self_review");
    const lastChecks = this.db.prepare("SELECT checks FROM reviews WHERE task_id=? ORDER BY id DESC LIMIT 1").get(task.id);
    const checks = json.parse(lastChecks?.checks, []);
    if (verdict === "approve" && checks.some((c) => !c.passed)) {
      throw new PolicyError("Cannot approve: objective checks are failing", "checks_failing");
    }
    const final = verdict === "approve" ? "approved" : "changes_requested";
    this.db
      .prepare(`INSERT INTO reviews (task_id, attempt, reviewer, executor, verdict, checks, feedback, created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(task.id, task.attempts, reviewer, lastExecutor, final, json.str(checks), feedback, this.clock.now());
    this.audit.record({ actor: reviewer, action: `review.external.${final}`, taskId: task.id, data: { feedback: feedback.slice(0, 300) } });
    return final;
  }
}
