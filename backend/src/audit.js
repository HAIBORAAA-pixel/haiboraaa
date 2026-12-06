// Append-only, hash-chained audit log. Every row stores the hash of the previous row, so any
// edit/deletion of history is detectable with verifyChain().
import { EventEmitter } from "node:events";
import { json, tx } from "./db.js";
import { sha256 } from "./util.js";

export class AuditLog extends EventEmitter {
  constructor(db, clock = Date) {
    super();
    this.db = db;
    this.clock = clock;
  }

  record({ actor, action, taskId = null, agentId = null, provider = null, model = null, data = {} }) {
    const entry = tx(this.db, () => {
      const prev = this.db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").get();
      const ts = this.clock.now();
      const prevHash = prev?.hash ?? null;
      const body = { ts, actor, action, taskId, agentId, provider, model, data, prevHash };
      const hash = sha256(body);
      const { lastInsertRowid } = this.db
        .prepare(
          `INSERT INTO audit_log (ts, actor, action, task_id, agent_id, provider, model, data, prev_hash, hash)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(ts, actor, action, taskId, agentId, provider, model, json.str(data), prevHash, hash);
      return { id: Number(lastInsertRowid), ...body, hash };
    });
    this.emit("entry", entry);
    return entry;
  }

  list({ taskId, limit = 200 } = {}) {
    const rows = taskId
      ? this.db.prepare("SELECT * FROM audit_log WHERE task_id = ? ORDER BY id DESC LIMIT ?").all(taskId, limit)
      : this.db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit);
    return rows.map((r) => ({ ...r, data: json.parse(r.data, {}) }));
  }

  verifyChain() {
    const rows = this.db.prepare("SELECT * FROM audit_log ORDER BY id ASC").all();
    let prevHash = null;
    for (const r of rows) {
      const body = {
        ts: r.ts,
        actor: r.actor,
        action: r.action,
        taskId: r.task_id,
        agentId: r.agent_id,
        provider: r.provider,
        model: r.model,
        data: json.parse(r.data, {}),
        prevHash: r.prev_hash,
      };
      if (r.prev_hash !== prevHash || sha256(body) !== r.hash) return { ok: false, brokenAt: r.id };
      prevHash = r.hash;
    }
    return { ok: true, entries: rows.length };
  }
}
