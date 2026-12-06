// SQLite persistence layer (node:sqlite, zero native dependencies — works on Windows without build tools).
// Everything that must survive a crash/restart lives here: tasks, checkpoints, operations ledger,
// reviews, approvals, memory, audit log, model calls and provider health.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const MIGRATIONS = [
  // v1 — initial schema
  `
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    department TEXT NOT NULL,
    instructions TEXT NOT NULL,
    instructions_version INTEGER NOT NULL DEFAULT 1,
    permissions TEXT NOT NULL DEFAULT '{}',
    task_types TEXT NOT NULL DEFAULT '[]',
    model_policy TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    project_id TEXT,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    task_type TEXT NOT NULL DEFAULT 'general',
    success_criteria TEXT NOT NULL DEFAULT '[]',
    verifiers TEXT NOT NULL DEFAULT '[]',
    review_policy TEXT NOT NULL DEFAULT '{}',
    privacy TEXT NOT NULL DEFAULT 'normal',
    priority INTEGER NOT NULL DEFAULT 5,
    status TEXT NOT NULL,
    assigned_agent TEXT,
    reviewer_agent TEXT NOT NULL DEFAULT 'chief',
    depends_on TEXT NOT NULL DEFAULT '[]',
    plan TEXT NOT NULL DEFAULT '[]',
    current_step INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    failures INTEGER NOT NULL DEFAULT 0,
    max_failures INTEGER NOT NULL DEFAULT 3,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    not_before INTEGER NOT NULL DEFAULT 0,
    next_model_hint TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    workspace_dir TEXT,
    repo_path TEXT,
    result TEXT,
    last_error TEXT,
    created_by TEXT NOT NULL DEFAULT 'owner',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER
  );
  CREATE INDEX idx_tasks_status ON tasks(status, priority);

  CREATE TABLE checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    step_index INTEGER NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT '{}',
    output TEXT,
    files TEXT NOT NULL DEFAULT '[]',
    agent_id TEXT,
    provider TEXT,
    model TEXT,
    git_ref TEXT,
    prev_hash TEXT,
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_checkpoints_task ON checkpoints(task_id, id);

  CREATE TABLE task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_events_task ON task_events(task_id, id);

  CREATE TABLE operations (
    idempotency_key TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    reviewer TEXT NOT NULL,
    executor TEXT,
    verdict TEXT NOT NULL,
    checks TEXT NOT NULL DEFAULT '[]',
    feedback TEXT,
    provider TEXT,
    model TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_reviews_task ON reviews(task_id, id);

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    destination TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    payload_summary TEXT,
    requested_by TEXT NOT NULL,
    task_id TEXT,
    status TEXT NOT NULL,
    decided_by TEXT,
    decided_at INTEGER,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE memory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    key TEXT,
    content TEXT NOT NULL,
    source TEXT,
    confidence REAL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX idx_memory_scope ON memory(scope, scope_id, kind);

  CREATE TABLE memory_grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    grantee TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    task_id TEXT,
    agent_id TEXT,
    provider TEXT,
    model TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    prev_hash TEXT,
    hash TEXT NOT NULL
  );

  CREATE TABLE model_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT,
    agent_id TEXT,
    provider TEXT NOT NULL,
    requested_model TEXT,
    actual_model TEXT,
    status TEXT NOT NULL,
    error_kind TEXT,
    error TEXT,
    latency_ms INTEGER,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    cost_usd REAL NOT NULL DEFAULT 0,
    failover_from TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE provider_state (
    provider TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    cooldown_until INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
];

export function openDb(dbPath = ":memory:") {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const { user_version: current } = db.prepare("PRAGMA user_version").get();
  for (let v = current; v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return db;
}

/** Run fn inside an IMMEDIATE transaction (serialises writers across processes, e.g. MCP + backend). */
export function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw err;
  }
}

export const json = {
  parse(value, fallback = null) {
    if (value === null || value === undefined) return fallback;
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  },
  str(value) {
    return JSON.stringify(value ?? null);
  },
};
