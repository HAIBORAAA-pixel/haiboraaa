// Multi-level memory with access control.
//   scopes: agent | company | project | task | personal
//   kinds : working | episodic | semantic | procedural
// Personal memory is isolated from the company: no company agent can read it without an explicit
// owner grant. Nothing is saved automatically — callers write memories deliberately, with source,
// date and confidence.
import { CHIEF, OWNER, PolicyError } from "./policy.js";

export const SCOPES = ["agent", "company", "project", "task", "personal"];
export const KINDS = ["working", "episodic", "semantic", "procedural"];
export const PERSONAL_OWNER_ID = "owner";

export class Memory {
  constructor(db, audit, agents, clock = Date) {
    this.db = db;
    this.audit = audit;
    this.agents = agents;
    this.clock = clock;
  }

  #hasGrant(scope, scopeId, actor) {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM memory_grants WHERE scope = ? AND scope_id = ? AND grantee = ? AND revoked_at IS NULL")
        .get(scope, scopeId, actor),
    );
  }

  #isOnTask(taskId, actor) {
    return Boolean(this.db.prepare("SELECT 1 FROM tasks WHERE id = ? AND (assigned_agent = ? OR reviewer_agent = ?)").get(taskId, actor, actor));
  }

  #isOnProject(projectId, actor) {
    return Boolean(
      this.db.prepare("SELECT 1 FROM tasks WHERE project_id = ? AND (assigned_agent = ? OR reviewer_agent = ?) LIMIT 1").get(projectId, actor, actor),
    );
  }

  canAccess(actor, scope, scopeId) {
    if (actor === OWNER) return true;
    if (this.#hasGrant(scope, scopeId, actor)) return true;
    switch (scope) {
      case "personal":
        // Chief (the personal assistant brain) and personal-department agents only; company agents need a grant.
        if (actor === CHIEF) return true;
        return Boolean(this.agents.get(actor)?.permissions?.personal);
      case "company":
        return actor === CHIEF || Boolean(this.agents.get(actor)) || actor.startsWith("mcp:");
      case "agent":
        return actor === CHIEF || actor === scopeId;
      case "task":
        return actor === CHIEF || this.#isOnTask(scopeId, actor);
      case "project":
        return actor === CHIEF || this.#isOnProject(scopeId, actor);
      default:
        return false;
    }
  }

  #assert(actor, scope, scopeId) {
    if (!SCOPES.includes(scope)) throw new PolicyError(`Unknown memory scope '${scope}'`, "bad_scope");
    if (!this.canAccess(actor, scope, scopeId)) {
      this.audit.record({ actor, action: "memory.access_denied", data: { scope, scopeId } });
      throw new PolicyError(`${actor} may not access ${scope} memory '${scopeId}'`, "memory_denied");
    }
  }

  write({ scope, scopeId, kind = "semantic", key = null, content, source = null, confidence = null, actor, ttlMs = null }) {
    this.#assert(actor, scope, scopeId);
    if (!KINDS.includes(kind)) throw new PolicyError(`Unknown memory kind '${kind}'`, "bad_kind");
    if (!content || typeof content !== "string") throw new Error("memory content must be a non-empty string");
    const now = this.clock.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO memory (scope, scope_id, kind, key, content, source, confidence, created_by, created_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(scope, scopeId, kind, key, content, source, confidence, actor, now, ttlMs ? now + ttlMs : null);
    this.audit.record({ actor, action: "memory.write", data: { scope, scopeId, kind, key, id: Number(lastInsertRowid) } });
    return Number(lastInsertRowid);
  }

  read({ scope, scopeId, kind = null, query = null, limit = 20, actor }) {
    this.#assert(actor, scope, scopeId);
    const now = this.clock.now();
    const params = [scope, scopeId, now];
    let sql = "SELECT * FROM memory WHERE scope = ? AND scope_id = ? AND (expires_at IS NULL OR expires_at > ?)";
    if (kind) {
      sql += " AND kind = ?";
      params.push(kind);
    }
    if (query) {
      sql += " AND (content LIKE ? OR key LIKE ?)";
      params.push(`%${query}%`, `%${query}%`);
    }
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?";
    params.push(limit);
    return this.db.prepare(sql).all(...params);
  }

  grant({ scope, scopeId, grantee, actor }) {
    if (actor !== OWNER) throw new PolicyError("Only the owner can grant memory access", "owner_only");
    this.db
      .prepare("INSERT INTO memory_grants (scope, scope_id, grantee, granted_by, created_at) VALUES (?,?,?,?,?)")
      .run(scope, scopeId, grantee, actor, this.clock.now());
    this.audit.record({ actor, action: "memory.grant", data: { scope, scopeId, grantee } });
  }

  revoke({ scope, scopeId, grantee, actor }) {
    if (actor !== OWNER) throw new PolicyError("Only the owner can revoke memory access", "owner_only");
    this.db
      .prepare("UPDATE memory_grants SET revoked_at = ? WHERE scope = ? AND scope_id = ? AND grantee = ? AND revoked_at IS NULL")
      .run(this.clock.now(), scope, scopeId, grantee);
    this.audit.record({ actor, action: "memory.revoke", data: { scope, scopeId, grantee } });
  }

  /** Compact context block for prompts, built only from scopes the actor is allowed to read. */
  contextFor({ actor, taskId, projectId, limit = 5 }) {
    const parts = [];
    const tryRead = (scope, scopeId, label) => {
      if (!scopeId || !this.canAccess(actor, scope, scopeId)) return;
      const rows = this.read({ scope, scopeId, limit, actor });
      if (rows.length) parts.push(`${label}:\n${rows.map((r) => `- ${r.content}${r.source ? ` (source: ${r.source})` : ""}`).join("\n")}`);
    };
    tryRead("company", "company", "Company knowledge");
    tryRead("project", projectId, "Project knowledge");
    tryRead("agent", actor, "Your own notes");
    tryRead("task", taskId, "Task notes");
    return parts.join("\n\n");
  }
}
