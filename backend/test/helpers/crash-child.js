// Child process used by the restart test: runs the scheduler against a shared DB until it is SIGKILLed.
import path from "node:path";
import { createCompany } from "../../src/company.js";

const [dir, providerUrl] = process.argv.slice(2);
const company = createCompany({
  dbPath: path.join(dir, "office.db"),
  workspaceRoot: path.join(dir, "workspace"),
  config: { providers: [{ id: "free-a", baseUrl: providerUrl, billing: "free", freeVerified: true, priority: 1, timeoutMs: 60_000 }], scheduler: { concurrency: 1, tickMs: 50, leaseMs: 400, minFreeMemMb: 0 } },
  env: {},
  workerId: "process-1",
});
company.scheduler.start();
process.send?.("started");
