// Per-agent performance evaluation computed from persisted history (no extra bookkeeping).
export function agentMetrics(db) {
  const agents = db.prepare("SELECT id, name FROM agents").all();
  return agents.map(({ id, name }) => {
    const t = db
      .prepare(
        `SELECT COUNT(*) total,
                SUM(status='approved') approved,
                SUM(status='failed') failed,
                SUM(status='approved' AND attempts=1) first_pass,
                AVG(CASE WHEN status='approved' THEN attempts END) avg_attempts,
                AVG(CASE WHEN completed_at IS NOT NULL AND started_at IS NOT NULL THEN completed_at - started_at END) avg_ms
         FROM tasks WHERE assigned_agent = ?`,
      )
      .get(id);
    const r = db.prepare(`SELECT COUNT(*) reviews, SUM(verdict='approved') ok FROM reviews WHERE executor = ?`).get(id);
    const m = db
      .prepare(`SELECT COUNT(*) calls, SUM(status='error') errors, SUM(COALESCE(prompt_tokens,0)+COALESCE(completion_tokens,0)) tokens, SUM(cost_usd) cost FROM model_calls WHERE agent_id = ?`)
      .get(id);
    const total = Number(t.total ?? 0);
    const approved = Number(t.approved ?? 0);
    return {
      agentId: id,
      name,
      tasks: total,
      approved,
      failed: Number(t.failed ?? 0),
      acceptanceRate: total ? approved / total : null,
      firstPassRate: approved ? Number(t.first_pass ?? 0) / approved : null,
      reworkRate: t.avg_attempts ? Number(t.avg_attempts) - 1 : null,
      reviewPassRate: r.reviews ? Number(r.ok ?? 0) / Number(r.reviews) : null,
      avgDurationMs: t.avg_ms ? Math.round(Number(t.avg_ms)) : null,
      modelCalls: Number(m.calls ?? 0),
      modelErrors: Number(m.errors ?? 0),
      tokens: Number(m.tokens ?? 0),
      costUsd: Number(m.cost ?? 0),
    };
  });
}
