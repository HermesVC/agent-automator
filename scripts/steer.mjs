#!/usr/bin/env node
// Steering: агент забирає підказки людини, які накопичилися під час його роботи.
// Працює з будь-яким агентом із шеллом (pi, cursor, claude; codex — якщо sandbox дає мережу).
//
//   node "<автоматор>/scripts/steer.mjs" --check           .one-shot перевірка черги
//   node "<автоматор>/scripts/steer.mjs" --wait 60          чекати до 60 с, поки хтось втрутиться
//
// Env (ставиться автоматором у кожному прогоні):
//   AUTOMATOR_URL        http://127.0.0.1:<порт>
//   AUTOMATOR_RUN_ID     id поточного прогону
//
// stdout — ОДИН JSON:
//   {"messages":[{"id":3,"text":"…","mode":"queue"}]}   — підказки є
//   {"messages":[]}                                     — ніхто не втрутився (це НЕ помилка)
// Коди виходу: 0 = запит пройшов (незалежно від того, чи є підказки), 2 = помилка транспорту.
//
// Підказки, які агент так і не забрав, автоматор позначає у звіті як missed — тому
// «порожня черга» повинна перевірятися реально, а не на око.
const WAIT_MAX = 600; // максимум секунд на одне очікування

function parseArgs(argv) {
  const out = { mode: 'check', wait: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' || a === '-c') out.mode = 'check';
    else if (a === '--wait' || a === '-w') { out.mode = 'wait'; out.wait = Number(argv[++i]) || 30; }
    else if (a === '--once') out.mode = 'check';
  }
  return out;
}

function print(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exitCode = code;
}

async function take(base, runId) {
  const r = await fetch(`${base}/api/runs/${runId}/steer/take`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(15000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
  return Array.isArray(body.messages) ? body.messages : [];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = (process.env.AUTOMATOR_URL || 'http://127.0.0.1:8899').replace(/\/+$/, '');
  const runId = process.env.AUTOMATOR_RUN_ID;
  if (!runId) {
    print({ status: 'error', error: 'Немає AUTOMATOR_RUN_ID — хелпер працює лише всередині прогону автоматора' }, 2);
    return;
  }

  const deadline = Date.now() + Math.max(0, Math.min(WAIT_MAX, Number(args.wait) || 0)) * 1000;
  for (;;) {
    let messages;
    try {
      messages = await take(base, Number(runId));
    } catch (e) {
      print({ status: 'error', error: `Не вдалося забрати підказки: ${e.message}` }, 2);
      return;
    }
    if (messages.length) { print({ status: 'ok', messages }, 0); return; }
    if (Date.now() >= deadline) { print({ status: 'ok', messages: [] }, 0); return; }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

main().catch((e) => print({ status: 'error', error: e.message }, 2));
