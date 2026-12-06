#!/usr/bin/env node
// office-studio CLI
//   serve            start the headless company (scheduler + HTTP API/dashboard)
//   status           print company status from the database
//   doctor           check config, providers (reachability + zero-cost policy), GPU, DB integrity
//   request "<text>" create a task from a natural-language request
//   task <id>        show a task with checkpoints and handoff summary
import { createCompany } from "./company.js";
import { createServer } from "./server.js";
import { probeGpu } from "./scheduler.js";

const [cmd = "serve", ...args] = process.argv.slice(2);

async function main() {
  const company = createCompany();
  switch (cmd) {
    case "serve": {
      const host = process.env.OFFICE_STUDIO_HOST ?? "127.0.0.1";
      const port = Number(process.env.OFFICE_STUDIO_PORT ?? 4319);
      const server = createServer(company);
      company.scheduler.on("error", (e) => console.error("[scheduler]", e));
      company.scheduler.start();
      server.listen(port, host, () => {
        console.log(`Office Studio backend running on http://${host}:${port}`);
        console.log(`Config: ${company.config.path ?? "(none — no providers configured)"}`);
        if (!process.env.OFFICE_OWNER_TOKEN) console.log("WARNING: OFFICE_OWNER_TOKEN not set — owner approvals are disabled until you set it.");
      });
      const shutdown = async () => {
        console.log("Shutting down — running tasks keep their checkpoints and resume on next start.");
        server.close();
        await company.close();
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return;
    }
    case "status":
      console.log(JSON.stringify(company.status(), null, 2));
      break;
    case "request": {
      const { task, engine } = company.chief.createFromRequest(args.join(" "));
      console.log(`Created ${task.id} → ${engine} engine, agent ${task.assignedAgent}, reviewer ${task.reviewerAgent}`);
      break;
    }
    case "task": {
      const t = company.engine.get(args[0]);
      if (!t) throw new Error("task not found");
      console.log(JSON.stringify({ task: t, integrity: company.engine.verifyCheckpoints(t.id) }, null, 2));
      console.log(`\n${company.engine.handoffSummary(t.id)}`);
      break;
    }
    case "doctor": {
      console.log(`Node ${process.version}`);
      console.log(`Config: ${company.config.path ?? "none"}`);
      for (const p of company.gateway.describe()) {
        const probe = await company.gateway.probe(p.id);
        console.log(`- ${p.id.padEnd(14)} billing=${p.billing.padEnd(7)} policy=${p.policy.allowed ? "ALLOWED" : `REFUSED (${p.policy.reason})`} reachable=${probe.ok ? "yes" : `no (${probe.error ?? probe.status})`} key=${p.hasKey === null ? "n/a" : p.hasKey ? "set" : "MISSING"}`);
      }
      console.log("GPU:", (await probeGpu()) ?? "nvidia-smi not available");
      console.log("Audit chain:", company.audit.verifyChain());
      console.log("Resources:", company.scheduler.resources());
      break;
    }
    default:
      console.log("usage: office-studio [serve|status|doctor|request <text>|task <id>]");
  }
  await company.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
