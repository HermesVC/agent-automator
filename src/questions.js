// Питання агента до людини. Два канали:
//  1) живий прогін: агент викликає `node scripts/ask.mjs "…"`, той створює рядок тут і
//     чекає відповіді; поки питання відкрите, таймер прогону стоїть на паузі (src/deadline.js);
//  2) блок у фінальному звіті `<<<QUESTION>>> … <<<END_QUESTION>>>` — для агентів без
//     мережі/шелла; питання з'являється після завершення прогону, а відповідь запускає
//     наступний прогін (trigger='answered') і потрапляє в його промпт.
import { getDb } from './db.js';
import { nowIso } from './store.js';

export const QUESTION_OPEN = '<<<QUESTION>>>';
export const QUESTION_CLOSE = '<<<END_QUESTION>>>';

export const Q_PENDING = 'pending';
export const Q_ANSWERED = 'answered';
export const Q_EXPIRED = 'expired';
export const Q_CANCELLED = 'cancelled';

const SOURCE_TOOL = 'tool';
const SOURCE_BLOCK = 'block';

function rowToQuestion(row) {
  if (!row) return null;
  const q = { ...row };
  try {
    q.options = JSON.parse(row.options_json || '[]');
  } catch {
    q.options = [];
  }
  if (!Array.isArray(q.options)) q.options = [];
  q.consumed = !!row.consumed;
  return q;
}

export function createQuestion({ runId = null, taskId = null, provider = '', question, options = [], timeoutSec = 1800, source = SOURCE_TOOL }) {
  const text = String(question ?? '').trim();
  if (!text) throw new Error('Питання порожнє');
  if (text.length > 4000) throw new Error('Питання задовге (максимум 4000 символів)');
  // Один варіант на рядок; `|` розділяє варіанти (така ж угода, як в `--options` у ask.mjs).
  const opts = (Array.isArray(options) ? options : [options])
    .flatMap((s) => String(s ?? '').split('|'))
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
  const timeout = Math.min(source === SOURCE_BLOCK ? 30 * 86400 : 7200, Math.max(10, Number(timeoutSec) || 1800));
  const now = nowIso();
  const expires = new Date(Date.now() + timeout * 1000).toISOString();
  const r = getDb()
    .prepare(
      `INSERT INTO questions (run_id, task_id, provider, question, options_json, status, answer, source, created_at, expires_at, consumed)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, 0)`
    )
    .run(runId == null ? null : Number(runId), taskId == null ? null : Number(taskId), String(provider || ''),
      text, JSON.stringify(opts), Q_PENDING, source === SOURCE_BLOCK ? SOURCE_BLOCK : SOURCE_TOOL, now, expires);
  return getQuestion(Number(r.lastInsertRowid));
}

export function getQuestion(id) {
  return rowToQuestion(getDb().prepare('SELECT * FROM questions WHERE id = ?').get(Number(id)));
}

export function listQuestions({ status = null, taskId = null, runId = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (taskId != null) { where.push('task_id = ?'); args.push(Number(taskId)); }
  if (runId != null) { where.push('run_id = ?'); args.push(Number(runId)); }
  const sql = `SELECT * FROM questions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
  return getDb().prepare(sql).all(...args, Math.min(500, Math.max(1, Number(limit) || 50))).map(rowToQuestion);
}

export function pendingQuestions(limit = 100) {
  return listQuestions({ status: Q_PENDING, limit });
}

export function pendingCount() {
  return Number(getDb().prepare('SELECT COUNT(*) AS c FROM questions WHERE status = ?').get(Q_PENDING).c);
}

// Чи є у прогону відкрите питання — гэйт для таймера прогону.
export function pendingForRun(runId) {
  if (runId == null) return 0;
  return Number(getDb().prepare('SELECT COUNT(*) AS c FROM questions WHERE status = ? AND run_id = ?').get(Q_PENDING, Number(runId)).c);
}

function setStatus(id, status, answer = null) {
  const db = getDb();
  const r = db
    .prepare('UPDATE questions SET status = ?, answer = COALESCE(?, answer), answered_at = ? WHERE id = ? AND status = ?')
    .run(status, answer, nowIso(), Number(id), Q_PENDING);
  return Number(r.changes) > 0;
}

export function answerQuestion(id, answer) {
  const text = String(answer ?? '').trim();
  if (!text) return { ok: false, reason: 'empty_answer' };
  const q = getQuestion(id);
  if (!q) return { ok: false, reason: 'not_found' };
  if (q.status !== Q_PENDING) return { ok: false, reason: 'not_pending', question: q };
  if (!setStatus(id, Q_ANSWERED, text)) return { ok: false, reason: 'not_pending', question: getQuestion(id) };
  return { ok: true, question: getQuestion(id) };
}

export function dismissQuestion(id) {
  const q = getQuestion(id);
  if (!q) return { ok: false, reason: 'not_found' };
  if (q.status !== Q_PENDING) return { ok: false, reason: 'not_pending', question: q };
  if (!setStatus(id, Q_EXPIRED, null)) return { ok: false, reason: 'not_pending', question: getQuestion(id) };
  return { ok: true, question: getQuestion(id) };
}

// Протерміновані питання (живий прогін міг померти, а питання залишитись).
export function expireStale(now = Date.now()) {
  const r = getDb()
    .prepare('UPDATE questions SET status = ? WHERE status = ? AND expires_at IS NOT NULL AND expires_at < ?')
    .run(Q_EXPIRED, Q_PENDING, new Date(now).toISOString());
  return Number(r.changes);
}

export function cancelForRun(runId) {
  if (runId == null) return 0;
  const r = getDb().prepare('UPDATE questions SET status = ?, answered_at = ? WHERE status = ? AND run_id = ?')
    .run(Q_CANCELLED, nowIso(), Q_PENDING, Number(runId));
  return Number(r.changes);
}

export function cancelForTask(taskId) {
  if (taskId == null) return 0;
  const r = getDb().prepare('UPDATE questions SET status = ?, answered_at = ? WHERE status = ? AND task_id = ?')
    .run(Q_CANCELLED, nowIso(), Q_PENDING, Number(taskId));
  return Number(r.changes);
}

// Відповідь на блок-питання, ще не витрачена в промпті (живі питання доходять одразу).
export function unconsumedAnswers(taskId, limit = 3) {
  return getDb()
    .prepare("SELECT * FROM questions WHERE task_id = ? AND status = ? AND source = 'block' AND consumed = 0 ORDER BY id DESC LIMIT ?")
    .all(Number(taskId), Q_ANSWERED, Math.max(1, Number(limit) || 1))
    .map(rowToQuestion);
}

export function markConsumed(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((id) => Number(id)).filter(Number.isFinite);
  if (!list.length) return 0;
  const db = getDb();
  const stmt = db.prepare('UPDATE questions SET consumed = 1 WHERE id = ?');
  for (const id of list) stmt.run(id);
  return list.length;
}

// Блок у кінці звіту: <<<QUESTION>>> текст [options: A | B] <<<END_QUESTION>>>
export function parseQuestionBlock(text) {
  const s = String(text ?? '');
  const i = s.lastIndexOf(QUESTION_OPEN);
  if (i === -1) return null;
  const rest = s.slice(i + QUESTION_OPEN.length);
  const j = rest.indexOf(QUESTION_CLOSE);
  if (j === -1) return null;
  const body = rest.slice(0, j).trim();
  if (!body) return null;
  // Рядок `options: A | B` може бути до або після тексту питання.
  const lines = body.split(/\r?\n/);
  const optIdx = lines.findIndex((l) => /^\s*options\s*:/i.test(l));
  let options = [];
  if (optIdx !== -1) {
    options = lines[optIdx].replace(/^\s*options\s*:/i, '').split('|').map((x) => x.trim()).filter(Boolean).slice(0, 10);
    lines.splice(optIdx, 1);
  }
  return { question: lines.join('\n').trim(), options };
}
