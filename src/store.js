// CRUD: задачі, виконання (звіти), логи, налаштування.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getDb } from './db.js';
import { logger } from './log.js';

export function nowIso() {
  return new Date().toISOString();
}

// ---------- налаштування ----------

export function getSetting(key, def = null) {
  const r = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : def;
}

export function setSetting(key, value) {
  getDb()
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function allSettings() {
  return Object.fromEntries(getDb().prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
}

// ---------- задачі ----------

function rowToTask(row) {
  if (!row) return null;
  const t = { ...row };
  try {
    t.workdirs = JSON.parse(row.workdirs || '[]');
  } catch {
    t.workdirs = [];
  }
  t.enabled = !!row.enabled;
  t.session_log_enabled = !!row.session_log_enabled;
  t.ask_before_run = !!row.ask_before_run;
  t.approval_pending = !!row.approval_pending;
  t.session_log_max_tokens = row.session_log_max_tokens == null ? null : Number(row.session_log_max_tokens);
  return t;
}

export function listTasks() {
  return getDb().prepare('SELECT * FROM tasks ORDER BY id').all().map(rowToTask);
}

export function getTask(id) {
  return rowToTask(getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(id));
}

const TASK_FIELDS = ['name', 'provider', 'prompt', 'workdirs', 'interval_ms', 'timeout_sec', 'pi_args', 'shell_command', 'memory', 'session_log_enabled', 'session_log', 'session_log_max_tokens', 'ask_before_run', 'pre_script', 'post_script', 'thinking_level', 'run_mode', 'enabled'];

function taskValue(field, data) {
  if (field === 'workdirs') return JSON.stringify(data[field] || []);
  if (field === 'enabled' || field === 'session_log_enabled' || field === 'ask_before_run') return data[field] ? 1 : 0;
  if (field === 'session_log_max_tokens') {
    if (data[field] == null || data[field] === '') return null;
    return Math.round(Number(data[field]));
  }
  return data[field];
}

export function createTask(data) {
  const db = getDb();
  const now = nowIso();
  const next = data.enabled ? new Date(Date.now() + data.interval_ms).toISOString() : null;
  const r = db
    .prepare(
      `INSERT INTO tasks (name, provider, prompt, workdirs, interval_ms, timeout_sec, pi_args, shell_command, memory, session_log_enabled, session_log, session_log_max_tokens, ask_before_run, pre_script, post_script, thinking_level, run_mode, enabled, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      data.name, data.provider, data.prompt, JSON.stringify(data.workdirs || []),
      data.interval_ms, data.timeout_sec, data.pi_args || '', data.shell_command || '',
      data.memory || '', data.session_log_enabled ? 1 : 0, data.session_log || '',
      data.session_log_max_tokens ?? null, data.ask_before_run ? 1 : 0,
      data.pre_script || '', data.post_script || '',
      data.thinking_level || 'auto', data.run_mode || 'json',
      data.enabled ? 1 : 0, next, now, now
    );
  return getTask(Number(r.lastInsertRowid));
}

export function updateTask(id, data) {
  const db = getDb();
  const cur = getTask(id);
  if (!cur) return null;
  const fields = [];
  const vals = [];
  for (const f of TASK_FIELDS) {
    if (f in data) {
      fields.push(`${f} = ?`);
      vals.push(taskValue(f, data));
    }
  }
  const intervalChanged = data.interval_ms && data.interval_ms !== cur.interval_ms;
  if (intervalChanged) {
    // Новий інтервал скасовує очікування: пауза апрува не переноситься в новий строк.
    fields.push('next_run_at = ?');
    vals.push(new Date(Date.now() + data.interval_ms).toISOString());
    fields.push('approval_pending = ?');
    vals.push(0);
  } else if ('ask_before_run' in data && !data.ask_before_run && cur.approval_pending) {
    // Питання вимкнули, поки прогін чекав. Строк уже настав — беремо на найближчому tick.
    fields.push('approval_pending = ?');
    vals.push(0);
    fields.push('next_run_at = ?');
    vals.push(new Date().toISOString());
  }
  if (!fields.length) return cur;
  db.prepare(`UPDATE tasks SET ${fields.join(', ')}, updated_at = ? WHERE id = ?`).run(...vals, nowIso(), id);
  return getTask(id);
}

export function setTaskEnabled(id, enabled) {
  const db = getDb();
  const cur = getTask(id);
  if (!cur) return null;
  if (enabled && !cur.next_run_at && !cur.approval_pending) {
    db.prepare('UPDATE tasks SET enabled = 1, next_run_at = ?, updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() + cur.interval_ms).toISOString(), nowIso(), id);
  } else {
    db.prepare('UPDATE tasks SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, nowIso(), id);
  }
  return getTask(id);
}

// Відкласти прогін, що чекає підтвердження. Інтервал іде з цього моменту, час очікування не враховується.
export function postponeTask(id) {
  const cur = getTask(id);
  if (!cur) return null;
  if (!cur.approval_pending) return { task: cur, postponed: false };
  const next = new Date(Date.now() + Number(cur.interval_ms)).toISOString();
  touchTask(id, { approval_pending: 0, next_run_at: next });
  return { task: getTask(id), postponed: true };
}

// Коротке оновлення полів (next_run_at, last_*, memory) — без updated_at-конфліктів.
export function touchTask(id, patch) {
  const db = getDb();
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  const fields = entries.map(([k]) => `${k} = ?`);
  const vals = entries.map(([, v]) => v);
  db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...vals, id);
}

export function deleteTask(id) {
  const db = getDb();
  db.prepare('DELETE FROM logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM runs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM questions WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM steer WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  // сирі події (JSONL)
  const dir = path.join(config.dataDir, 'runs', String(id));
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* ігноруємо */ }
}

// ---------- виконання / звіти ----------

export function createRun(taskId, triggeredBy) {
  const r = getDb()
    .prepare('INSERT INTO runs (task_id, status, triggered_by, started_at) VALUES (?, ?, ?, ?)')
    .run(taskId, 'running', triggeredBy, nowIso());
  return Number(r.lastInsertRowid);
}

export function finalizeRun(runId, p) {
  const db = getDb();
  const clean = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v === undefined ? null : v]));
  const fields = Object.keys(clean).map((k) => `${k} = ?`);
  if (!fields.length) return;
  db.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`).run(...Object.values(clean), runId);
}

export function listRuns(taskId, { limit = 50, offset = 0 } = {}) {
  const rows = getDb()
    .prepare(
      `SELECT id, task_id, status, triggered_by, started_at, finished_at, duration_ms,
              exit_code, stop_reason, summary, error_message, usage, events_count, raw_log_path, report_json
       FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(taskId, limit, offset);
  return rows.map((r) => ({ ...r, usage: safeParse(r.usage) }));
}

export function getRun(runId) {
  const r = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  if (!r) return null;
  return { ...r, usage: safeParse(r.usage), report: safeParse(r.report_json) };
}

// При перезавантаженні застосунку «running»-виконання стають помилкою (процес агента мертвий).
export function markStaleRuns() {
  const r = getDb()
    .prepare("UPDATE runs SET status = 'error', finished_at = ?, error_message = 'Процес застосунку перезапущено — виконання перервано' WHERE status = 'running'")
    .run(nowIso());
  if (Number(r.changes) > 0) {
    logger.warn('store', `Позначено перервані виконання після рестарту: ${r.changes}`);
  }
}

function safeParse(s) {
  if (s === null || s === undefined) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ---------- логи ----------

export function queryLogs({ taskId = null, runId = null, level = null, afterId = null, limit = 200, latest = false } = {}) {
  const where = [];
  const vals = [];
  if (taskId !== null) { where.push('task_id = ?'); vals.push(taskId); }
  if (runId !== null) { where.push('run_id = ?'); vals.push(runId); }
  if (level) { where.push('level = ?'); vals.push(level); }
  if (afterId !== null) { where.push('id > ?'); vals.push(afterId); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const cols = 'id, ts, task_id, run_id, level, source, message';
  // Перша сторінка UI — хвіст журналу. Полінг далі йде ASC від after_id.
  if (latest && afterId === null) {
    vals.push(limit);
    return getDb().prepare(
      `SELECT ${cols} FROM (SELECT ${cols} FROM logs ${whereSql} ORDER BY id DESC LIMIT ?) ORDER BY id ASC`
    ).all(...vals);
  }
  vals.push(limit);
  return getDb().prepare(`SELECT ${cols} FROM logs ${whereSql} ORDER BY id ASC LIMIT ?`).all(...vals);
}

export function lastLogId({ taskId = null, runId = null } = {}) {
  const where = [];
  const vals = [];
  if (taskId !== null) { where.push('task_id = ?'); vals.push(taskId); }
  if (runId !== null) { where.push('run_id = ?'); vals.push(runId); }
  const sql = `SELECT MAX(id) AS m FROM logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
  const r = getDb().prepare(sql).get(...vals);
  return Number(r?.m ?? 0);
}
