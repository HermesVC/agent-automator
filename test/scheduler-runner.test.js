// Розкладчик, підтвердження запуску, runner (через fake-провайдера),
// збірка промпту, лог сесії. Очікування — з доків (README/ARCHITECTURE v3/v4),
// не з коду. Кожен тест має коментар «це піймає X».
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-a-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const store = await import('../src/store.js');
const { createTask, getTask, listRuns, updateTask, setTaskEnabled, touchTask, postponeTask, deleteTask, createRun, finalizeRun, getRun, setSetting } = store;
const { runner, Runner } = await import('../src/runner.js');
const { tick } = await import('../src/scheduler.js');
const { providers } = await import('../src/providers/index.js');
const { estimateTokens, sessionLogLimit, extractLogEntry, trimLogToTokens, appendSessionLog, closedIssueKeys } = await import('../src/session-log.js');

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

test('розкладчик: прострочена без підтвердження → в чергу', async () => {
  const t = makeTask({ enabled: true });
  touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString() });
  tick();
  assert.equal(runner.isTaskActive(t.id), true, 'це піймає: due-задача не ставиться в чергу');
  runner.cancel(t.id);
  await settle(80);
  assert.equal(runner.isTaskActive(t.id), false);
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
  assert.equal(w.next_run_at, null, 'це піймає: таймер не стає на паузу');
  assert.equal(runner.isTaskActive(t.id), false, 'це піймає: ask-задача одночасно йде в чергу');
  tick();
  assert.equal(getTask(t.id).approval_pending, true, 'це піймає: повторний тік дублює подію');
});

test('розкладчик: догін після рестарту (немає next, є last) — в чергу', async () => {
  const t = makeTask({ enabled: true });
  touchTask(t.id, { last_run_at: new Date(Date.now() - 7200000).toISOString(), next_run_at: null });
  tick();
  assert.equal(runner.isTaskActive(t.id), true, 'це піймає: після рестарту прогін не відновлюється');
  runner.cancel(t.id);
  await settle(80);
});

test('розкладчик: догін після рестарту для ask-запитування — на підтвердження, не в чергу', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { last_run_at: new Date(Date.now() - 7200000).toISOString(), next_run_at: null });
  tick();
  const w = getTask(t.id);
  assert.equal(runner.isTaskActive(t.id), false, 'це піймає (регресія): ask-запуск стартує сам після рестарту сервера');
  assert.equal(w.approval_pending, true, 'це піймає: після рестарту пауза на підтвердження втрачається');
});

test('розкладчик: нова задача без запусків — перший строк через інтервал', () => {
  const t = makeTask({ enabled: true });
  touchTask(t.id, { next_run_at: null }); // імітуємо стан «ще не запускалась»
  const before = Date.now();
  tick();
  const w = getTask(t.id);
  assert.equal(runner.isTaskActive(t.id), false);
  assert.ok(w.next_run_at, 'це піймає: у нової задачі немає першого строку');
  const next = new Date(w.next_run_at).getTime();
  assert.ok(next >= before + 60000 - 5000 && next <= Date.now() + 60000 + 5000,
    'це піймає: перший запуск не через повний інтервал');
});

test('розкладчик: задачу, що чекає підтвердження, тіки не чіпають', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { approval_pending: 1, next_run_at: null, last_run_at: new Date().toISOString() });
  tick();
  tick();
  assert.equal(getTask(t.id).approval_pending, true, 'це піймає: пауза зникає сама собою');
});

// ---------- approve / postpone ----------

test('approve: підтвердження стартує прогін із trigger=approved', async () => {
  const { createApi } = await import('../src/api.js');
  const { default: express } = await import('express');
  const app = express();
  app.use(express.json());
  app.use('/api', createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = makeTask({ enabled: true, ask_before_run: true, provider: 'no-such-provider' });
    touchTask(t.id, { next_run_at: new Date(Date.now() - 1000).toISOString(), last_run_at: new Date().toISOString() });
    tick();
    assert.equal(getTask(t.id).approval_pending, true);
    const res = await fetch(`${base}/api/tasks/${t.id}/approve`, { method: 'POST' });
    assert.equal(res.status, 200, 'це піймає: approve не бере чекану задачу');
    await settle(120);
    assert.equal(runner.isTaskActive(t.id), false, 'швидкий зламаний прогон вже завершився');
    const runs = listRuns(t.id);
    assert.equal(runs.length, 1, 'це піймає: approve не створив run');
    assert.equal(runs[0].triggered_by, 'approved', 'це піймає: прогін без позначки approved');
    assert.equal(getTask(t.id).approval_pending, false, 'це піймає: прапорець очікування лишається після approve');
    await settle(80);
    assert.ok(getTask(t.id).next_run_at, 'це піймає (v4): після прогону інтервал не відраховано');
    deleteTask(t.id);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('approve/postpone без очікування → 409; postpone рахує інтервал від себе', async () => {
  const { createApi } = await import('../src/api.js');
  const { default: express } = await import('express');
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
    assert.equal(p2.status, 200, 'це піймає: postpone чеканої задачі відхиляється');
    const body = await p2.json();
    assert.ok(body.task, 'це піймає: postpone не повертає оновлену задачу');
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
  const { default: express } = await import('express');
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
    await settle(120);
    assert.equal(getTask(t.id).approval_pending, false, 'це піймає: після ручного запуску пауза лишається');
    assert.equal(listRuns(t.id).length, 1, 'це піймає: ручний запуск не створив run');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---------- runner: інтеграційно ----------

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
  assert.match(w.session_log, /state=77/, 'це піймає (v3): лог сесії не дописується після запуску');
  assert.ok(w.next_run_at && new Date(w.next_run_at).getTime() >= started + 60000 - 5000,
    'це піймає (v4): інтервал не йде від завершення прогону');
  const report = getRun(run.id).report;
  assert.equal(report.schema, 'agent-automator-report/v1');
  assert.equal(report.memoryBefore, 'old');
  assert.equal(report.memoryAfter, 'state=77');
  assert.equal(report.status, 'success');
});

test('runner: останній блок пам\'яті переможує; відсутній/порожній — пам\'ять не чіпається', async () => {
  fakeProvider.result = {
    status: 'success', exitCode: 0,
    finalMessage: 'A <<<MEMORY>>>перший<<<END_MEMORY>>> B <<<MEMORY>>>другий<<<END_MEMORY>>>',
    stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null,
  };
  const t1 = makeTask({ provider: 'fake', memory: 'keep' });
  await runner.execute(getTask(t1.id), 'manual');
  assert.equal(getTask(t1.id).memory, 'другий', "це піймає (вимога): береться неостанній блок пам'яті");

  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'без блоку', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t2 = makeTask({ provider: 'fake', memory: 'keep2' });
  await runner.execute(getTask(t2.id), 'manual');
  assert.equal(getTask(t2.id).memory, 'keep2', "це піймає: відсутній блок стирає пам'ять");

  fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: '<<<MEMORY>>>\n   \n<<<END_MEMORY>>>', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  const t3 = makeTask({ provider: 'fake', memory: 'keep3' });
  await runner.execute(getTask(t3.id), 'manual');
  assert.equal(getTask(t3.id).memory, 'keep3', "це піймає: порожній блок пам'яті перезаписує стан");
});

test('runner: невідомий провайдер — звіт про помилку, інтервал все одно ставиться', async () => {
  const t = makeTask({ enabled: true, provider: 'no-such-provider' });
  const started = Date.now();
  await runner.execute(getTask(t.id), 'manual');
  const run = listRuns(t.id)[0];
  assert.equal(run.status, 'error', 'це піймає: зламаний провайдер дає success');
  assert.match(getRun(run.id).report?.errorMessage || '', /провайд/i, 'це піймає: в звіті немає причини помилки');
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
  await settle(80);
  runner.cancel(t.id);
  await p;
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'cancelled', 'це піймає: зупинка не позначає run як cancelled');
  assert.equal(run.report_json, null, 'це піймає (v4): скасований run пише report_json');
  assert.equal(getTask(t.id).last_status, 'cancelled');
  assert.equal(getTask(t.id).session_log, 'старий запис', 'це піймає (v4): зупинка дописує лог сесії');
  assert.ok(getTask(t.id).next_run_at, 'це піймає (v4): після зупинки інтервал не відраховано');
  fakeProvider.delayMs = 0;
});

test('runner: скасування в черзі — run взагалі не створюється', async () => {
  setSetting('max_concurrent', '1');
  try {
    fakeProvider.delayMs = 250;
    fakeProvider.result = { status: 'success', exitCode: 0, finalMessage: 'a', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
    const t1 = makeTask({ enabled: true, provider: 'fake' });
    const t2 = makeTask({ enabled: true, provider: 'fake' });
    const p1 = runner.execute(getTask(t1.id), 'manual');
    const enq = runner.enqueue(getTask(t2.id), 'manual');
    assert.equal(enq.queued, true, 'це піймає: черга не тримає задачу як зайняту');
    runner.cancel(t2.id);
    assert.equal(runner.isTaskActive(t2.id), false);
    await settle(350);
    await p1;
    assert.equal(listRuns(t2.id).length, 0, 'це піймає: скасування в черзі лишає порожній run');
    assert.equal(listRuns(t1.id).length, 1);
    fakeProvider.delayMs = 0;
  } finally {
    setSetting('max_concurrent', '2');
  }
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

test('промпт: контекст, пам\'ять, правила, closed keys і лог сесії', () => {
  const r = new Runner();
  const base = {
    name: 'n', prompt: 'роботу', memory: 'mem-state',
    session_log_enabled: true, session_log_max_tokens: null,
    session_log: '---\n[2026-10-01T00:00:00Z] run #1 success\nPROJ-10 | done | fixed\n',
  };
  const off = r.buildPrompt({ ...base, session_log_enabled: false }, { cwd: 'C:\\cwd', extraDirs: ['D:\\x'], trigger: 'manual' });
  assert.ok(!off.includes('Лог сесії'), 'це піймає: вимкнений лог сесії лишається у промпті');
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

test('trimLogToTokens: переповнення ріже початок, кінець лишається; одне велике — по рядку', () => {
  assert.equal(trimLogToTokens('короткий лог', 100), 'короткий лог', 'це піймає: лог, що вміщується, міняється');
  const log = '---\nзапис-0\n---\nзапис-1\n---\nзапис-2';
  const cut = trimLogToTokens(log, 10);
  assert.match(cut, /запис-2/, 'це піймає (вимога): при переповненні скинуто КІНЕЦЬ логу');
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
