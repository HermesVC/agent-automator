// Дефолтний агент через змінну оточення: AUTOMATOR_DEFAULT_PROVIDER.
// Очікування з README: без env — локальний pi; значення з списку відомих агентів переводить
// усі нові задачі на нього; сміття — повертає pi.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readConfig(env) {
  const code = `const m = await import(${JSON.stringify(pathToFileURL(path.join(appDir, 'src', 'config.js')).href)});
console.log(m.config.defaultProvider);`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: appDir,
    env: { ...process.env, AUTOMATOR_DATA: appDir, ...env },
    encoding: 'utf8',
  }).trim();
}

test('без AUTOMATOR_DEFAULT_PROVIDER дефолт — pi', () => {
  // це піймає: дефолт раптом стає хмарним агентом і платить за токени
  const env = { ...process.env };
  delete env.AUTOMATOR_DEFAULT_PROVIDER;
  assert.equal(readConfig(env), 'pi');
});

test('AUTOMATOR_DEFAULT_PROVIDER=claude → дефолт claude', () => {
  // це піймає: env не застосовується і доводиться міняти кожну задачу
  assert.equal(readConfig({ AUTOMATOR_DEFAULT_PROVIDER: 'claude' }), 'claude');
  assert.equal(readConfig({ AUTOMATOR_DEFAULT_PROVIDER: 'cursor' }), 'cursor');
  assert.equal(readConfig({ AUTOMATOR_DEFAULT_PROVIDER: 'codex' }), 'codex');
  assert.equal(readConfig({ AUTOMATOR_DEFAULT_PROVIDER: 'shell' }), 'shell');
});

test('невідоме значення не ламає застосунок — повертає pi', () => {
  // це піймає: одруківка в env → «Невідомий провайдер» на кожному прогоні
  assert.equal(readConfig({ AUTOMATOR_DEFAULT_PROVIDER: 'qwen' }), 'pi');
  assert.equal(readConfig({ AUTOMATOR_DEFAULT_PROVIDER: '' }), 'pi');
});

test('нова задача без поля provider бере дефолт', async () => {
  // це піймає: UI надсилає provider='' і задача падає при старті
  const dataDir = (await import('node:os')).tmpdir() + '/automator-def-' + Math.random().toString(16).slice(2);
  process.env.AUTOMATOR_DATA = dataDir;
  process.env.AUTOMATOR_CONSOLE = 'off';
  const { initDb, closeDb } = await import('../src/db.js');
  initDb();
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  app.use('/api', (await import('../src/api.js')).createApi());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'без provider', prompt: 'x', workdirs: [dataDir], intervalMs: 3600000, timeoutSec: 7200 }),
    });
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.task.provider, 'pi');
    assert.equal(body.task.timeout_sec, 7200, '2 години валідні');
  } finally {
    server.close();
    closeDb();
  }
});
