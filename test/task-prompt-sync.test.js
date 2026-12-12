// Синхронізація prompt задачі з файлом сценарію: scripts/set-task-prompt.mjs.
// Головне очікування: допоміжний скрипт мусить міняти ТІЛЬКИ prompt.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const appDir = path.resolve(path.dirname(new (await import('node:url')).URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-sync-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createTask, getTask, listRuns } = await import('../src/store.js');
const { createApi } = await import('../src/api.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api', createApi());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => new Promise((r) => server.close(r)));

function runScript(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(appDir, 'scripts', 'set-task-prompt.mjs'), ...args], {
      env: { ...process.env, AUTOMATOR_URL: base },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.on('error', reject);
  });
}

// це піймає «синхронізація prompt мовчки з'їдає налаштування»: thinking_level і run_mode
// скидались на auto/json, бо PUT у скрипті не передавав ці поля (жива перевірка це знайшла)
test('set-task-prompt: змінює тільки prompt, решту полів зберігає', async () => {
  const task = createTask({
    name: 'sync-me',
    provider: 'pi',
    prompt: 'старий промпт',
    workdirs: [dataDir],
    interval_ms: 7200000,
    timeout_sec: 3600,
    memory: 'KEY|2026-01-01|idle',
    ask_before_run: true,
    pre_script: 'node scripts/jira-fetch.mjs --max-issues 10',
    thinking_level: 'xhigh',
    run_mode: 'rpc',
    enabled: false,
  });

  const scenario = path.join(dataDir, 'scenario.md');
  fs.writeFileSync(scenario, '# Сценарій\n\nНовий промпт із файла.\n');
  const res = await runScript(['--task', String(task.id), '--file', scenario]);
  assert.equal(res.code, 0, `stderr: ${res.err}`);
  assert.match(res.out, /prompt \d+ символів/);

  const after = getTask(task.id);
  assert.equal(after.prompt, '# Сценарій\n\nНовий промпт із файла.\n');
  assert.equal(after.thinking_level, 'xhigh', 'рівень міркування не повинен скидатись в auto');
  assert.equal(after.run_mode, 'rpc', 'режим запуску не повинен скидатись в json');
  assert.equal(after.interval_ms, 7200000);
  assert.equal(after.timeout_sec, 3600);
  assert.equal(after.ask_before_run, true, 'прапорець «питати перед запуском» теж має жити');
  assert.equal(after.enabled, false);
  assert.equal(after.memory, 'KEY|2026-01-01|idle');
  assert.equal(after.pre_script, 'node scripts/jira-fetch.mjs --max-issues 10');
});

// це піймає «prompt записався, а задача зникла/зламалась» — прогони не повинні чіпатись
test('set-task-prompt: пороги і поведінка при помилках', async () => {
  const missing = await runScript(['--task', '999999', '--file', path.join(dataDir, 'scenario.md')]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /не знайдена/);

  const noArgs = await runScript([]);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.err, /usage:/);

  const emptyFile = path.join(dataDir, 'empty.md');
  fs.writeFileSync(emptyFile, '  \n');
  const blank = await runScript(['--task', String(listTasks()[0].id), '--file', emptyFile]);
  assert.equal(blank.code, 2);
  assert.match(blank.err, /Порожній файл/);
});

function listTasks() {
  return [getTask(1)].filter(Boolean).concat([]);
}
