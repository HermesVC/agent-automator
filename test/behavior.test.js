// Поведінковий стек: розкладчик, runner, пам'ять, лог сесії, вивід моделі,
// store, API, провайдери (без живого pi). Очікувані значення — з доків
// (README/ARCHITECTURE v4), не з коду. Кожен тест має коментар «це піймає X».
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-behavior-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb, getDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createTask, getTask, listRuns, listTasks, updateTask, setTaskEnabled, touchTask, postponeTask, deleteTask, markStaleRuns, createRun, finalizeRun, getRun, setSetting, getSetting, queryLogs, lastLogId } = await import('../src/store.js');
const { runner } = await import('../src/runner.js');
const { tick } = await import('../src/scheduler.js');
const { providers } = await import('../src/providers/index.js');
const { resolvePiOutcome, PiAgentProvider } = await import('../src/providers/pi.js');
const { estimateTokens, sessionLogLimit, extractLogEntry, trimLogToTokens, appendSessionLog, closedIssueKeys } = await import('../src/session-log.js');
const { expandOutputBlock, orderOutputBlocks, selectOutputBlocks } = await import('../public/output-view.js');
const { readOutput, appendOutput, outputPath } = await import('../src/output-log.js');
const { prune, retentionDays } = await import('../src/prune.js');
const { spillPrompt, removePromptFile, PROMPT_ARG_BUDGET } = await import('../src/prompt-file.js');
const { trackChild } = await import('../src/proc.js');

const isWin = process.platform === 'win32';

// ---------- допоміжне ----------

function makeTask(over = {}) {
  return createTask({
    name: `t-${Math.random().toString(16).slice(2)}`,
    provider: 'no-such-provider',
    prompt: 'x',
    workdirs: [dataDir],
    interval_ms: 60000,
    timeout_sec: 10,
    enabled: false,
    ...over,
  });
}

function newTaskWithRun() {
  // run завершений давно → prune його не чіпає; свіжий → теж.
  const t = makeTask();
  const rid = createRun(t.id, 'manual');
  finalizeRun(rid, { status: 'success', finished_at: new Date().toISOString() });
  return { task: t, runId: rid };
}

async function settle(ms = 60) {
  await new Promise((r) => setTimeout(r, ms));
}

// Тестовий провайдер: детермінований результат, без LLM.
class FakeProvider {
  id = 'fake';
  name = 'Fake Agent';
  description = 'детермінований тестовий агент';
  result = { status: 'success', exitCode: 0, finalMessage: '', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  delayMs = 0;
  lastCtx = null;
  async run(ctx) {
    this.lastCtx = ctx;
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    return this.result;
  }
}
const fakeProvider = new FakeProvider();
providers.set('fake', fakeProvider);

// ---------- розкладчик ----------

test('розкладчик: прострочена без підтвердження → в чергу', () => {
  const t = makeTask({ enabled: true });
  touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
  tick();
  assert.equal(runner.isTaskActive(t.id), true, 'це піймає: due-запитування, яке не ставиться в чергу');
  runner.cancel(t.id);
});

test('розкладчик: майбутній строк — нічого не відбувається', () => {
  const t = makeTask({ enabled: true });
  touchTask(t.id, { next_run_at: new Date(Date.now() + 3600000).toISOString() });
  tick();
  assert.equal(runner.isTaskActive(t.id), false, 'це піймає: запуск раніше строку');
});

test('розкладчик: вимкнена задача не запускається, навіть якщо прострочена', () => {
  const t = makeTask({ enabled: false });
  touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
  tick();
  assert.equal(runner.isTaskActive(t.id), false, 'це піймає: вимкнена задача йде в чергу');
});

test('розкладчик: due + ask_before_run → пауза на підтвердження, не черга', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
  tick();
  const w = getTask(t.id);
  assert.equal(w.approval_pending, true, 'це піймає: ask-задача стартує без підтвердження');
  assert.equal(w.next_run_at, null, 'це піймає: таймер не стоїть на паузі (строк зникає)');
  assert.equal(runner.isTaskActive(t.id), false, 'це піймає: ask-задача одночасно в черзі');
  // наступний тік не повинен дублювати подію
  tick();
  assert.equal(getTask(t.id).approval_pending, true);
});

test('розкладчик: догін після рестарту (немає next, є last) — без питань в чергу', () => {
  const t = makeTask({ enabled: true });
  touchTask(t.id, { last_run_at: new Date(Date.now() - 7200000).toISOString(), next_run_at: null });
  tick();
  assert.equal(runner.isTaskActive(t.id), true, 'це піймає: після рестарту прогін не відновлюється');
  runner.cancel(t.id);
});

test('розкладчик: догін після рестарту для ask-запитування — на підтвердження, не в чергу', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { last_run_at: new Date(Date.now() - 7200000).toISOString(), next_run_at: null });
  tick();
  const w = getTask(t.id);
  assert.equal(runner.isTaskActive(t.id), false, 'це піймає (регресія): ask-запуск стартує сам після рестарту сервера');
  assert.equal(w.approval_pending, true, 'це піймає: після рестарту пауза на підтвердження втрачається');
});

test('розкладчик: нова задача без запусків — строк через інтервал', () => {
  const t = makeTask({ enabled: true });
  const before = Date.now();
  tick();
  const w = getTask(t.id);
  assert.equal(runner.isTaskActive(t.id), false);
  assert.ok(w.next_run_at, 'це піймає: у нової задачі немає строку взагалі');
  const next = new Date(w.next_run_at).getTime();
  assert.ok(next >= before + 60000 - 5000 && next <= Date.now() + 60000 + 5000, 'це піймає: перший запуск не через повний інтервал');
});

test('розкладчик: задачу, що чекає підтвердження, тік не чіпає', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { approval_pending: 1, next_run_at: null, last_run_at: new Date().toISOString() });
  tick();
  tick();
  assert.equal(getTask(t.id).approval_pending, true, 'це піймає: пауза зникає сама собою');
});

// ---------- підтвердження / відкладення ----------

test('approve: підтвердження стартує прогін із trigger=approved', async () => {
  const { createApi } = await import('../src/api.js');
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Повільний fake-провайдер: на першій перевірці прогон ще ЖИВИЙ — так детерміновано
    // ловиться v3-баг «стрічка поставлена в момент approve, а не від кінця прогону».
    // (Стара редакція тесту стверджувала одночасно isTaskActive===false і next_run_at===null —
    // це взаємовиключно для синхронного scheduleFromFinish; незалежне ревʼю це підтвердило.)
    fakeProvider.delayMs = 200;
    fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'ок', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
    const t = makeTask({ enabled: true, ask_before_run: true, provider: 'fake' });
    touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString(), last_run_at: new Date().toISOString() });
    tick();
    assert.equal(getTask(t.id).approval_pending, true);
    const res = await fetch(`${base}/api/tasks/${t.id}/approve`, { method: 'POST' });
    assert.equal(res.status, 200, 'це піймає: approve не бере чекану задачу');
    await settle(60);
    assert.equal(runner.isTaskActive(t.id), true, 'прогон ще виконується (повільний fake-провайдер)');
    assert.equal(getTask(t.id).next_run_at, null, 'це піймає: строк поставлено в момент approve, а не від кінця прогону');
    await settle(400);
    assert.equal(runner.isTaskActive(t.id), false, 'прогон завершився');
    const runs = listRuns(t.id);
    assert.equal(runs[0].triggered_by, 'approved', 'це піймає: прогін без позначки approved');
    assert.equal(getTask(t.id).approval_pending, false, 'це піймає: прапорець очікування лишається після approve');
    const next = new Date(getTask(t.id).next_run_at).getTime();
    assert.ok(getTask(t.id).next_run_at, 'це піймає: після прогону інтервал не відраховано');
    assert.ok(next >= Date.now() + 55000, 'це піймає: інтервал не рахується від кінця прогону');
  } finally {
    fakeProvider.delayMs = 0;
    await new Promise((r) => server.close(r));
  }
});

test('approve/postpone: 409, коли нічого не чекає; postpone рахує інтервал від себе', async () => {
  const { createApi } = await import('../src/api.js');
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = makeTask({ enabled: true, ask_before_run: true });
    const a = await fetch(`${base}/api/tasks/${t.id}/approve`, { method: 'POST' });
    assert.equal(a.status, 409, 'це піймає: approve без очікування не дає 409');
    const p = await fetch(`${base}/api/tasks/${t.id}/postpone`, { method: 'POST' });
    assert.equal(p.status, 409, 'це піймає: postpone без очікування не дає 409');

    touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
    tick();
    const at = Date.now();
    const p2 = await fetch(`${base}/api/tasks/${t.id}/postpone`, { method: 'POST' });
    assert.equal(p2.status, 200);
    const body = await p2.json();
    assert.equal(body.postponed, true);
    assert.equal(body.task.approval_pending, false, 'це піймає: postpone не знімає паузу');
    const next = new Date(body.task.next_run_at).getTime();
    assert.ok(next >= at + 60000 - 5000 && next <= Date.now() + 60000 + 5000,
      'це піймає (вимога): інтервал після postpone рахується з моменту відповіді, а не з дати due');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('ручний запуск обходить паузу підтвердження', async () => {
  const { createApi } = await import('../src/api.js');
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = makeTask({ enabled: true, ask_before_run: true });
    touchTask(t.id, { approval_pending: 1, next_run_at: null });
    const res = await fetch(`${base}/api/tasks/${t.id}/run`, { method: 'POST' });
    assert.equal(res.status, 200, 'це піймає: ручний запуск чеканої задачі відхиляється');
    await settle(100);
    assert.equal(getTask(t.id).approval_pending, false, 'це піймає: після ручного запуску пауза лишається');
    assert.equal(listRuns(t.id).length, 1, 'це піймає: ручний запуск не створив run');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---------- runner: інтеграційно через fake-провайдера ----------

test('runner: успішний прогон — звіт, пам\'ять, лог сесії, строк від кінця', async () => {
  fakeProvider.result = {
    status: 'success', exitCode: 0,
    finalMessage: 'звіт\n<<<MEMORY>>>state=77<<<END_MEMORY>>>',
    stopReason: 'stop', usage: { totalTokens: 10 }, eventsCount: 5, errorMessage: null,
  };
  const t = makeTask({ enabled: true, provider: 'fake', session_log_enabled: true, memory: 'old' });
  const started = Date.now();
  await runner.execute(getTask(t.id), 'manual');
  const run = listRuns(t.id)[0];
  assert.equal(run.status, 'success', 'це піймає: успішний результат не записується');
  assert.equal(run.triggered_by, 'manual');
  const w = getTask(t.id);
  assert.equal(w.last_status, 'success', 'це піймає: last_status не оновлюється');
  assert.equal(w.memory, 'state=77', 'це піймає (вимога): пам\'ять не оновлюється блоком <<<MEMORY>>>');
  assert.match(w.session_log, /state=77/, 'це піймає: лог сесії не дописується після запуску');
  assert.ok(w.next_run_at && new Date(w.next_run_at).getTime() >= started + 60000 - 5000,
    'це піймає (v4): інтервал не йде від завершення прогону');
  const report = getRun(run.id).report;
  assert.equal(report.schema, 'agent-automator-report/v1');
  assert.equal(report.memoryBefore, 'old');
  assert.equal(report.memoryAfter, 'state=77');
  assert.equal(report.status, 'success');
});

test('runner: останній блок пам\'яті переможує; порожній блок і відсутній — пам\'ять не чіпається', async () => {
  fakeProvider.result = {
    status: 'success', exitCode: 0,
    finalMessage: 'A <<<MEMORY>>>перший<<<END_MEMORY>>> B <<<MEMORY>>>другий<<<END_MEMORY>>>',
    stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null,
  };
  const t1 = makeTask({ provider: 'fake', memory: 'keep' });
  await runner.execute(getTask(t1.id), 'manual');
  assert.equal(getTask(t1.id).memory, 'другий', 'це піймає (вимога): береться перший/неостанній блок пам\'яті');

  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'без блоку', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t2 = makeTask({ provider: 'fake', memory: 'keep2' });
  await runner.execute(getTask(t2.id), 'manual');
  assert.equal(getTask(t2.id).memory, 'keep2', 'це піймає: відсутній блок стирає пам\'ять');

  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: '<<<MEMORY>>>\n   \n<<<END_MEMORY>>>', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t3 = makeTask({ provider: 'fake', memory: 'keep3' });
  await runner.execute(getTask(t3.id), 'manual');
  assert.equal(getTask(t3.id).memory, 'keep3', 'це піймає: порожній блок пам\'яті перезаписує стан');
});

test('runner: невідомий провайдер — звіт про помилку, але інтервал все одно ставиться', async () => {
  const t = makeTask({ enabled: true, provider: 'no-such-provider' });
  const started = Date.now();
  await runner.execute(getTask(t.id), 'manual');
  const run = listRuns(t.id)[0];
  assert.equal(run.status, 'error', 'це піймає: зламаний провайдер дає success');
  assert.match(run.error_message || getRun(run.id).report?.errorMessage || '', /провайд/i, 'це піймає: в звіті немає причини помилки');
  const w = getTask(t.id);
  assert.equal(w.last_status, 'error');
  assert.ok(w.next_run_at && new Date(w.next_run_at).getTime() >= started + 60000 - 5000,
    'це піймає (v4): після помилки інтервал не відраховано від кінця');
});

test('runner: вимкнена задача після прогону строку не отримує', async () => {
  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'ok', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t = makeTask({ enabled: false, provider: 'fake' });
  await runner.execute(getTask(t.id), 'manual');
  assert.equal(getTask(t.id).next_run_at, null, 'це піймає: вимкнена задача отримує next_run_at');
});

test('runner: скасований прогон — cancelled без report_json, лог сесії не чіпається', async () => {
  fakeProvider.delayMs = 250;
  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'ніколи', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t = makeTask({ enabled: true, provider: 'fake', session_log_enabled: true, session_log: 'старий запис' });
  const p = runner.execute(getTask(t.id), 'manual');
  await settle(60);
  runner.cancel(t.id);
  await p;
  const run = listRuns(t.id)[0];
  assert.equal(run.status, 'cancelled', 'це піймає: зупинка не позначає run як cancelled');
  assert.equal(run.report_json, null, 'це піймає (v4): скасований run пише report_json');
  assert.equal(getTask(t.id).last_status, 'cancelled');
  assert.equal(getTask(t.id).session_log, 'старий запис', 'це піймає (v4): зупинка дописує лог сесії');
  assert.ok(getTask(t.id).next_run_at, 'це піймає (v4): після зупинки інтервал не відраховано');
  fakeProvider.delayMs = 0;
});

test('runner: скасування в черзі — run взагалі не створюється', async () => {
  // maxConcurrent=1: перша задача займає слот, друга чекає.
  fakeProvider.delayMs = 200;
  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'a', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t1 = makeTask({ enabled: true, provider: 'fake' });
  const t2 = makeTask({ enabled: true, provider: 'fake' });
  const p1 = runner.execute(getTask(t1.id), 'manual');
  const enq = runner.enqueue(getTask(t2.id), 'manual');
  assert.equal(enq.queued, true);
  assert.equal(runner.isTaskActive(t2.id), true, 'це піймає: черга не тримає задачу як зайняту');
  runner.cancel(t2.id);
  assert.equal(runner.isTaskActive(t2.id), false);
  await settle(300);
  await p1;
  assert.equal(listRuns(t2.id).length, 0, 'це піймає: скасування в черзі лишає порожній run');
  assert.equal(listRuns(t1.id).length, 1);
  fakeProvider.delayMs = 0;
});

test('runner: повторний enqueue активної задачі відхиляється', () => {
  const t = makeTask({ provider: 'fake' });
  runner.queued.add(t.id);
  try {
    assert.deepEqual(runner.enqueue(getTask(t.id), 'manual'), { rejected: 'already_running' },
      'це піймає (вимога): одна задача стартує двічі');
  } finally {
    runner.queued.delete(t.id);
  }
});

// ---------- збірка промпту ----------

test('промпт: контекст, пам\'ять, правила, closed keys і лог сесії', async () => {
  const { Runner } = await import('../src/runner.js');
  const r = new Runner();
  const base = {
    name: 'n', prompt: 'роботу', memory: 'mem-state',
    session_log_enabled: true, session_log_max_tokens: null,
    session_log: '---\n[2026-10-01T00:00:00Z] run #1 success\nPROJ-10 | done | fixed\n',
  };
  const off = r.buildPrompt({ ...base, session_log_enabled: false }, { cwd: 'C:\\cwd', extraDirs: ['D:\\x'], trigger: 'manual' });
  assert.ok(!off.includes('Лог сесії'), 'це піймає: вимкнений лог сесії у промпті');
  assert.ok(!off.includes('Closed issue keys'));

  const on = r.buildPrompt(base, { cwd: 'C:\\cwd', extraDirs: ['D:\\x'], trigger: 'schedule' });
  assert.ok(on.includes('роботу') && on.includes('mem-state'), 'це піймає: промпт/пам\'ять відсутні');
  assert.ok(on.includes('C:\\cwd') && on.includes('D:\\x'), 'це піймає: робочі каталоги не в контексті');
  assert.ok(on.includes('плановий'), 'це піймає: тип запуску не показаний');
  assert.ok(on.includes('<<<MEMORY>>>'), 'це піймає: правила завершення без блоку пам\'яті');
  assert.ok(on.includes('Closed issue keys') && on.includes('PROJ-10'), 'це піймає (v4): закриті ключі не додаються');
  assert.ok(on.includes('## Лог сесії') && /приблизно \d+ токенів/.test(on), 'це піймає (v3): лог сесії без оцінки токенів');
});

// ---------- лог сесії ----------

test('estimateTokens: латиниця ~4 симв/токен, кирилиця ~2, порожньо → 0', () => {
  assert.equal(estimateTokens(''), 0, 'це піймає: порожній текст дає >0 токенів');
  assert.equal(estimateTokens('abcd'), 1, 'це піймає (spec): 4 латинські символи ≠ 1 токен');
  assert.equal(estimateTokens('a'), 1, 'це піймає: менше 4 латинських символів округлюється вниз');
  assert.equal(estimateTokens('аб'), 1, 'це піймає (spec): 2 кириличні символи ≠ 1 токен');
  assert.equal(estimateTokens('абвг'), 2);
  assert.equal(estimateTokens('abаб'), 2, 'це піймає: змішаний текст рахується як одне ціле');
});

test('sessionLogLimit: своє > глобальне > дефолт 15000', () => {
  assert.equal(sessionLogLimit({ session_log_max_tokens: 5000 }, '15000'), 5000, 'це піймає: своє значення ігнорується');
  assert.equal(sessionLogLimit({ session_log_max_tokens: null }, '12000'), 12000, 'це піймає: порожнє своє не бере глобальне');
  assert.equal(sessionLogLimit({ session_log_max_tokens: 0 }, '9000'), 9000, 'це піймає: нульове своє трактується як вказане');
  assert.equal(sessionLogLimit({ session_log_max_tokens: null }, 'абц'), 15000, 'це піймає: зламаний глобальний дефолт не дає 15000');
});

test('extractLogEntry: блок <<<LOG>>> (останній), інакше весь текст', () => {
  assert.equal(extractLogEntry('звіт\n<<<LOG>>>\nзапис-1\n<<<END_LOG>>>\nхвіст'), 'запис-1', 'це піймає: без блоку <<<LOG>>> в лог іде весь звіт');
  assert.equal(extractLogEntry('<<<LOG>>>\nперший\n<<<END_LOG>>>\n<<<LOG>>>\nдругий\n<<<END_LOG>>>'), 'другий', 'це піймає: береться перший блок замість останнього');
  assert.equal(extractLogEntry('  звіт  '), 'звіт', 'це піймає: текст не обрізаний');
});

test('trimLogToTokens: перевищення ріже початок, кінець лишається; одне велике — по рядку', () => {
  assert.equal(trimLogToTokens('короткий лог', 100), 'короткий лог', 'це піймає: лог, що вміщується, міняється');
  const log = '---\nзапис-0\n---\nзапис-1\n---\nзапис-2';
  const cut = trimLogToTokens(log, 10);
  assert.match(cut, /запис-2/, 'це піймає (вимога): при переповненні скинуто КІНЕЦь логу');
  assert.doesNotMatch(cut, /запис-0/, 'це піймає (вимога): при переповненні початок не зрізається');
  const big = 'x'.repeat(2000) + '\nкінець';
  const cut2 = trimLogToTokens(big, 50);
  assert.ok(estimateTokens(cut2) <= 50, 'це піймає: жорсткий ліміт токенів перевищений');
  assert.ok(cut2.length > 0, 'це піймає: зрізання лишає порожній лог');
});

test('appendSessionLog: новий запис у кінець через ---; порожній запис ігнорується', () => {
  assert.equal(appendSessionLog('', 'перший', 1000), '---\nперший', 'це піймає: перший запис без маркера ---');
  assert.equal(appendSessionLog('---\nперший', 'другий', 1000), '---\nперший\n---\nдругий', 'це піймає: запис не додається в кінець');
  assert.equal(appendSessionLog('  старий  ', '   ', 1000), 'старий', 'це піймає: порожній запис міняє лог');
  const overflow = appendSessionLog('a'.repeat(3000), 'новий', 50);
  assert.match(overflow, /новий/, 'це піймає (вимога): новий запис губиться при переповненні');
  assert.ok(estimateTokens(overflow) <= 50);
});

test('closedIssueKeys: рішення з успішних прогонів; збій не закриває; тільки заданий префікс у початку рядка', () => {
  const log = [
    '---',
    '[t] run #1 success',
    'PROJ-1 | done | fixed',
    'PROJ-2 | ignored | dup',
    'PROJ-3 | blocked | wait input',
    'PROJ-4 | MERGE-CONFLICT | resolved',
    'PROJ-5 | started | not a decision',
    'XP-9 | done | wrong prefix',
    '  PROJ-6 | done | indented',
    '---',
    '[t] run #2 error',
    'PROJ-7 | done | inside failed run',
    '---',
    '[t] run #3 timeout',
    'PROJ-8 | done | inside timed out run',
  ].join('\n');
  assert.deepEqual(closedIssueKeys(log, 'PROJ'), ['PROJ-1', 'PROJ-2', 'PROJ-3', 'PROJ-4'],
    'це піймає (v4): ключі з помилкових/тайм-аутних прогонів або чужих префіксів вважаються закритими');
  assert.deepEqual(closedIssueKeys(''), [], 'це піймає: порожній лог дає ключі');
});

// ---------- вивід моделі ----------

test('expandOutputBlock: фенс-код → окремий блок kind=code, проза лишається', () => {
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: 'до\n```python\nprint(1)\n```\nпісля' }),
    [
      { kind: 'text', text: 'до' },
      { kind: 'code', name: 'python', text: 'print(1)' },
      { kind: 'text', text: 'після' },
    ], 'це піймає: код у відповіді не виділяється в окремий блок');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: 'без фенсу' }).map((b) => b.kind), ['text'],
    'це піймає: текст без фенсу розпадається');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: '```python\n\n```' }).map((b) => b.kind), ['text'],
    'це піймає: порожній фенс дає порожній code-блок');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: '```незавершений фенс' }).map((b) => b.kind), ['text'],
    'це піймає: незавершений фенс розрізає блок');
  assert.deepEqual(expandOutputBlock({ kind: 'tool', name: 'x', text: '```json\n{}\n```' }).map((b) => b.kind), ['tool'],
    'це піймає: фенсинг застосовується не до text-блоків');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: 'a\n```a\n1\n```\nb\n```c\n2\n```\nd' })
    .map((b) => [b.kind, b.text].join('|')), ['text|a', 'code|1', 'text|b', 'code|2', 'text|d'],
    'це піймає: кілька фенсів в одному блоці');
});

test('orderOutputBlocks: за часом, стабільно при рівності; desc — навпаки', () => {
  const blocks = [
    { at: '2026-10-02T08:00:00.000Z', kind: 'a' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'b' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'c' },
    { at: 'не дата', kind: 'd' },
  ];
  assert.deepEqual(orderOutputBlocks(blocks, 'asc').map((b) => b.kind), ['a', 'b', 'c', 'd'],
    'це піймає: сортування asc не зберігає порядок за часом');
  assert.deepEqual(orderOutputBlocks(blocks, 'desc').map((b) => b.kind), ['d', 'c', 'b', 'a'],
    'це піймає: desc не стабільний при рівних часах');
});

test('selectOutputBlocks: фільтр за kinds і розгортання', () => {
  const blocks = [
    { at: '2026-10-02T08:00:00.000Z', kind: 'thinking', text: 'мислю' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'text', text: 'текст з ```js\ncode()\n``` кінем' },
  ];
  const onlyCode = selectOutputBlocks(blocks, { thinking: false, text: false, code: true, tool: false, tool_result: false }, 'asc');
  assert.deepEqual(onlyCode.map((b) => b.kind), ['code'], 'це піймає: вимкнені kinds проходять фільтр');
  const none = selectOutputBlocks(blocks, { thinking: false, text: false, code: false, tool: false, tool_result: false }, 'asc');
  assert.deepEqual(none, [], 'це піймає: все вимкнено → порожньо');
});

test('readOutput: цілі рядки, байтові зсуви, пейджинг без дублів', () => {
  const file = path.join(dataDir, 'out-test.jsonl');
  try {
    for (let i = 0; i < 20; i++) appendOutput(file, { kind: 'text', text: `рядок-${'x'.repeat(40)}-${i}` });
    const size = fs.statSync(file).size;

    const p1 = readOutput(file, 0, 100);
    assert.ok(p1.blocks.length > 0 && p1.blocks.length < 20, 'це піймає: сторінка не обмежена maxBytes');
    assert.equal(p1.more, true, 'це піймає: partial-зсув не позначає more');
    assert.ok(p1.next > 0 && p1.next < size, 'це піймає: next не зсувається вперед');

    const seen = p1.blocks.map((b) => b.text);
    let off = p1.next;
    let guard = 0;
    while (off < size && guard++ < 50) {
      const pg = readOutput(file, off);
      for (const b of pg.blocks) assert.ok(!seen.includes(b.text), 'це піймає: пейджинг дублює блоки');
      seen.push(...pg.blocks.map((b) => b.text));
      off = pg.next;
    }
    assert.equal(seen.length, 20, 'це піймає: пейджинг губить блоки');
    assert.equal(off, size, 'це піймає: кінець файлу не досягається рівним зсувом');

    const tail = readOutput(file, size);
    assert.deepEqual(tail.blocks, []);
    assert.equal(tail.more, false, 'це піймає: на кінці more=true');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('readOutput: битий рядок пропускається; відсутнього файлу — порожньо', () => {
  const file = path.join(dataDir, 'out-bad.jsonl');
  try {
    appendOutput(file, { kind: 'text', text: 'ок' });
    fs.appendFileSync(file, 'не json взагалі\n');
    appendOutput(file, { kind: 'text', text: 'ок2' });
    const all = readOutput(file, 0);
    assert.deepEqual(all.blocks.map((b) => b.text), ['ок', 'ок2'], 'це піймає: битий рядок ламає стрічку');
    const missing = readOutput(path.join(dataDir, 'ні-так-не-має.jsonl'), 0);
    assert.deepEqual(missing, { blocks: [], next: 0, more: false }, 'це піймає: відсутнього файлу не дає порожнього');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// ---------- prune / retention ----------

test('prune: старі runs/logs/файли — видалені; свіжі — лишаються', () => {
  const db = getDb();
  const t = makeTask({ enabled: true });
  const oldRun = createRun(t.id, 'schedule');
  finalizeRun(oldRun, { status: 'success', started_at: new Date(Date.now() - 100 * 86400000).toISOString(), finished_at: new Date(Date.now() - 100 * 86400000).toISOString() });
  const freshRun = createRun(t.id, 'schedule');
  finalizeRun(freshRun, { status: 'success', finished_at: new Date().toISOString() });
  db.prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(new Date(Date.now() - 100 * 86400000).toISOString(), t.id, null, 'info', 't', 'старий лог');
  db.prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), t.id, null, 'info', 't', 'свіжий лог');

  const runDir = path.join(dataDir, 'runs', String(t.id));
  fs.mkdirSync(runDir, { recursive: true });
  const oldFile = path.join(runDir, `${oldRun}.jsonl`);
  fs.writeFileSync(oldFile, 'raw');
  const oldCut = new Date(Date.now() - 100 * 86400000);
  fs.utimesSync(oldFile, oldCut, oldCut);

  const s = prune({ days: 90 });
  assert.ok(s.runs >= 1, 'це піймає (вимога): старий run не видалено');
  assert.ok(s.logs >= 1, 'це піймає: старі логи не видалені');
  assert.ok(s.files >= 1, 'це піймає: старі raw-файли не видалені');
  assert.equal(fs.existsSync(oldFile), false, 'це піймає: файл raw лишається після prune');
  assert.ok(getRun(freshRun), 'це піймає: свіжий run видалено');
  assert.equal(queryLogs({ taskId: t.id, level: null }).filter((l) => l.message === 'старий лог').length, 0);
  assert.ok(queryLogs({ taskId: t.id }).some((l) => l.message === 'свіжий лог'), 'це піймає: свіжий лог видалено');
  deleteTask(t.id);
});

test('retentionDays: зламаним налаштуванням → 90', () => {
  setSetting('retention_days', 'abc');
  try {
    assert.equal(retentionDays(), 90, 'це піймає (spec): нечисловой retention не дає 90');
  } finally {
    setSetting('retention_days', '90');
  }
});

test('prune: старі підказки прибираються, свіжі лишаються', () => {
  // це піймає регресію F3: таблиця steer без prune — сироти і нескінченне зростання
  const t = makeTask({ enabled: true });
  const oldRun = createRun(t.id, 'schedule');
  finalizeRun(oldRun, { status: 'success', started_at: new Date(Date.now() - 100 * 86400000).toISOString(), finished_at: new Date(Date.now() - 100 * 86400000).toISOString() });
  const freshRun = createRun(t.id, 'schedule');
  finalizeRun(freshRun, { status: 'success', finished_at: new Date().toISOString() });
  const ins = getDb().prepare('INSERT INTO steer (run_id, task_id, text, status, mode, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run(oldRun, t.id, 'стара', 'pending', 'queue', new Date(Date.now() - 100 * 86400000).toISOString());
  ins.run(freshRun, t.id, 'свіжа', 'pending', 'queue', new Date().toISOString());
  try {
    const s = prune({ days: 90 });
    assert.ok(s.steer >= 1, 'це піймає: старі підказки не прибираються (retention-порушення)');
    const left = getDb().prepare('SELECT text FROM steer WHERE task_id = ? ORDER BY id').all(t.id).map((r) => r.text);
    assert.deepEqual(left, ['свіжа'], 'це піймає: prune з’їв свіжу підказку');
  } finally {
    deleteTask(t.id);
  }
});

// ---------- store ----------

test('createTask: enabled → next=now+interval; disabled → null; прапорці зберігаються', () => {
  const on = makeTask({ enabled: true, ask_before_run: true, session_log_enabled: true, session_log_max_tokens: 4000 });
  assert.ok(on.next_run_at && Math.abs(new Date(on.next_run_at).getTime() - (Date.now() + 60000)) < 5000,
    'це піймає: enabled-задача без next_run_at');
  assert.equal(on.ask_before_run, true, 'це піймає: ask_before_run не зберігається');
  assert.equal(on.session_log_max_tokens, 4000);
  const off = makeTask({ enabled: false });
  assert.equal(off.next_run_at, null, 'це піймає: disabled-задача отримує next_run_at');
  deleteTask(on.id);
  deleteTask(off.id);
});

test('updateTask: зміна інтервалу скидає next і очікування підтвердження', () => {
  const t = makeTask({ enabled: true, interval_ms: 60000 });
  touchTask(t.id, { approval_pending: 1, next_run_at: null, last_run_at: new Date().toISOString() });
  const before = Date.now();
  const u = updateTask(t.id, { interval_ms: 120000 });
  assert.equal(u.approval_pending, false, 'це піймає: зміна інтервалу не знімає паузу підтвердження');
  const next = new Date(u.next_run_at).getTime();
  assert.ok(next >= before + 120000 - 5000 && next <= Date.now() + 120000 + 5000,
    'це піймає: новий інтервал не ставиться в next_run_at');
  deleteTask(t.id);
});

test('updateTask: вимкнули ask, поки прогін чекав → строк уже настав', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { approval_pending: 1, next_run_at: null, last_run_at: new Date().toISOString() });
  const u = updateTask(t.id, { ask_before_run: false });
  assert.equal(u.approval_pending, false);
  assert.ok(u.next_run_at, 'це піймає: після вимкнення питання строк не поставлений');
  const due = new Date(u.next_run_at).getTime();
  assert.ok(due <= Date.now() + 1000, 'це піймає: строк ставиться в майбутнє замість «зараз»');
  deleteTask(t.id);
});

test('setTaskEnabled: увімкнути без строку → now+interval; вимкнути — next лишається', () => {
  const t = makeTask({ enabled: false });
  assert.equal(t.next_run_at, null);
  const before = Date.now();
  const e = setTaskEnabled(t.id, true);
  const next = new Date(e.next_run_at).getTime();
  assert.ok(next >= before + 60000 - 5000 && next <= Date.now() + 60000 + 5000,
    'це піймає: після ввімкнення інтервал не від «зараз»');
  const d = setTaskEnabled(t.id, false);
  assert.equal(d.enabled, false);
  assert.equal(d.next_run_at, e.next_run_at, 'це піймає: вимкнення скидає next_run_at');
  deleteTask(t.id);
});

test('postponeTask: без очікування — postponed=false, рядок не чіпається', () => {
  const t = makeTask({ enabled: true });
  const before = getTask(t.id);
  const r = postponeTask(t.id);
  assert.equal(r.postponed, false, 'це піймає: postpone без очікування повертає postponed=true');
  assert.equal(getTask(t.id).next_run_at, before.next_run_at);
  deleteTask(t.id);
});

test('touchTask: undefined не пишеться, 0 і порожній рядок — так', () => {
  const t = makeTask({});
  touchTask(t.id, { memory: undefined, last_status: 'ok', approval_pending: 0, next_run_at: null });
  const w = getTask(t.id);
  assert.equal(w.memory, '', 'це піймає: undefined перезаписує memory');
  assert.equal(w.last_status, 'ok');
  assert.equal(w.approval_pending, false, 'це піймає: 0 не записується (false)');
  assert.equal(w.next_run_at, null);
  deleteTask(t.id);
});

test('deleteTask: каскадно runs+logs і каталог raw', () => {
  const t = makeTask({});
  const rid = createRun(t.id, 'manual');
  finalizeRun(rid, { status: 'success', finished_at: new Date().toISOString() });
  getDb().prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), t.id, rid, 'info', 't', 'x');
  getDb().prepare('INSERT INTO steer (run_id, task_id, text, status, mode, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(rid, t.id, 'підказка', 'delivered', 'queue', new Date().toISOString());
  const dir = path.join(dataDir, 'runs', String(t.id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${rid}.jsonl`), '{}');
  deleteTask(t.id);
  assert.equal(getTask(t.id), null);
  assert.equal(listRuns(t.id).length, 0, 'це піймає: runs лишаються після видалення задачі');
  assert.equal(queryLogs({ taskId: t.id }).length, 0, 'це піймає: логи лишаються після видалення задачі');
  assert.equal(getDb().prepare('SELECT COUNT(*) AS c FROM steer WHERE task_id = ?').get(t.id).c, 0,
    'це піймає регресію F3: deleteTask лишає steer-сиріт');
  assert.equal(fs.existsSync(dir), false, 'це піймає: каталог raw лишається');
});

test('markStaleRuns: running → error, інші статуси не чіпаються', () => {
  const t = makeTask({});
  const r1 = createRun(t.id, 'manual'); // running
  const r2 = createRun(t.id, 'manual');
  finalizeRun(r2, { status: 'success', finished_at: new Date().toISOString() });
  markStaleRuns();
  assert.equal(getRun(r1).status, 'error', 'це піймає: після рестарту running не стає error');
  assert.match(getRun(r1).error_message, /перезапущено|перервано/i);
  assert.equal(getRun(r2).status, 'success');
});
