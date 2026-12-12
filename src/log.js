// Центральне логгування: кожен рядок іде в БД (table logs) + в консоль.
// Логів багато і вони детальні — так і має бути (вимога: "очень подробные").
import { getDb } from './db.js';

function consoleLog(level, source, message) {
  if (process.env.AUTOMATOR_CONSOLE === 'off') return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} [${source}] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

// Успішний полінг UI не пишемо: /state кожні 3 с і /logs кожні 2.5 с забивали журнал агента.
const QUIET_GET = new Set(['/api/state', '/api/logs', '/api/healthz']);

export function shouldLogHttp(method, url) {
  if (method !== 'GET') return true;
  const path = String(url || '').split('?')[0];
  if (QUIET_GET.has(path)) return false;
  if (/^\/api\/tasks\/\d+\/reports$/.test(path)) return false;
  return true;
}

export function log(level, source, message, ctx = {}) {
  try {
    const db = getDb();
    db.prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), ctx.taskId ?? null, ctx.runId ?? null, level, source, String(message));
  } catch {
    // БД ще не готова (стартові логи) — лише консоль
  }
  consoleLog(level, source, message);
}

export const logger = {
  debug: (source, message, ctx) => log('debug', source, message, ctx),
  info: (source, message, ctx) => log('info', source, message, ctx),
  warn: (source, message, ctx) => log('warn', source, message, ctx),
  error: (source, message, ctx) => log('error', source, message, ctx),
};
