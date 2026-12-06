// Test harness: real HTTP mock providers (OpenAI-compatible) + temp company instances.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompany } from "../../src/company.js";

/**
 * Start a mock OpenAI-compatible provider.
 * `behavior(ctx)` returns { status?, content?, body?, headers? } where ctx = { kind, body, n, messages, user, system }.
 * kind is 'plan' | 'review' | 'step' (detected from the prompt).
 */
export async function mockProvider(name, behavior) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.method === "GET" && req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: `${name}-model` }] }));
    }
    const body = JSON.parse(raw || "{}");
    const system = body.messages?.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages?.find((m) => m.role === "user")?.content ?? "";
    const kind = system.includes("acting as REVIEWER") ? "review" : system.includes('Return ONLY JSON: {"taskType"') ? "plan" : "step";
    const ctx = { kind, body, n: calls.length, system, user, messages: body.messages };
    calls.push(ctx);
    const out = (await behavior(ctx)) ?? {};
    const status = out.status ?? 200;
    res.writeHead(status, { "content-type": "application/json", ...(out.headers ?? {}) });
    if (status !== 200) return res.end(JSON.stringify(out.body ?? { error: { message: "error" } }));
    res.end(JSON.stringify({ id: "x", model: `${name}-model`, choices: [{ message: { role: "assistant", content: out.content ?? "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    name,
    calls,
    url: `http://127.0.0.1:${port}/v1`,
    stepCalls: () => calls.filter((c) => c.kind === "step"),
    close: () => new Promise((r) => server.close(r)),
  };
}

export const APPROVE = JSON.stringify({ verdict: "approve", issues: [], feedback: "" });

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "office-studio-test-"));
}

export function makeCompany({ dir = tempDir(), providers = [], workerId = "test-worker", leaseMs = 60_000, allowCommands = [] } = {}) {
  const company = createCompany({
    dbPath: path.join(dir, "office.db"),
    workspaceRoot: path.join(dir, "workspace"),
    config: { providers, allowCommands, scheduler: { concurrency: 2, tickMs: 50, leaseMs, minFreeMemMb: 0 } },
    env: {},
    workerId,
  });
  return { company, dir };
}

export function freeProvider(mock, extra = {}) {
  return { id: mock.name, baseUrl: mock.url, billing: "free", freeVerified: true, priority: 1, timeoutMs: 5000, models: { default: `${mock.name}-default` }, ...extra };
}
