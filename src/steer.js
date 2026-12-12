// Steering: жива підказка агенту під час прогону.
// Два режими (різницю видно в UI і в логах):
//   native — провайдер вміє передати повідомлення в уже запущений процес
//            (pi --mode rpc: {"type":"steer"}; далі — можливо, claude --input-format stream-json);
//   queue  — агент читає чергу сам через scripts/steer.mjs (працює для будь-якого CLI).
// Черга не мовчить: те, що не забрали до кінця прогону, стає 'missed' і видно у звіті.
import { getDb } from './db.js';
import { nowIso } from './store.js';

export const STEER_PENDING = 'pending';
export const STEER_DELIVERED = 'delivered';
export const STEER_MISSED = 'missed';

function row(row) {
  return row ? { ...row } : null;
}

export function createSteer({ runId, taskId = null, text, mode = 'queue', status = STEER_PENDING }) {
  const t = String(text ?? '').trim();
  if (!t) throw new Error('Порожнє повідомлення для steering');
  if (t.length > 8000) throw new Error('Steering: максимум 8000 символів');
  const r = getDb()
    .prepare('INSERT INTO steer (run_id, task_id, text, status, mode, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(Number(runId), taskId == null ? null : Number(taskId), t, status, mode, nowIso(), status === STEER_DELIVERED ? nowIso() : null);
  return row(getDb().prepare('SELECT * FROM steer WHERE id = ?').get(Number(r.lastInsertRowid)));
}

export function listSteer({ runId = null, taskId = null, status = null, limit = 100 } = {}) {
  const where = [];
  const args = [];
  if (runId != null) { where.push('run_id = ?'); args.push(Number(runId)); }
  if (taskId != null) { where.push('task_id = ?'); args.push(Number(taskId)); }
  if (status) { where.push('status = ?'); args.push(status); }
  const sql = `SELECT * FROM steer ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id ASC LIMIT ?`;
  return getDb().prepare(sql).all(...args, Math.min(500, Math.max(1, Number(limit) || 100))).map(row);
}

// Забрати чергу: одразу позначаємо delivered, інакше агент читатиме те саме двічі.
export function takePendingSteer(runId) {
  if (runId == null) return [];
  const db = getDb();
  const rows = db.prepare("SELECT * FROM steer WHERE run_id = ? AND status = ? AND mode = 'queue' ORDER BY id ASC").all(Number(runId), STEER_PENDING).map(row);
  if (!rows.length) return [];
  db.prepare("UPDATE steer SET status = ?, delivered_at = ? WHERE run_id = ? AND status = ? AND mode = 'queue'")
    .run(STEER_DELIVERED, nowIso(), Number(runId), STEER_PENDING);
  return rows;
}

export function pendingSteerCount(runId) {
  if (runId == null) return 0;
  return Number(getDb().prepare("SELECT COUNT(*) AS c FROM steer WHERE run_id = ? AND status = ?").get(Number(runId), STEER_PENDING).c);
}

// Кінець прогону: те, що так і не забрали, фіксуємо як missed — це не «успіх».
export function sealSteer(runId) {
  if (runId == null) return 0;
  const r = getDb().prepare("UPDATE steer SET status = ? WHERE run_id = ? AND status = ?").run(STEER_MISSED, Number(runId), STEER_PENDING);
  return Number(r.changes);
}

export function steerSummary(runId) {
  const rows = listSteer({ runId, limit: 500 });
  const by = { total: rows.length, delivered: 0, pending: 0, missed: 0, native: 0, queue: 0 };
  for (const s of rows) {
    if (by[s.status] !== undefined) by[s.status] += 1;
    if (by[s.mode] !== undefined) by[s.mode] += 1;
  }
  return by;
}
