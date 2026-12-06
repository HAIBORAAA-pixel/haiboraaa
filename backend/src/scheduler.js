// Central Task Queue + Resource Scheduler.
// • Runs independent tasks in parallel up to `concurrency`.
// • Dependencies, priorities, backoff and leases are enforced by TaskEngine.claim().
// • Does not start new work when free RAM is below `minFreeMemMb` (protects a 32 GB laptop that
//   may also be running llama.cpp, AutoCAD or SolidWorks).
// • Local models are protected separately by the gateway (local provider maxConcurrency = 1), so
//   20 agents can share ONE loaded GGUF model instead of loading 20.
// • Cancellation: polls cancel_requested and aborts the in-flight model request.
import os from "node:os";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";

export class Scheduler extends EventEmitter {
  constructor({ engine, worker, concurrency = 2, tickMs = 1000, minFreeMemMb = 1024, leaseMs = 60_000 }) {
    super();
    Object.assign(this, { engine, worker, concurrency, tickMs, minFreeMemMb, leaseMs });
    this.running = new Map(); // taskId -> { controller, promise }
    this.timer = null;
    this.stopped = true;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (err) {
        this.emit("error", err);
      }
      if (!this.stopped) this.timer = setTimeout(loop, this.tickMs);
    };
    loop();
  }

  async stop({ abortRunning = false } = {}) {
    this.stopped = true;
    clearTimeout(this.timer);
    if (abortRunning) for (const r of this.running.values()) r.controller.abort();
    await Promise.allSettled([...this.running.values()].map((r) => r.promise));
  }

  resources() {
    const freeMb = Math.round(os.freemem() / 1024 / 1024);
    return { freeMemMb: freeMb, totalMemMb: Math.round(os.totalmem() / 1024 / 1024), loadAvg: os.loadavg()[0], cpus: os.cpus().length, active: this.running.size, concurrency: this.concurrency };
  }

  /** One scheduling pass: propagate cancellations, then fill free slots. */
  async tick() {
    for (const [taskId, r] of this.running) {
      if (this.engine.get(taskId)?.cancelRequested) r.controller.abort();
    }
    const started = [];
    while (this.running.size < this.concurrency) {
      const res = this.resources();
      if (res.freeMemMb < this.minFreeMemMb) {
        this.emit("throttled", res);
        break;
      }
      const task = this.engine.claim(this.worker.workerId, this.leaseMs);
      if (!task) break;
      const controller = new AbortController();
      const promise = this.worker
        .process(task, { signal: controller.signal })
        .catch((err) => this.emit("error", err))
        .finally(() => {
          this.running.delete(task.id);
          this.emit("task_done", task.id);
        });
      this.running.set(task.id, { controller, promise });
      started.push(task.id);
    }
    return started;
  }

  /** Test/CLI helper: run until nothing is runnable and nothing is in flight. */
  async drain({ timeoutMs = 30_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.tick();
      if (this.running.size === 0) {
        await this.tick();
        if (this.running.size === 0) return;
      }
      await Promise.race([...this.running.values()].map((r) => r.promise));
      if (Date.now() > deadline) throw new Error("drain timeout");
    }
  }
}

/** Optional NVIDIA VRAM probe (nvidia-smi ships with the driver on Windows). Returns null if unavailable. */
export function probeGpu() {
  return new Promise((resolve) => {
    execFile("nvidia-smi", ["--query-gpu=name,memory.total,memory.used", "--format=csv,noheader,nounits"], { timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(null);
      const [name, total, used] = stdout.trim().split("\n")[0].split(",").map((s) => s.trim());
      resolve({ name, vramTotalMb: Number(total), vramUsedMb: Number(used) });
    });
  });
}
