#!/usr/bin/env node
// Питання агента до людини. Універсальний хелпер: працює з будь-яким агентом, який має
// шелл (pi, cursor, claude; для codex — якщо sandbox дозволяє мережу).
//
//   node "<автоматор>/scripts/ask.mjs" --question "Який варіант обрати?" --options "A|B" --wait 120
//
// Env (ставиться автоматором у кожному прогоні):
//   AUTOMATOR_URL        http://127.0.0.1:<порт>
//   AUTOMATOR_RUN_ID     id поточного прогону
//   AUTOMATOR_TASK_ID    id задачі
//
// stdout — ОДИН JSON:
//   {"status":"answered","answer":"…","questionId":7}
//   {"status":"no_answer","reason":"expired|dismissed|cancelled|timeout","questionId":7}
// Коди виходу: 0 = відповідь є, 3 = відповіді немає (агент має діяти за найбезпечнішою
// здогадкою), 2 = помилка транспорту/аргументів.
//
// Поки питання відкрите, автоматор тримає таймер прогону на паузі — час не згорає.
const TOTAL_BUDGET_DEFAULT = 1800;   // скільки максимум чекаємо відповіді
const WAIT_STEP_DEFAULT = 120;       // скільки сидимо в одному довгому запиті

function parseArgs(argv) {
  const out = { options: [], wait: WAIT_STEP_DEFAULT, timeout: TOTAL_BUDGET_DEFAULT, question: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--question' || a === '-q') out.question = String(argv[++i] ?? '');
    else if (a === '--options' || a === '-o') out.options = String(argv[++i] ?? '').split('|').map((s) => s.trim()).filter(Boolean);
    else if (a === '--wait' || a === '-w') out.wait = Number(argv[++i]) || WAIT_STEP_DEFAULT;
    else if (a === '--timeout' || a === '-t') out.timeout = Number(argv[++i]) || TOTAL_BUDGET_DEFAULT;
    else if (!a.startsWith('-') && !out.question) out.question = a;
  }
  return out;
}

function print(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exitCode = code;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = (process.env.AUTOMATOR_URL || 'http://127.0.0.1:8899').replace(/\/+$/, '');
  if (!args.question.trim()) {
    print({ status: 'error', error: 'Порожнє питання: --question "…"' }, 2);
    return;
  }
  const budgetMs = Math.max(30, Math.min(86400, Number(args.timeout) || TOTAL_BUDGET_DEFAULT)) * 1000;
  const stepMs = Math.max(5, Math.min(300, Number(args.wait) || WAIT_STEP_DEFAULT)) * 1000;

  let created;
  try {
    const r = await fetch(`${base}/api/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        question: args.question,
        options: args.options,
        timeout_sec: Math.round(budgetMs / 1000) + 60,
        run_id: process.env.AUTOMATOR_RUN_ID ? Number(process.env.AUTOMATOR_RUN_ID) : null,
        task_id: process.env.AUTOMATOR_TASK_ID ? Number(process.env.AUTOMATOR_TASK_ID) : null,
      }),
      signal: AbortSignal.timeout(15000),
    });
    created = await r.json();
    if (!r.ok) { print({ status: 'error', error: created?.error || `HTTP ${r.status}` }, 2); return; }
  } catch (e) {
    print({ status: 'error', error: `Не вдалося створити питання: ${e.message}` }, 2);
    return;
  }

  const q = created.question;
  const until = Date.now() + budgetMs;
  // Довге очікування на боці сервера; якщо з'єднання впало — просто повторюємо.
  while (Date.now() < until) {
    const slice = Math.min(stepMs, until - Date.now());
    let st = 'pending';
    try {
      const r = await fetch(`${base}/api/questions/${q.id}/wait?timeout=${Math.round(slice)}`, { signal: AbortSignal.timeout(slice + 15000) });
      const body = await r.json();
      st = body?.question?.status || 'pending';
      if (st === 'answered') { print({ status: 'answered', answer: body.question.answer, questionId: q.id }, 0); return; }
      if (st !== 'pending') { print({ status: 'no_answer', reason: st, questionId: q.id }, 3); return; }
    } catch {
      await new Promise((r2) => setTimeout(r2, 2000));
    }
  }
  try { await fetch(`${base}/api/questions/${q.id}/dismiss`, { method: 'POST', signal: AbortSignal.timeout(5000) }); } catch { /* уже не важливо */ }
  print({ status: 'no_answer', reason: 'timeout', questionId: q.id }, 3);
}

main().catch((e) => print({ status: 'error', error: e.message }, 2));
