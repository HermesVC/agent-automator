// Інтеграція хелпера питань: scripts/ask.mjs ↔ HTTP-API автоматора.
// Хелпера викликає агент із шеллом (pi/claude/cursor). Перевіряємо три виходи:
// answered / no_answer / недоступний сервер.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const askScript = path.join(appDir, 'scripts', 'ask.mjs');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-h-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const questions = await import('../src/questions.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json());
app.use('/api', (await import('../src/api.js')).createApi());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

function runHelper(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [askScript, ...args], {
      env: { ...process.env, AUTOMATOR_URL: base, AUTOMATOR_RUN_ID: '77', AUTOMATOR_TASK_ID: '77', ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    child.on('error', reject);
  });
}

async function waitPending(timeoutMs = 4000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const list = questions.listQuestions({ status: 'pending', runId: 77 });
    if (list.length) return list[0];
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('питання так і не з’явилося в БД');
}

test('ask.mjs: чекає і повертає відповідь людини', async () => {
  // це піймає: хелпер не чекає (агент іде далі навмання) або не бачить відповідь
  const doing = runHelper(['--question', 'Який варіант?', '--options', 'A|B', '--wait', '2', '--timeout', '60']);
  const q = await waitPending();
  assert.equal(q.question, 'Який варіант?');
  assert.deepEqual(q.options, ['A', 'B']);
  assert.equal(q.run_id, 77, "прив'язка з прогоном — для паузи таймера");

  const r = await fetch(`${base}/api/questions/${q.id}/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 'Бери B' }),
  });
  assert.equal(r.status, 200);

  const res = await doing;
  assert.equal(res.code, 0, `stderr: ${res.err}`);
  const json = JSON.parse(res.out);
  assert.equal(json.status, 'answered');
  assert.equal(json.answer, 'Бери B');
  assert.equal(json.questionId, q.id);
});

test('ask.mjs: «без відповіді» = окремий код виходу 3', async () => {
  // це піймає: агент не відрізняє «людина мовчить» від «людина відповіла»
  const doing = runHelper(['--question', 'Ніхто не відповідає', '--wait', '1', '--timeout', '60']);
  const q = await waitPending();
  await fetch(`${base}/api/questions/${q.id}/dismiss`, { method: 'POST' });
  const res = await doing;
  assert.equal(res.code, 3, `stderr: ${res.err}`);
  const json = JSON.parse(res.out);
  assert.equal(json.status, 'no_answer');
  assert.ok(['expired', 'dismissed', 'cancelled'].includes(json.reason), `reason=${json.reason}`);
});

test('ask.mjs: недоступний сервер = код 2 і зрозуміла помилка', async () => {
  // це піймає: агент чекає невідомо скільки через мертвий автоматор
  const res = await runHelper(['--question', 'тест'], { AUTOMATOR_URL: 'http://127.0.0.1:1/' });
  assert.equal(res.code, 2);
  assert.match(res.out, /Не вдалося створити питання/);
});

test('ask.mjs: порожнє питання = код 2', async () => {
  const res = await runHelper(['--question', '   ']);
  assert.equal(res.code, 2);
  assert.match(res.out, /Порожнє питання/);
});
