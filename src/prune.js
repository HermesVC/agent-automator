// Прибирання старих даних (retention). Правило за замовчуванням — 3 місяці (90 днів).
// Запускається: (1) СКРИПТОМ ПЕРЕД ЗБЕРЕЖЕННЯМ НОВОГО ЗВІТУ (вимога), (2) раз на годину як
// запас безпеки, (3) вручну: npm run prune або кнопка в UI.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getDb } from './db.js';
import { logger } from './log.js';
import { getSetting } from './store.js';

export function retentionDays() {
  const n = Number(getSetting('retention_days', '90'));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 90;
}

export function prune({ days = retentionDays() } = {}) {
  const db = getDb();
  const cutoffIso = new Date(Date.now() - days * 86400000).toISOString();
  const cutoffMs = Date.now() - days * 86400000;

  const rRuns = db.prepare('DELETE FROM runs WHERE COALESCE(finished_at, started_at) < ?').run(cutoffIso);
  const rLogs = db.prepare('DELETE FROM logs WHERE ts < ?').run(cutoffIso);
  // Питання тримаємо стільки ж, скільки звіти; відкриті НЕ чіпаємо.
  const rQuestions = db.prepare("DELETE FROM questions WHERE status <> 'pending' AND created_at < ?").run(cutoffIso);
  // Підказки живуть стільки ж, скільки прогони; сироти після видалення runs теж прибираються
  // (інакше таблиця steer росте нескінченно — порушення retention-інваріанта).
  const rSteer = db.prepare('DELETE FROM steer WHERE created_at < ? OR run_id NOT IN (SELECT id FROM runs)').run(cutoffIso);

  let files = 0;
  const root = path.join(config.dataDir, 'runs');
  if (fs.existsSync(root)) {
    for (const taskDir of fs.readdirSync(root)) {
      const td = path.join(root, taskDir);
      let st;
      try { st = fs.statSync(td); } catch { continue; }
      if (!st.isDirectory()) continue;
      let entries;
      try { entries = fs.readdirSync(td); } catch { continue; }
      for (const f of entries) {
        const fp = path.join(td, f);
        try {
          const fst = fs.statSync(fp);
          if (fst.mtimeMs < cutoffMs) {
            fs.unlinkSync(fp);
            files++;
          }
        } catch { /* файл зник — нічого */ }
      }
      // прибираємо порожні теки
      try {
        if (fs.readdirSync(td).length === 0) fs.rmdirSync(td);
      } catch { /* не порожня або зникла */ }
    }
  }

  const summary = {
    runs: Number(rRuns.changes),
    logs: Number(rLogs.changes),
    questions: Number(rQuestions.changes),
    steer: Number(rSteer.changes),
    files,
    days,
    cutoff: cutoffIso,
  };
  logger.info('prune', `Прибрано старіше ${days} днів: звіти=${summary.runs}, логи=${summary.logs}, питання=${summary.questions}, підказки=${summary.steer}, файли=${summary.files} (cutoff=${cutoffIso})`);
  return summary;
}
