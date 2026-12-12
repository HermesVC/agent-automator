// API (валідація, 404/409), pi-провайдер (resolvePiOutcome, buildCommand),
// prompt-file, proc, shell-провайдер (живий subprocess, без LLM).
// Очікування — з доків (ARCHITECTURE v4, «Питфолы»), не з коду.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-c-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createTask, getTask, listRuns, deleteTask, createRun, finalizeRun, getRun, setSetting, queryLogs } = await import('../src/store.js');
const { runner } = await import('../src/runner.js');
const { createApi } = await import('../src/api.js');
const express = (await import('express')).default;
const { resolvePiOutcome, PiAgentProvider } = await import('../src/providers/pi.js');
const { spillPrompt, removePromptFile, PROMPT_ARG_BUDGET } = await import('../src/prompt-file.js');
const { trackChild, killTree } = await import('../src/proc.js');

const isWin = process.platform === 'win32';

let server = null;
let base = '';
async function withApi(fn) {
  if (!server) {
    const app = express();
    app.use(express.json());
    app.use('/api', createApi());
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  return fn(base);
}
after(() => { if (server) return new Promise((r) => server.close(r)); });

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

// ---------- API ----------

test('api: валідація задачі — кожен невалідний поле → 400, задача не створюється', async () => {
  await withApi(async () => {
    const bad = {
      noName: { provider: 'no-such-provider', prompt: 'p', workdirs: [dataDir], intervalMs: 60000, timeoutSec: 10, enabled: false },
      badInterval: { name: 'x', provider: 'no-such-provider', prompt: 'p', workdirs: [dataDir], intervalMs: -5, timeoutSec: 10, enabled: false },
      badTimeout: { name: 'x', provider: 'no-such-provider', prompt: 'p', workdirs: [dataDir], intervalMs: 60000, timeoutSec: 'abc', enabled: false },
      noPrompt: { name: 'x', provider: 'no-such-provider', workdirs: [dataDir], intervalMs: 60000, timeoutSec: 10, enabled: false },
      badWorkdirs: { name: 'x', provider: 'no-such-provider', prompt: 'p', workdirs: [], intervalMs: 60000, timeoutSec: 10, enabled: false },
      badProvider: { name: 'x', provider: 'nope', prompt: 'p', workdirs: [dataDir], intervalMs: 60000, timeoutSec: 10, enabled: false },
      badLogLimit: { name: 'x', provider: 'no-such-provider', prompt: 'p', workdirs: [dataDir], intervalMs: 60000, timeoutSec: 10, enabled: false, sessionLogMaxTokens: 10 },
    };
    const before = (await (await fetch(`${base}/api/state`)).json()).tasks.length;
    for (const [label, body] of Object.entries(bad)) {
      const res = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, 400, `це піймає: ${label} пройшов валідацію`);
      const msg = await res.json();
      assert.ok(String(msg.error).length > 5, 'це піймає: 400 без описної помилки');
    }
    const afterCount = (await (await fetch(`${base}/api/state`)).json()).tasks.length;
    assert.equal(afterCount, before, 'це піймає: невалідні задачі все ж створюються');
  });
});

test('api: 404 для неіснуючих задач і run; stop/approve/postpone без умов — 409', async () => {
  await withApi(async () => {
    for (const p of ['GET', 'PUT', 'DELETE']) {
      const res = await fetch(`${base}/api/tasks/999999`, { method: p, headers: { 'content-type': 'application/json' }, body: p === 'PUT' ? '{}' : undefined });
      assert.equal(res.status, 404, `це піймає: ${p} tasks/999999 не дає 404`);
    }
    assert.equal((await fetch(`${base}/api/runs/999999`)).status, 404, 'це піймає: run 404');
    assert.equal((await fetch(`${base}/api/runs/999999/output`)).status, 404, 'це піймає: output відсутнього run не дає 404');

    const t = makeTask({});
    const res = await fetch(`${base}/api/tasks/${t.id}/stop`, { method: 'POST' });
    assert.equal(res.status, 409, 'це піймає: stop без прогону не дає 409');
    const a = await fetch(`${base}/api/tasks/${t.id}/approve`, { method: 'POST' });
    assert.equal(a.status, 409, 'це піймає: approve без очікування не дає 409');
    const p = await fetch(`${base}/api/tasks/${t.id}/postpone`, { method: 'POST' });
    assert.equal(p.status, 409, 'це піймає: postpone без очікування не дає 409');
    deleteTask(t.id);
  });
});

test('api: state має прапорці задачі і activeRunId', async () => {
  await withApi(async () => {
    const t = makeTask({ enabled: true, ask_before_run: true });
    const s = await (await fetch(`${base}/api/state`)).json();
    const w = s.tasks.find((x) => x.id === t.id);
    assert.equal(w.ask_before_run, true, 'це піймає: state не повертає ask_before_run');
    assert.equal(w.approval_pending, false, 'це піймає: state не повертає approval_pending');
    assert.equal(w.activeRunId, null, 'це піймає: state без activeRunId');
    deleteTask(t.id);
  });
});

test('api: DELETE каскадно стирає run і логи', async () => {
  await withApi(async () => {
    const t = makeTask({});
    const rid = createRun(t.id, 'manual');
    finalizeRun(rid, { status: 'success', finished_at: new Date().toISOString() });
    const res = await fetch(`${base}/api/tasks/${t.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200, 'це піймає: DELETE задачі відхиляється');
    assert.equal(listRuns(t.id).length, 0, 'це піймає: DELETE не стирає runs');
    // подія видалення сама логується (task_id лишається) — це ок, старі логи мають зникнути
    assert.equal(queryLogs({ taskId: t.id, level: null }).filter((l) => l.message === 'x').length, 0,
      'це піймає: DELETE не стирає логи');
  });
});

test('api: PUT /settings — невалідний пакет відхиляється цілком', async () => {
  await withApi(async () => {
    setSetting('retention_days', '90');
    const res = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ retentionDays: 42, maxConcurrent: 99 }),
    });
    assert.equal(res.status, 400, 'це піймає: невалідні налаштування приймаються');
    const s = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(s.retentionDays, 90, 'це піймає: часткове записання невалідного пакета');
    assert.equal(s.maxConcurrent, 1);
  });
});

// ---------- pi ----------

test('resolvePiOutcome: timeout/spawn/код/незавершено/зламаний stop/порожній текст', () => {
  const ok = { timedOut: false, spawnError: null, code: 0, settled: true, lastStopReason: 'stop', hasText: true, timeoutSec: 100 };
  assert.equal(resolvePiOutcome(ok).status, 'success', 'це піймає: завершений прогон без тексту ≠ success');
  assert.equal(resolvePiOutcome({ ...ok, hasText: false }).status, 'error', 'це піймає (вимога): порожній фінальний текст → success');
  assert.equal(resolvePiOutcome({ ...ok, settled: false }).status, 'error', 'це піймає: без agent_settled → success');
  assert.equal(resolvePiOutcome({ ...ok, lastStopReason: 'error' }).status, 'error');
  assert.equal(resolvePiOutcome({ ...ok, lastStopReason: 'aborted' }).status, 'error');
  assert.equal(resolvePiOutcome({ ...ok, code: 2 }).status, 'error', 'це піймає: ненульвий код → success');
  const t = resolvePiOutcome({ ...ok, timedOut: true, timeoutSec: 300 });
  assert.equal(t.status, 'timeout', 'це піймає: тайм-аут не позначається timeout');
  assert.match(t.errorMessage, /300/, 'це піймає: у тайм-ауті немає кількості секунд');
  const s = resolvePiOutcome({ ...ok, spawnError: { message: 'немає node' } });
  assert.equal(s.status, 'error');
  assert.match(s.errorMessage, /spawn error: немає node/, 'це піймає: spawn-помилка без опису');
});

test('buildCommand: базові аргументи, цитовані piArgs, @файл для довгого промпту', () => {
  setSetting('pi_node', 'node');
  setSetting('pi_cli', 'C:\\pi\\dist\\cli.js');
  const p = new PiAgentProvider();
  let { cmd, args } = p.buildCommand('P', '', null);
  assert.equal(cmd, 'node', 'це піймає: node з налаштувань не береться');
  assert.deepEqual(args, ['C:\\pi\\dist\\cli.js', '--mode', 'json', '--no-session', '--', 'P'],
    'це піймає: базові аргументи pi змінились');

  args = p.buildCommand('P', '--model m --thinking "low level"', null).args;
  assert.deepEqual(args.slice(4), ['--model', 'm', '--thinking', 'low level', '--', 'P'],
    'це піймає: цитований аргумент у piArgs розщеплюється (або навпаки)');

  args = p.buildCommand('P', '', 'C:\\tmp\\prompt.txt').args;
  assert.equal(args[args.length - 1], '@C:\\tmp\\prompt.txt', 'це піймає: довгий промпт не йде @файлом (ліміт командного рядка Windows)');
});

// ---------- prompt-file ----------

test('spillPrompt: короткий — inline; довгий — файл з точним вмістом; збирання', () => {
  const short = spillPrompt('короткий промпт');
  assert.equal(short.file, null, 'це піймає: короткий промпт лягає у файл');
  const long = 'х'.repeat(PROMPT_ARG_BUDGET + 100);
  const spilled = spillPrompt(long);
  assert.ok(spilled.file, 'це піймає: довгий промпт не лягає у файл');
  assert.equal(fs.readFileSync(spilled.file, 'utf8'), long, 'це піймає: файл промпту з іншим вмістом');
  removePromptFile(spilled.file);
  assert.equal(fs.existsSync(spilled.file), false, 'це піймає: файл промпту не збирається');
  removePromptFile(null);
});

// ---------- proc ----------

test('trackChild/killChild: відстежене дитя вбивається, закрите — знімається з реєстру', async () => {
  const { killChild } = await import('../src/proc.js');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},2000)'], { stdio: 'ignore' });
  trackChild('t-track', child);
  assert.equal(killChild('t-track'), true, 'це піймає: дитя не відстежене (killChild false)');
  await new Promise((r) => child.once('close', r));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(killChild('t-track'), false, 'це піймає: закрите дитя лишається в реєстрі');
  assert.equal(killChild('t-nobody'), false, 'це піймає: killChild невідомої задачі кидає/true');
  assert.doesNotThrow(() => killTree({ pid: null }), 'це піймає: killTree порожнього процесу кидає');
});

// ---------- shell-провайдер (живий subprocess) ----------

function shellCmds() {
  if (isWin) {
    return {
      ok: `powershell -NoProfile -Command "Write-Output line1; Write-Output $env:AUTOMATOR_WORKDIR; Write-Output '<<<MEMORY>>>state=42<<<END_MEMORY>>>'"`,
      fail: `powershell -NoProfile -Command "exit 3"`,
      slow: `powershell -NoProfile -Command "Start-Sleep -Seconds 30"`,
    };
  }
  return {
    ok: `sh -c 'echo line1; echo "$AUTOMATOR_WORKDIR"; echo "<<<MEMORY>>>state=42<<<END_MEMORY>>>"'`,
    fail: `sh -c 'exit 3'`,
    slow: `sh -c 'sleep 30'`,
  };
}

test('shell: успіх — stdout у звіт, пам\'ять із блоку, env-змінні підставлені', async () => {
  const cmds = shellCmds();
  const t = makeTask({ provider: 'shell', shell_command: cmds.ok });
  await runner.execute(getTask(t.id), 'manual');
  const run = getRun(listRuns(t.id)[0].id);
  assert.equal(run.status, 'success', 'це піймає: успіх shell не записується');
  assert.equal(run.exit_code, 0);
  assert.match(run.final_message, /line1/, 'це піймає: stdout не в звіт');
  assert.match(run.final_message, new RegExp(dataDir.replace(/[\\]+/g, '\\\\')), 'це піймає (вимога): env AUTOMATOR_WORKDIR не передано');
  assert.equal(getTask(t.id).memory, 'state=42', 'це піймає (вимога): пам\'ять shell не оновлюється');
});

test('shell: ненульвий код → error з кодом', async () => {
  const cmds = shellCmds();
  const t = makeTask({ provider: 'shell', shell_command: cmds.fail });
  await runner.execute(getTask(t.id), 'manual');
  const run = listRuns(t.id)[0];
  assert.equal(run.status, 'error', 'це піймає: невдалий shell дає success');
  assert.equal(run.exit_code, 3, 'це піймає: код виходу не записаний');
});

test('shell: тайм-аут — статус timeout і вбивання процесу', async () => {
  const cmds = shellCmds();
  const t = makeTask({ provider: 'shell', shell_command: cmds.slow, timeout_sec: 10 });
  const before = Date.now();
  await runner.execute(getTask(t.id), 'manual');
  const secs = (Date.now() - before) / 1000;
  const run = listRuns(t.id)[0];
  assert.equal(run.status, 'timeout', 'це піймає: тайм-аут shell не позначається timeout');
  assert.ok(secs < 25, `це піймає: тайм-аут не дочекався команді (${secs.toFixed(1)} c)`);
});
