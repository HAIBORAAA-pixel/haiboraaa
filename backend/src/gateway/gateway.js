// Model Gateway — Smart Routing + Automatic Failover under STRICT ZERO-COST BY DEFAULT.
//
// Office Studio talks to every model through OpenAI-compatible endpoints:
//   • OmniRoute (http://127.0.0.1:20128/v1) — aggregates free cloud providers (Groq, Gemini, …)
//   • llama.cpp `llama-server` (http://127.0.0.1:8080/v1) — local GGUF fallback
//   • any other OpenAI-compatible endpoint
//
// Policy (enforced BEFORE any network call is made):
//   billing "local"                       → allowed (data never leaves the machine)
//   billing "free" + freeVerified: true   → allowed
//   billing "paid" / "unknown" / unverified free → refused, unless the owner approved
//                                           `use_paid_provider` for this provider + this task
//   task privacy "local-only"             → only local providers
import { EventEmitter } from "node:events";
import { Semaphore } from "../util.js";

export class GatewayError extends Error {
  constructor(kind, message, { status = null, retryAfterMs = null, provider = null } = {}) {
    super(message);
    this.name = "GatewayError";
    this.kind = kind; // rate_limited | quota_exhausted | auth | unavailable | bad_request | aborted | timeout
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.provider = provider;
  }
}

export class NoProviderAvailableError extends Error {
  constructor(message, { retryAt = null, reasons = [] } = {}) {
    super(message);
    this.name = "NoProviderAvailableError";
    this.retryAt = retryAt;
    this.reasons = reasons;
  }
}

const QUOTA_PATTERNS = /(quota|insufficient[_ ]?(credit|balance|funds)|resource[_ ]?exhausted|billing|credits? (exhausted|depleted)|out of credits|daily limit|limit reached)/i;

export function classifyHttpError(status, bodyText = "", headers = new Headers()) {
  const retryAfterRaw = headers.get?.("retry-after");
  let retryAfterMs = null;
  if (retryAfterRaw) {
    const secs = Number(retryAfterRaw);
    retryAfterMs = Number.isFinite(secs) ? secs * 1000 : Math.max(0, Date.parse(retryAfterRaw) - Date.now()) || null;
  }
  if (status === 402) return { kind: "quota_exhausted", retryAfterMs };
  if (status === 429) return { kind: QUOTA_PATTERNS.test(bodyText) && !/per minute|rpm|tpm/i.test(bodyText) ? "quota_exhausted" : "rate_limited", retryAfterMs };
  if (status === 401 || status === 403) return { kind: QUOTA_PATTERNS.test(bodyText) ? "quota_exhausted" : "auth", retryAfterMs };
  if (status === 503 && QUOTA_PATTERNS.test(bodyText)) return { kind: "quota_exhausted", retryAfterMs };
  if (status >= 500) return { kind: "unavailable", retryAfterMs };
  if (status === 404) return { kind: "bad_request", retryAfterMs }; // model not found on this provider
  return { kind: "bad_request", retryAfterMs };
}

const DEFAULT_COOLDOWN_MS = {
  rate_limited: 60_000,
  quota_exhausted: 3600_000,
  auth: 6 * 3600_000,
  unavailable: 15_000,
  timeout: 15_000,
  bad_request: 0,
};

export class ModelGateway extends EventEmitter {
  /**
   * @param {object} opts
   * @param {Array<object>} opts.providers  provider configs (see config/providers.example.json)
   * @param {import('node:sqlite').DatabaseSync} opts.db
   * @param {import('../audit.js').AuditLog} opts.audit
   * @param {import('../approvals.js').Approvals} opts.approvals
   * @param {object} [opts.env] environment used to resolve apiKeyEnv (defaults to process.env)
   */
  constructor({ providers, db, audit, approvals, env = process.env, clock = Date, fetchImpl = globalThis.fetch }) {
    super();
    this.providers = providers.map((p) => normalizeProvider(p));
    this.db = db;
    this.audit = audit;
    this.approvals = approvals;
    this.env = env;
    this.clock = clock;
    this.fetch = fetchImpl;
    this.semaphores = new Map(this.providers.map((p) => [p.id, new Semaphore(p.maxConcurrency)]));
  }

  // ---------- provider health (persisted so cooldowns survive restarts) ----------
  state(providerId) {
    return (
      this.db.prepare("SELECT * FROM provider_state WHERE provider = ?").get(providerId) ?? {
        provider: providerId,
        status: "unknown",
        cooldown_until: 0,
        consecutive_failures: 0,
        last_error: null,
      }
    );
  }

  #markHealthy(providerId) {
    this.db
      .prepare(
        `INSERT INTO provider_state (provider, status, cooldown_until, consecutive_failures, last_error, updated_at) VALUES (?, 'healthy', 0, 0, NULL, ?)
         ON CONFLICT(provider) DO UPDATE SET status='healthy', cooldown_until=0, consecutive_failures=0, last_error=NULL, updated_at=excluded.updated_at`,
      )
      .run(providerId, this.clock.now());
  }

  #markFailure(providerId, err) {
    const prev = this.state(providerId);
    const failures = prev.consecutive_failures + 1;
    let cooldown = err.retryAfterMs ?? DEFAULT_COOLDOWN_MS[err.kind] ?? 15_000;
    if (err.kind === "unavailable" || err.kind === "timeout") cooldown = Math.min(cooldown * 2 ** (failures - 1), 600_000);
    const now = this.clock.now();
    const status = cooldown > 0 ? err.kind : prev.status;
    this.db
      .prepare(
        `INSERT INTO provider_state (provider, status, cooldown_until, consecutive_failures, last_error, updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(provider) DO UPDATE SET status=excluded.status, cooldown_until=excluded.cooldown_until,
           consecutive_failures=excluded.consecutive_failures, last_error=excluded.last_error, updated_at=excluded.updated_at`,
      )
      .run(providerId, status, cooldown > 0 ? now + cooldown : 0, failures, `${err.kind}: ${err.message}`.slice(0, 500), now);
    if (cooldown > 0) this.emit("provider_cooldown", { provider: providerId, kind: err.kind, until: now + cooldown });
  }

  /** Owner/ops can clear a cooldown (e.g. after the daily quota reset or adding a key). */
  resetProvider(providerId) {
    this.#markHealthy(providerId);
  }

  // ---------- policy ----------
  /** Returns { allowed, reason, requiresApproval } without performing any network call. */
  policyCheck(provider, { privacy = "normal", taskId = null } = {}) {
    if (!provider.enabled) return { allowed: false, reason: "disabled" };
    if (privacy === "local-only" && provider.billing !== "local") return { allowed: false, reason: "privacy: task is local-only" };
    if (provider.billing === "local") return { allowed: true };
    if (provider.billing === "free" && provider.freeVerified === true) return { allowed: true };
    const approved = this.approvals?.hasValid({ action: "use_paid_provider", destination: provider.id, payload: { taskId } });
    if (approved) return { allowed: true, requiresApproval: true };
    return {
      allowed: false,
      reason: provider.billing === "free" ? "free tier not verified (freeVerified !== true)" : `billing '${provider.billing}' requires owner approval`,
    };
  }

  /** Ordered list of providers that may be used right now, plus why the others were skipped. */
  plan({ privacy, taskId, excludeProviders = [], preferProviders = [] } = {}) {
    const now = this.clock.now();
    const usable = [];
    const skipped = [];
    for (const p of this.providers) {
      if (excludeProviders.includes(p.id)) {
        skipped.push({ provider: p.id, reason: "excluded" });
        continue;
      }
      const policy = this.policyCheck(p, { privacy, taskId });
      if (!policy.allowed) {
        skipped.push({ provider: p.id, reason: policy.reason, policy: true });
        continue;
      }
      const st = this.state(p.id);
      if (st.cooldown_until > now) {
        skipped.push({ provider: p.id, reason: `cooldown (${st.status})`, retryAt: st.cooldown_until });
        continue;
      }
      usable.push({ provider: p, requiresApproval: Boolean(policy.requiresApproval) });
    }
    const rank = (p) => {
      const i = preferProviders.indexOf(p.id);
      return i === -1 ? 1000 + p.priority : i;
    };
    usable.sort((a, b) => rank(a.provider) - rank(b.provider));
    return { usable, skipped };
  }

  // ---------- main entry ----------
  /**
   * @returns {Promise<{content:string, provider:string, model:string, requestedModel:string, usage:object, attempts:Array}>}
   */
  async chat({
    messages,
    taskType = "general",
    agentId = null,
    taskId = null,
    privacy = "normal",
    excludeProviders = [],
    preferProviders = [],
    temperature = 0.2,
    maxTokens = 2048,
    signal,
    onFailover,
  }) {
    const { usable, skipped } = this.plan({ privacy, taskId, excludeProviders, preferProviders });
    for (const s of skipped.filter((s) => s.policy)) {
      this.audit.record({ actor: "gateway", action: "gateway.provider_refused", taskId, agentId, provider: s.provider, data: { reason: s.reason } });
    }
    if (!usable.length) throw this.#noProvider(skipped, "No eligible zero-cost provider is available");

    const attempts = [];
    let previous = null;
    let currentMessages = messages;
    for (const { provider, requiresApproval } of usable) {
      if (signal?.aborted) throw new GatewayError("aborted", "Request cancelled");
      if (previous && onFailover) {
        const replaced = await onFailover({ from: previous.provider, to: provider.id, reason: previous.kind });
        if (Array.isArray(replaced)) currentMessages = replaced;
      }
      if (requiresApproval) {
        // Paid route explicitly approved by the owner for this task: consume the single-use approval.
        this.approvals.consume({ action: "use_paid_provider", destination: provider.id, payload: { taskId }, actor: "gateway" });
      }
      const model = provider.models[taskType] ?? provider.models.default;
      const release = await this.semaphores.get(provider.id).acquire();
      const started = this.clock.now();
      try {
        const res = await this.#call(provider, model, currentMessages, { temperature, maxTokens, signal });
        const latency = this.clock.now() - started;
        this.#markHealthy(provider.id);
        this.#logCall({ taskId, agentId, provider: provider.id, requestedModel: model, actualModel: res.actualModel, status: "ok", latency, usage: res.usage, failoverFrom: previous?.provider, billing: provider.billing });
        attempts.push({ provider: provider.id, model: res.actualModel, ok: true });
        this.emit("call", { taskId, agentId, provider: provider.id, model: res.actualModel, ok: true });
        return { content: res.content, provider: provider.id, model: res.actualModel, requestedModel: model, usage: res.usage, attempts };
      } catch (raw) {
        const err = raw instanceof GatewayError ? raw : toGatewayError(raw, provider.id, signal);
        const latency = this.clock.now() - started;
        this.#logCall({ taskId, agentId, provider: provider.id, requestedModel: model, status: "error", errorKind: err.kind, error: err.message, latency, failoverFrom: previous?.provider, billing: provider.billing });
        attempts.push({ provider: provider.id, model, ok: false, kind: err.kind, error: err.message });
        if (err.kind === "aborted") throw err;
        this.#markFailure(provider.id, err);
        this.audit.record({ actor: "gateway", action: "gateway.provider_failed", taskId, agentId, provider: provider.id, model, data: { kind: err.kind, status: err.status, message: err.message.slice(0, 300) } });
        this.emit("call", { taskId, agentId, provider: provider.id, model, ok: false, kind: err.kind });
        previous = { provider: provider.id, kind: err.kind };
      } finally {
        release();
      }
    }
    const { skipped: after } = this.plan({ privacy, taskId, excludeProviders, preferProviders });
    const e = this.#noProvider(after, "All eligible providers failed");
    e.attempts = attempts;
    throw e;
  }

  #noProvider(skipped, msg) {
    const retryAts = skipped.map((s) => s.retryAt).filter(Boolean);
    return new NoProviderAvailableError(`${msg}: ${skipped.map((s) => `${s.provider}=${s.reason}`).join(", ") || "no providers configured"}`, {
      retryAt: retryAts.length ? Math.min(...retryAts) : null,
      reasons: skipped,
    });
  }

  async #call(provider, model, messages, { temperature, maxTokens, signal }) {
    const headers = { "content-type": "application/json" };
    const key = provider.apiKeyEnv ? this.env[provider.apiKeyEnv] : null;
    if (key) headers.authorization = `Bearer ${key}`;
    const timeout = AbortSignal.timeout(provider.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await this.fetch(`${provider.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, stream: false }),
        signal: combined,
      });
    } catch (e) {
      throw toGatewayError(e, provider.id, signal);
    }
    const text = await res.text();
    if (!res.ok) {
      const { kind, retryAfterMs } = classifyHttpError(res.status, text, res.headers);
      throw new GatewayError(kind, `HTTP ${res.status}: ${text.slice(0, 300)}`, { status: res.status, retryAfterMs, provider: provider.id });
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new GatewayError("unavailable", "Provider returned non-JSON body", { provider: provider.id });
    }
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new GatewayError("unavailable", "Provider returned an empty completion", { provider: provider.id });
    }
    // OmniRoute reports the model/provider that actually served the request in these headers.
    const routedProvider = res.headers.get("x-omniroute-provider");
    const routedModel = res.headers.get("x-omniroute-model") ?? body.model ?? model;
    return {
      content,
      actualModel: routedProvider ? `${routedProvider}/${routedModel}` : routedModel,
      usage: body.usage ?? {},
    };
  }

  #logCall({ taskId, agentId, provider, requestedModel, actualModel = null, status, errorKind = null, error = null, latency, usage = {}, failoverFrom = null, billing }) {
    this.db
      .prepare(
        `INSERT INTO model_calls (task_id, agent_id, provider, requested_model, actual_model, status, error_kind, error, latency_ms, prompt_tokens, completion_tokens, cost_usd, failover_from, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        taskId,
        agentId,
        provider,
        requestedModel,
        actualModel,
        status,
        errorKind,
        error ? error.slice(0, 500) : null,
        latency,
        usage.prompt_tokens ?? null,
        usage.completion_tokens ?? null,
        billing === "paid" ? Number(usage.cost ?? 0) : 0,
        failoverFrom,
        this.clock.now(),
      );
  }

  /** Lightweight reachability check used by `office-studio doctor` (GET /models, no tokens spent). */
  async probe(providerId) {
    const p = this.providers.find((x) => x.id === providerId);
    if (!p) return { ok: false, error: "unknown provider" };
    const headers = {};
    const key = p.apiKeyEnv ? this.env[p.apiKeyEnv] : null;
    if (key) headers.authorization = `Bearer ${key}`;
    try {
      const res = await this.fetch(`${p.baseUrl.replace(/\/$/, "")}/models`, { headers, signal: AbortSignal.timeout(5000) });
      return { ok: res.ok, status: res.status, policy: this.policyCheck(p) };
    } catch (e) {
      return { ok: false, error: e.message, policy: this.policyCheck(p) };
    }
  }

  describe() {
    return this.providers.map((p) => ({
      id: p.id,
      baseUrl: p.baseUrl,
      billing: p.billing,
      freeVerified: p.freeVerified,
      priority: p.priority,
      enabled: p.enabled,
      models: p.models,
      policy: this.policyCheck(p),
      state: this.state(p.id),
      hasKey: p.apiKeyEnv ? Boolean(this.env[p.apiKeyEnv]) : null,
    }));
  }
}

function toGatewayError(e, providerId, signal) {
  if (signal?.aborted) return new GatewayError("aborted", "Request cancelled", { provider: providerId });
  if (e?.name === "TimeoutError") return new GatewayError("timeout", "Provider timed out", { provider: providerId });
  if (e?.name === "AbortError") return new GatewayError("aborted", "Request aborted", { provider: providerId });
  return new GatewayError("unavailable", e?.message ?? String(e), { provider: providerId });
}

export function normalizeProvider(p) {
  if (!p.id || !p.baseUrl) throw new Error(`Provider config needs id and baseUrl: ${JSON.stringify(p)}`);
  const billing = ["free", "local", "paid", "unknown"].includes(p.billing) ? p.billing : "unknown";
  return {
    type: "openai-compatible",
    enabled: true,
    priority: 100,
    maxConcurrency: billing === "local" ? 1 : 4,
    timeoutMs: billing === "local" ? 300_000 : 120_000,
    apiKeyEnv: null,
    ...p,
    billing,
    freeVerified: p.freeVerified === true,
    models: { default: "auto", ...(p.models ?? {}) },
  };
}
