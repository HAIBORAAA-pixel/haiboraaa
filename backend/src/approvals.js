// Owner approvals. An approval is bound to (action, destination, sha256(payload)), expires, and is
// consumed exactly once. There is deliberately no "approve everything in the future" option.
import { isSensitive, OWNER, PolicyError } from "./policy.js";
import { newId, sha256 } from "./util.js";
import { tx } from "./db.js";

export class Approvals {
  constructor(db, audit, clock = Date) {
    this.db = db;
    this.audit = audit;
    this.clock = clock;
  }

  request({ action, destination, payload, summary, requestedBy, taskId = null, ttlMs = 24 * 3600_000 }) {
    if (!isSensitive(action)) throw new PolicyError(`'${action}' is not a sensitive action`, "not_sensitive");
    const id = newId("apr");
    const now = this.clock.now();
    const payloadHash = sha256(payload ?? null);
    this.db
      .prepare(
        `INSERT INTO approvals (id, action, destination, payload_hash, payload_summary, requested_by, task_id, status, expires_at, created_at)
         VALUES (?,?,?,?,?,?,?,'pending',?,?)`,
      )
      .run(id, action, String(destination), payloadHash, summary ?? null, requestedBy, taskId, now + ttlMs, now);
    this.audit.record({ actor: requestedBy, action: "approval.requested", taskId, data: { id, action, destination, summary } });
    return this.get(id);
  }

  get(id) {
    return this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) ?? null;
  }

  list({ status } = {}) {
    return status
      ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC").all(status)
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200").all();
  }

  /** Only the human owner can decide. Agents, MCP clients and the Chief cannot. */
  decide(id, { approve, actor }) {
    if (actor !== OWNER) throw new PolicyError("Only the owner can approve or deny sensitive actions", "owner_only");
    const row = this.get(id);
    if (!row) throw new PolicyError(`Approval ${id} not found`, "not_found");
    if (row.status !== "pending") throw new PolicyError(`Approval ${id} is already ${row.status}`, "not_pending");
    const now = this.clock.now();
    const status = row.expires_at < now ? "expired" : approve ? "approved" : "denied";
    this.db.prepare("UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(status, actor, now, id);
    this.audit.record({ actor, action: `approval.${status}`, taskId: row.task_id, data: { id, action: row.action, destination: row.destination } });
    return this.get(id);
  }

  /**
   * Atomically consume a matching approval. Returns the approval row or throws.
   * The payload must hash to exactly what was approved — changing a single byte invalidates it.
   */
  consume({ action, destination, payload, actor }) {
    const payloadHash = sha256(payload ?? null);
    const now = this.clock.now();
    const row = tx(this.db, () => {
      const match = this.db
        .prepare(
          `SELECT * FROM approvals WHERE action = ? AND destination = ? AND payload_hash = ? AND status = 'approved' AND expires_at >= ?
           ORDER BY decided_at ASC LIMIT 1`,
        )
        .get(action, String(destination), payloadHash, now);
      if (!match) return null;
      this.db.prepare("UPDATE approvals SET status = 'consumed', consumed_at = ? WHERE id = ?").run(now, match.id);
      return match;
    });
    if (!row) throw new PolicyError(`No valid owner approval for ${action} → ${destination}`, "approval_required");
    this.audit.record({ actor, action: "approval.consumed", taskId: row.task_id, data: { id: row.id, action, destination } });
    return row;
  }

  /** Non-consuming check (used by the gateway to decide whether to even try a paid provider). */
  hasValid({ action, destination, payload }) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM approvals WHERE action = ? AND destination = ? AND payload_hash = ? AND status = 'approved' AND expires_at >= ?`,
        )
        .get(action, String(destination), sha256(payload ?? null), this.clock.now()),
    );
  }
}
