import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickInterval } from '../public/interval.js';
import { selectOutputBlocks } from '../public/output-view.js';
import { appendSessionLog, closedIssueKeys, estimateTokens, extractLogEntry } from '../src/session-log.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-test-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

test('pickInterval: доба не згортається в години', () => {
  assert.deepEqual(pickInterval(86400000), { unit: 'дн', val: 1 });
  assert.deepEqual(pickInterval(172800000), { unit: 'дн', val: 2 });
  assert.deepEqual(pickInterval(3600000), { unit: 'год', val: 1 });
  assert.deepEqual(pickInterval(7200000), { unit: 'год', val: 2 });
  assert.deepEqual(pickInterval(120000), { unit: 'хв', val: 2 });
  assert.deepEqual(pickInterval(90000), { unit: 'с', val: 90 });
});

test('лог сесії ріже початок і лишає кінець', async () => {
  assert.equal(extractLogEntry('звіт\n<<<LOG>>>\nnote\n<<<END_LOG>>>'), 'note');
  const chunk = 'a'.repeat(40);
  let log = '';
  for (let i = 0; i < 5; i++) log = appendSessionLog(log, `entry-${i}-${chunk}`, 20);
  assert.ok(estimateTokens(log) <= 20);
  assert.match(log, /entry-4/);
  assert.doesNotMatch(log, /entry-0/);

  const { Runner } = await import('../src/runner.js');
  const r = new Runner();
  const base = { name: 'n', prompt: 'do', memory: '' };
  const off = r.buildPrompt({ ...base, session_log_enabled: false }, { cwd: 'c', extraDirs: [], trigger: 'manual' });
  assert.equal(off.includes('Лог сесії'), false);
  const on = r.buildPrompt({
    ...base,
    session_log_enabled: true,
    session_log: '---\nhello-log',
    session_log_max_tokens: 15000,
  }, { cwd: 'c', extraDirs: [], trigger: 'manual' });
  assert.match(on, /приблизно \d+ токенів із ліміту 15000/);
  assert.match(on, /hello-log/);
  const rolled = r.rollSessionLog({
    session_log_enabled: true,
    session_log: '',
    session_log_max_tokens: 80,
  }, { at: 't', runId: 3, status: 'success', text: 'звіт\n<<<LOG>>>\nsaved-bit\n<<<END_LOG>>>' });
  assert.match(rolled, /saved-bit/);
  assert.doesNotMatch(rolled, /звіт/);
});

test('черга, скасування і порожній звіт pi', async () => {
  const { Runner } = await import('../src/runner.js');
  const { shouldLogHttp } = await import('../src/log.js');
  const { resolvePiOutcome } = await import('../src/providers/pi.js');

  assert.equal(shouldLogHttp('GET', '/api/state'), false);
  assert.equal(shouldLogHttp('GET', '/api/logs?task_id=1&after_id=3'), false);
  assert.equal(shouldLogHttp('GET', '/api/tasks/2/reports?limit=100'), false);
  assert.equal(shouldLogHttp('GET', '/api/healthz'), false);
  assert.equal(shouldLogHttp('POST', '/api/tasks/1/run'), true);
  assert.equal(shouldLogHttp('GET', '/api/settings'), true);

  assert.equal(resolvePiOutcome({ timedOut: false, spawnError: null, code: 0, settled: true, lastStopReason: 'stop', hasText: false, timeoutSec: 60 }).status, 'error');
  assert.equal(resolvePiOutcome({ timedOut: false, spawnError: null, code: 0, settled: true, lastStopReason: 'stop', hasText: true, timeoutSec: 60 }).status, 'success');
  assert.equal(resolvePiOutcome({ timedOut: true, spawnError: null, code: null, settled: false, lastStopReason: 'toolUse', hasText: true, timeoutSec: 300 }).status, 'timeout');

  class HangRunner extends Runner {
    constructor() {
      super();
      this.started = [];
      this.resolvers = new Map();
    }
    refreshSettings() { this.maxConcurrent = 1; }
    execute(task) {
      this.started.push(task.id);
      return new Promise((resolve) => this.resolvers.set(task.id, resolve));
    }
  }

  const r = new HangRunner();
  assert.deepEqual(r.enqueue({ id: 1, name: 'a' }, 'manual'), { queued: true });
  assert.equal(r.isTaskActive(1), true);
  assert.equal(r.enqueue({ id: 1, name: 'a' }, 'manual').rejected, 'already_running');
  assert.deepEqual(r.enqueue({ id: 2, name: 'b' }, 'manual'), { queued: true });
  assert.equal(r.isTaskActive(2), true);
  assert.deepEqual(r.activeTaskIds(), [1, 2]);
  assert.equal(r.enqueue({ id: 2, name: 'b' }, 'manual').rejected, 'already_running');
  r.cancel(2);
  assert.equal(r.isTaskActive(2), false);
  r.resolvers.get(1)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(r.started, [1]);

  const stopped = new HangRunner();
  stopped.enqueue({ id: 3, name: 'c' }, 'manual');
  stopped.shutdownAll();
  assert.equal(stopped.cancelled.has(3), true);
  assert.equal(stopped.queue.length, 0);
});

test('помилковий звіт теж проходить prune, скасований — ні', async () => {
  const { runner } = await import('../src/runner.js');
  const { createTask, listRuns } = await import('../src/store.js');
  const { getDb } = await import('../src/db.js');
  const task = createTask({
    name: 'broken',
    provider: 'no-such',
    prompt: 'x',
    workdirs: [dataDir],
    interval_ms: 3600000,
    timeout_sec: 30,
    enabled: false,
  });
  const before = Number(getDb().prepare("SELECT COUNT(*) AS n FROM logs WHERE source = 'prune'").get().n);
  await runner.execute(task, 'manual');
  const after = Number(getDb().prepare("SELECT COUNT(*) AS n FROM logs WHERE source = 'prune'").get().n);
  assert.ok(after > before);
  assert.equal(listRuns(task.id)[0].status, 'error');

  const runsBefore = Number(getDb().prepare('SELECT COUNT(*) AS n FROM runs').get().n);
  runner.cancelled.add(task.id);
  const saved = runner.saveReport(task, 999, { status: 'error', error_message: 'x' }, { last_status: 'error' });
  runner.cancelled.delete(task.id);
  assert.equal(saved, false);
  assert.equal(Number(getDb().prepare('SELECT COUNT(*) AS n FROM runs').get().n), runsBefore);
});

test('логи: хвіст журналу і lastId у межах run', async () => {
  const { getDb } = await import('../src/db.js');
  const { queryLogs, lastLogId } = await import('../src/store.js');
  const db = getDb();
  const ins = db.prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 5; i++) ins.run('2026-10-01T00:00:00.000Z', 7, 1, 'info', 'agent', `r1-${i}`);
  for (let i = 1; i <= 5; i++) ins.run('2026-10-01T00:00:01.000Z', 7, 2, 'info', 'agent', `r2-${i}`);
  const tail = queryLogs({ taskId: 7, runId: 2, limit: 2, latest: true });
  assert.deepEqual(tail.map((r) => r.message), ['r2-4', 'r2-5']);
  ins.run('2026-10-01T00:00:02.000Z', 7, 1, 'info', 'agent', 'r1-late');
  const maxRun2 = lastLogId({ taskId: 7, runId: 2 });
  const maxTask = lastLogId({ taskId: 7 });
  assert.ok(maxRun2 < maxTask);
  assert.equal(queryLogs({ taskId: 7, runId: 2, afterId: maxRun2, limit: 10 }).length, 0);
});

test('PUT /settings не записує валідні поля, якщо поруч є помилка', async () => {
  const express = (await import('express')).default;
  const { createApi } = await import('../src/api.js');
  const { getSetting } = await import('../src/store.js');
  const app = express();
  app.use(express.json());
  app.use('/api', createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retentionDays: 15, maxConcurrent: 99 }),
    });
    assert.equal(res.status, 400);
    assert.equal(getSetting('retention_days'), null);
    const ok = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retentionDays: 30, maxConcurrent: 1 }),
    });
    assert.equal(ok.status, 200);
    assert.equal(getSetting('retention_days'), '30');
    assert.equal(getSetting('max_concurrent'), '1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('killTree завершує дочірній процес', async () => {
  const { spawn } = await import('node:child_process');
  const { trackChild, killChild } = await import('../src/proc.js');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 100000)'], { stdio: 'ignore' });
  trackChild(7, child);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('процес не стартував')), 5000);
    child.once('spawn', () => { clearTimeout(t); resolve(); });
    child.once('error', (e) => { clearTimeout(t); reject(e); });
  });
  const closed = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('процес лишився живим')), 8000);
    child.once('close', () => { clearTimeout(t); resolve(); });
  });
  assert.equal(killChild(7), true);
  await closed;
});

test('закритий ключ у лозі не відкривається повторно, технічний збій — відкривається', () => {
  const log = [
    '---',
    '[2026-10-02T07:40:32.745Z] run #8 success',
    'PROJ-6339 | blocked | reason=cursor-mcp unavailable, merge left mid-way on branch PROJ-6309',
    '---',
    '[2026-10-02T08:10:00.000Z] run #9 error',
    'llama.cpp crashed',
    'PROJ-7000 | blocked | this line is inside a failed run',
  ].join('\n');
  assert.deepEqual(closedIssueKeys(log), ['PROJ-6339']);
});

test('інтервал відраховується від кінця прогону', async () => {
  const { runner } = await import('../src/runner.js');
  const { createTask, getTask } = await import('../src/store.js');
  const task = createTask({
    name: 'interval-from-finish',
    provider: 'no-such',
    prompt: 'x',
    workdirs: [dataDir],
    interval_ms: 3600000,
    timeout_sec: 30,
    enabled: true,
  });
  const started = Date.now();
  await runner.execute(task, 'manual');
  const next = new Date(getTask(task.id).next_run_at).getTime();
  assert.ok(next >= started + 3600000 - 5000);
  assert.ok(next <= Date.now() + 3600000 + 5000);
});

test('підтвердження ставить таймер на паузу, відкладення починає інтервал заново', async () => {
  const { tick } = await import('../src/scheduler.js');
  const { runner } = await import('../src/runner.js');
  const { createTask, getTask, touchTask, postponeTask } = await import('../src/store.js');
  const task = createTask({
    name: 'ask-before',
    provider: 'no-such',
    prompt: 'x',
    workdirs: [dataDir],
    interval_ms: 3600000,
    timeout_sec: 30,
    enabled: true,
    ask_before_run: true,
  });
  touchTask(task.id, {
    next_run_at: new Date(Date.now() - 5000).toISOString(),
    last_run_at: new Date(Date.now() - 60000).toISOString(),
  });
  tick();
  tick();
  const waiting = getTask(task.id);
  assert.equal(waiting.approval_pending, true);
  assert.equal(waiting.next_run_at, null);
  assert.equal(runner.isTaskActive(task.id), false);
  const postponedAt = Date.now();
  const result = postponeTask(task.id);
  assert.equal(result.postponed, true);
  assert.equal(result.task.approval_pending, false);
  const next = new Date(result.task.next_run_at).getTime();
  assert.ok(next >= postponedAt + 3600000 - 5000);
  assert.ok(next <= Date.now() + 3600000 + 5000);
});

test('вивід ділиться на код і сортується за часом', () => {
  const blocks = [
    { at: '2026-10-02T08:00:00.000Z', kind: 'thinking', text: 'Checking the merge.' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'text', text: 'Keep the shim.\n```php\nreturn $ok;\n```\nDone.' },
    { at: '2026-10-02T08:02:00.000Z', kind: 'tool', name: 'read', text: '{}' },
  ];
  const allOn = { thinking: true, text: true, code: true, tool: true, tool_result: true };
  const asc = selectOutputBlocks(blocks, allOn, 'asc');
  assert.deepEqual(asc.map((b) => b.kind), ['thinking', 'text', 'code', 'text', 'tool']);
  assert.equal(asc[2].text, 'return $ok;');
  assert.equal(asc[2].name, 'php');
  const codeOnly = selectOutputBlocks(blocks, { thinking: false, text: false, code: true, tool: false, tool_result: false }, 'desc');
  assert.deepEqual(codeOnly.map((b) => b.kind), ['code']);
  const desc = selectOutputBlocks(blocks, allOn, 'desc');
  assert.equal(desc[0].kind, 'tool');
  assert.equal(desc[desc.length - 1].kind, 'thinking');
});

test('лог виводу моделі читається з байтового зсуву і не ріже рядок', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { appendOutput, readOutput } = await import('../src/output-log.js');
  const file = path.join(os.tmpdir(), `automator-output-${process.pid}.jsonl`);
  try {
    appendOutput(file, { kind: 'thinking', text: 'Reviewing the merge.' });
    appendOutput(file, { kind: 'text', text: 'Keep the shim.' });
    const first = readOutput(file, 0, 20);
    assert.equal(first.blocks.length, 0);
    assert.equal(first.more, true);
    const all = readOutput(file, 0);
    assert.deepEqual(all.blocks.map((b) => b.kind), ['thinking', 'text']);
    assert.equal(all.more, false);
    const tail = readOutput(file, all.next);
    assert.deepEqual(tail.blocks, []);
    assert.equal(tail.more, false);
  } finally {
    fs.rmSync(file, { force: true });
  }
});
