import crypto from "node:crypto";

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function sha256(value) {
  const data = typeof value === "string" ? value : stableStringify(value);
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Deterministic JSON (sorted keys) so payload hashes are stable — used for approvals and idempotency. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.active < this.limit) {
      this.active++;
      return () => this.#release();
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active++;
    return () => this.#release();
  }
  #release() {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

export function truncate(text, max = 4000) {
  if (!text) return "";
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}
