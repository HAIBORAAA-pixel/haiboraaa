#!/usr/bin/env node
// DEMO MODE — runs the real company engine against two SIMULATED providers so you can watch the
// whole lifecycle (plan → execute → quota exhaustion → handoff → failover → review → revision →
// approval) without any API key. Uses its own database (data/demo.db); your real data is untouched.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createCompany } from "../src/company.js";
import { createServer } from "../src/server.js";

const dataDir = path.resolve(import.meta.dirname, "..", "data");
fs.rmSync(path.join(dataDir, "demo.db"), { force: true });
fs.rmSync(path.join(dataDir, "demo.db-wal"), { force: true });
fs.rmSync(path.join(dataDir, "demo.db-shm"), { force: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function simulatedProvider(name, { quota = Infinity, delayMs = 600 } = {}) {
  let used = 0;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: `${name}-sim` }] }));
    const body = JSON.parse(raw || "{}");
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    await sleep(delayMs);
    if (++used > quota) {
      res.writeHead(429, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "RESOURCE_EXHAUSTED: simulated daily quota exceeded" } }));
    }
    let content;
    if (system.includes("acting as REVIEWER")) content = JSON.stringify({ verdict: "approve", issues: [], feedback: "" });
    else if (system.includes('Return ONLY JSON: {"taskType"'))
      content = JSON.stringify({ taskType: "research", successCriteria: ["Clear, correct and complete"], steps: [{ title: "Gather facts", instructions: "Collect the relevant facts" }, { title: "Write answer", instructions: "Write the final answer" }] });
    else if (/Compute the shaft/.test(user)) content = user.includes("Revision") ? "Torque T = P/ω = 5000 / 157.08 = 31.83 N·m\nAnswer: 31.83 N·m" : "Torque T = P/ω = 5000 / 157.08 = 3.18 N·m\nAnswer: 3.18 N·m";
    else content = `[${name}] Simulated result for: ${user.match(/CURRENT STEP [^\n]*/)?.[0] ?? "step"}`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: `${name}-sim`, choices: [{ message: { role: "assistant", content } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}/v1`)));
}

const freeUrl = await simulatedProvider("sim-cloud-free", { quota: 5 });
const localUrl = await simulatedProvider("sim-llamacpp", { delayMs: 1200 });

const company = createCompany({
  dbPath: path.join(dataDir, "demo.db"),
  workspaceRoot: path.resolve(import.meta.dirname, "..", "workspace", "demo"),
  config: {
    providers: [
      { id: "sim-cloud-free", baseUrl: freeUrl, billing: "free", freeVerified: true, priority: 1 },
      { id: "sim-llamacpp", baseUrl: localUrl, billing: "local", priority: 9 },
      { id: "paid-example", baseUrl: "http://127.0.0.1:9/v1", billing: "paid", priority: 0 },
    ],
    scheduler: { concurrency: 2, tickMs: 500, minFreeMemMb: 0 },
  },
  env: {},
  workerId: "demo-worker",
});

const host = process.env.OFFICE_STUDIO_HOST ?? "127.0.0.1";
const port = Number(process.env.OFFICE_STUDIO_PORT ?? 4319);
createServer(company, { ownerToken: process.env.OFFICE_OWNER_TOKEN ?? "demo-owner-token" }).listen(port, host, () =>
  console.log(`DEMO running → http://${host}:${port}  (simulated providers; paid-example is configured to prove it is never called)`),
);
company.scheduler.start();

company.memory.write({ scope: "company", scopeId: "company", content: "Office Studio runs on free models only unless the owner approves otherwise.", source: "owner", confidence: 1, actor: "owner" });
company.chief.createFromRequest("Research the best lightweight GGUF models for a 4GB VRAM laptop");
company.engine.createTask({ title: "Shaft torque check", goal: "Compute the shaft torque for P = 5 kW at 1500 rpm", taskType: "math", steps: ["Compute the shaft torque"], verifiers: [{ type: "numeric_answer", expected: 31.83, tolerance: 0.001 }] });
await sleep(4000);
company.chief.createFromRequest("Write a one-week study plan for my thermodynamics exam");
company.engine.createTask({ title: "Summarise personal notes (local-only)", goal: "Summarise my private notes", taskType: "study", privacy: "local-only", steps: ["Summarise"] });
