// Пре-/пост-скрипти запуску. Очікування — зі СПЕЦИФІКАЦІЇ (docs/ARCHITECTURE.md v5):
//  * пре-скрипт НЕ пройшов (не-0 код або тайм-аут) → прогон абортується: агент НЕ стартує,
//    run = error/timeout, причина в error_message;
//  * пост-скрипт НЕ пройшов → результат агента зберігається, збій записаний у звіт і логи;
//  * скрипт вбивається разом із прогоном (stop/delete), ті самі механіки, що й shell-провайдер
//    (tmp .bat + chcp 65001 на Windows, env AUTOMATOR_WORKDIR);
//  * бюджет тайм-ауту скрипта = timeout_sec задачі (окремо від бюджету агента);
//  * звіт v1 нарощується: preScript/postScript (null, якщо скрипту немає).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-s-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createTask, getTask, listRuns, createRun, finalizeRun, getRun, setSetting, updateTask } = await import('../src/store.js');
const { runner, Runner } = await import('../src/runner.js');
const { providers } = await import('../src/providers/index.js');
const { createApi } = await import('../src/api.js');
const express = (await import('express')).default;

const isWin = process.platform === 'win32';

async function settle(ms = 60) {
  await new Promise((r) => setTimeout(r, ms));
}

class FakeProvider {
  id = 'fake2';
  name = 'Fake2';
  description = 'детермінований тестовий агент (скрипти)';
  result = { status: 'success', exitCode: 0, finalMessage: 'звіт агента', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
  delayMs = 0;
  calls = 0;
  async run(ctx) {
    this.calls++;
    this.lastCtx = ctx;
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    return this.result;
  }
}
const fakeProvider = new FakeProvider();
providers.set('fake2', fakeProvider);

function makeTask(over = {}) {
  return createTask({
    name: `s-${Math.random().toString(16).slice(2)}`,
    provider: 'fake2',
    prompt: 'x',
    workdirs: [dataDir],
    interval_ms: 60000,
    timeout_sec: 10,
    enabled: false,
    ...over,
  });
}

// Кросплатформені скрипти без LLM (Windows — powershell, решта — sh)
const OK_SCRIPT = isWin ? 'powershell -NoProfile -Command "Write-Output ok-pre"' : "sh -c 'echo ok-pre'";
const FAIL_SCRIPT = isWin ? 'powershell -NoProfile -Command "exit 7"' : "sh -c 'echo fail-stderr 1>&2; exit 7'";
const SLOW_SCRIPT = isWin ? 'powershell -NoProfile -Command "Start-Sleep -Seconds 30"' : 'sh -c \'sleep 30\'';

// ---------- runCommand (src/scripts.js) ----------

test('runCommand: успіх — вивід зібраний, env підставлені, onChild/onLog викликані', async () => {
  const { runCommand } = await import('../src/scripts.js');
  const cmd = isWin
    ? 'powershell -NoProfile -Command "Write-Output line1; Write-Output $env:AUTOMATOR_WORKDIR"'
    : 'sh -c \'echo line1; echo "$AUTOMATOR_WORKDIR"\'';
  const logs = [];
  let sawChild = false;
  const r = await runCommand({
    script: cmd, name: 'тест', cwd: dataDir, timeoutMs: 15000,
    onLog: (level, message) => logs.push([level, message]),
    onChild: (child) => { sawChild = true; },
  });
  assert.equal(r.status, 'success', 'це піймає: успішна команда → не success');
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /line1/, 'це піймає: stdout не зібрано');
  assert.match(r.output, new RegExp(dataDir.replace(/[\\]+/g, '\\\\')), 'це піймає (вимога): env AUTOMATOR_WORKDIR не передано');
  assert.ok(r.durationMs >= 0, 'це піймає: тривалість не виміряна');
  assert.equal(sawChild, true, 'це піймає: дитя не передано в onChild (stop не вб' + 'є скрипт)');
  assert.ok(logs.some(([, m]) => m.includes('line1')), 'це піймає: stdout не в логах');
});

test('runCommand: не-0 код → error з кодом виходу', async () => {
  const { runCommand } = await import('../src/scripts.js');
  const r = await runCommand({ script: FAIL_SCRIPT, name: 'ф', cwd: dataDir, timeoutMs: 15000 });
  assert.equal(r.status, 'error', 'це піймає: невдала команда → success');
  assert.equal(r.exitCode, 7, 'це піймає: код виходу не передано');
  assert.ok(r.errorMessage, 'це піймає: у error немає пояснення');
});

test('runCommand: тайм-аут — статус timeout і процес вбито', async () => {
  const { runCommand } = await import('../src/scripts.js');
  const before = Date.now();
  const r = await runCommand({ script: SLOW_SCRIPT, name: 'с', cwd: dataDir, timeoutMs: 4000 });
  const secs = (Date.now() - before) / 1000;
  assert.equal(r.status, 'timeout', 'це піймає: тайм-аут → не timeout');
  assert.ok(secs < 15, `це піймає: не дочекались до кінця команди (${secs.toFixed(1)} c)`);
  assert.match(r.errorMessage || '', /тайм-аут|таймаут/i, 'це піймає: у тайм-ауті немає пояснення');
});

test('runCommand: неіснуюча команда → spawn-помилка, не крах', async () => {
  const { runCommand } = await import('../src/scripts.js');
  const r = await runCommand({
    script: isWin ? `definitely-not-a-command-xyz42 /b` : `/no/such/binary-xyz --x`,
    name: 'н', cwd: dataDir, timeoutMs: 10000,
  });
  assert.equal(r.status, 'error', 'це піймає: spawn-помилка → success');
  assert.ok(r.errorMessage, 'це піймає: spawn-помилка без пояснення');
});

test('runCommand: відсутній cwd → помилка до spawn', async () => {
  const { runCommand } = await import('../src/scripts.js');
  const r = await runCommand({ script: 'echo x', name: 'к', cwd: path.join(dataDir, 'no-such-dir-xyz'), timeoutMs: 5000 });
  assert.equal(r.status, 'error');
  assert.match(r.errorMessage || '', /каталог/i, 'це піймає: помилка cwd без опису');
});

// ---------- runner: інтеграційно ----------

test('runner: пре-скрипт не пройшов → прогон абортовано, агент НЕ стартував', async () => {
  const t = makeTask({ enabled: true, pre_script: FAIL_SCRIPT });
  const started = Date.now();
  await runner.execute(getTask(t.id), 'manual');
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'error', 'це піймає (вимога): збій пре-скрипта не блокує прогон');
  assert.match(run.error_message || '', /скрипт/i, 'це піймає: причина збою пре-скрипта не в error_message');
  assert.match(run.error_message || '', /7/, 'це піймає: код виходу пре-скрипта не в повідомленні');
  assert.equal(fakeProvider.calls, 0, 'це піймає (вимога): агент стартував попри збій пре-скрипта');
  assert.equal(run.report?.preScript?.status, 'error', 'це піймає: звіт без preScript');
  assert.equal(run.report?.preScript?.exitCode, 7);
  assert.equal(run.report?.postScript, null, 'це піймає: postScript є без скрипта');
  const w = getTask(t.id);
  assert.equal(w.last_status, 'error');
  assert.ok(w.next_run_at && new Date(w.next_run_at).getTime() >= started + 60000 - 5000,
    'це піймає (v4): після аборту інтервал не відраховано від кінця');
});

test('runner: пре-скрипт пройшов → агент виконався, статус success', async () => {
  fakeProvider.calls = 0;
  const t = makeTask({ enabled: true, pre_script: OK_SCRIPT });
  await runner.execute(getTask(t.id), 'manual');
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'success', 'це піймає: успішний прогон через пре-скрипт записаний як збій');
  assert.equal(fakeProvider.calls, 1, 'це піймає: агент не стартував після успішного пре-скрипта');
  assert.match(run.final_message, /звіт агента/);
  assert.equal(run.report?.preScript?.status, 'success', 'це піймає: звіт без preScript.status=success');
  assert.equal(run.report?.preScript?.exitCode, 0);
});

test('runner: пост-скрипт не пройшов → результат агента зберігається, збій у звіті', async () => {
  fakeProvider.calls = 0;
  const t = makeTask({ enabled: true, post_script: FAIL_SCRIPT });
  await runner.execute(getTask(t.id), 'manual');
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'success', 'це піймає (вимога): збій пост-скрипта переписує результат агента');
  assert.equal(fakeProvider.calls, 1);
  assert.equal(run.report?.postScript?.status, 'error', 'це піймає: звіт без postScript');
  assert.equal(run.report?.postScript?.exitCode, 7);
  assert.equal(run.report?.preScript, null);
  assert.equal(run.error_message, null, 'це піймає: збій пост-скрипта потрапив у error_message');
});

test('runner: пре-скрипт тайм-аут → run timeout, агент не стартував', async () => {
  fakeProvider.calls = 0;
  const t = makeTask({ enabled: true, pre_script: SLOW_SCRIPT, timeout_sec: 10 });
  await runner.execute(getTask(t.id), 'manual');
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'timeout', 'це піймає (вимога): тайм-аут пре-скрипта → не timeout');
  assert.equal(fakeProvider.calls, 0, 'це піймає (вимога): агент стартував попри тайм-аут пре-скрипта');
  assert.match(run.error_message || '', /скрипт/i);
});

test('runner: stop під час пре-скрипта → cancelled, без звіту, скрипт вбито', async () => {
  fakeProvider.calls = 0;
  const t = makeTask({ enabled: true, pre_script: SLOW_SCRIPT, timeout_sec: 60 });
  const p = runner.execute(getTask(t.id), 'manual');
  await settle(500); // скрипт ще йде
  runner.cancel(t.id);
  await p;
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'cancelled', 'це піймає: stop під час пре-скрипта не дає cancelled');
  assert.equal(run.report_json, null, 'це піймає: скасований прогон пише звіт');
  assert.equal(fakeProvider.calls, 0);
  assert.equal(getTask(t.id).last_status, 'cancelled');
  assert.ok(getTask(t.id).next_run_at, 'це піймає (v4): після зупинки інтервал не відраховано');
});

test('runner: без скриптів — preScript/postScript у звіті null (зворотна сумісність)', async () => {
  const t = makeTask({});
  await runner.execute(getTask(t.id), 'manual');
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'success');
  assert.equal(run.report?.preScript, null, 'це піймає: без скрипта preScript ≠ null');
  assert.equal(run.report?.postScript, null, 'це піймає: без скрипта postScript ≠ null');
});

test('runner: пре-скрипт бачить memory і cwd задачі (ctx як у агента)', async () => {
  const t = makeTask({ enabled: true, pre_script: OK_SCRIPT, memory: 'mem-1' });
  await runner.execute(getTask(t.id), 'manual');
  assert.equal(fakeProvider.lastCtx?.memory, 'mem-1');
  assert.equal(fakeProvider.lastCtx?.cwd, dataDir);
});

// ---------- store / api ----------

test('store: pre_script/post_script зберігаються і оновлюються', () => {
  const t = makeTask({ pre_script: 'echo a', post_script: 'echo b' });
  const w = getTask(t.id);
  assert.equal(w.pre_script, 'echo a', 'це піймає: pre_script не зберігається');
  assert.equal(w.post_script, 'echo b', 'це піймає: post_script не зберігається');
  const u = updateTask(t.id, { pre_script: '', post_script: 'echo c' });
  assert.equal(u.pre_script, '', 'це піймає: порожній скрипт не чиститься');
  assert.equal(u.post_script, 'echo c');
});

test('api: preScript/postScript у запиті; >4000 символів → 400', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  after(() => new Promise((r) => server.close(r)));
  try {
    const body = (over = {}) => ({
      name: 'api-script', provider: 'shell', prompt: 'p',
      workdirs: [dataDir], intervalMs: 60000, timeoutSec: 10, enabled: false, ...over,
    });
    const ok = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body({ preScript: 'echo a', postScript: 'echo b' })) });
    assert.equal(ok.status, 200, 'це піймає: задача зі скриптами відхиляється');
    const task = (await ok.json()).task;
    assert.equal(task.pre_script, 'echo a', 'це піймає: preScript не потрапив у задачу');
    assert.equal(task.post_script, 'echo b');

    const bad = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body({ preScript: 'x'.repeat(4001) })) });
    assert.equal(bad.status, 400, 'це піймає: пре-скрипт >4000 символів пройшов валідацію');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
