// Steering і рівень мислення.
// Тут три різні речі, і кожна ловить свій конкретний регрес:
// 1) рівні мислення перетворюються на правильні аргументи/змінні для кожного CLI;
// 2) pi в rpc-режимі приймає підказку в ЖИВИЙ процес (заглушка `pi --mode rpc`);
// 3) для агентів без живого протоколу підказка чекає в черзі і забирається scripts/steer.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const steerScript = path.join(appDir, 'scripts', 'steer.mjs');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-steer-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb, setSetting } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const store = await import('../src/store.js');
const steer = await import('../src/steer.js');
const { runner, steerInjectors } = await import('../src/runner.js');
const { PiAgentProvider } = await import('../src/providers/pi.js');
const { buildCursorArgs, cursorThinking } = await import('../src/providers/cursor.js');
const { buildCodexArgs, codexThinking } = await import('../src/providers/codex.js');
const { claudeThinking } = await import('../src/providers/claude.js');

const express = (await import('express')).default;
const app = express();
app.use(express.json());
app.use('/api', (await import('../src/api.js')).createApi());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 4000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('тайм-аут очікування умови');
    await sleep(30);
  }
}

// --- 1. рівні мислення: кожен CLI отримує СВОЙ запис, а не абстрактний прапорець ---

test('pi: --thinking потрапляє в аргументи, rpc не чіпає промпт в аргументах', () => {
  // це піймає: рівень мислення взагалі не передається (або ламає rpc-протокол)
  const p = new PiAgentProvider();
  const json = p.buildCommand('текст промпту', '--model sonnet', null, { mode: 'json', thinkingLevel: 'xhigh' });
  assert.ok(json.args.includes('--thinking'), 'має бути прапорець --thinking');
  assert.equal(json.args[json.args.indexOf('--thinking') + 1], 'xhigh');
  assert.ok(json.args.includes('--mode'), 'має бути --mode');
  assert.equal(json.args[json.args.indexOf('--mode') + 1], 'json');

  const rpc = p.buildCommand('текст промпту', '', null, { mode: 'rpc', thinkingLevel: 'high' });
  assert.equal(rpc.args[rpc.args.indexOf('--mode') + 1], 'rpc');
  assert.ok(!rpc.args.includes('--'), 'у rpc промпт не йде через -- (його надсилають командою prompt)');
  assert.ok(!rpc.args.some((a) => String(a).includes('текст промпту')), 'промпт у rpc — лише в stdin');

  const auto = p.buildCommand('p', '', null, { mode: 'json', thinkingLevel: 'auto' });
  assert.ok(!auto.args.includes('--thinking'), 'auto = не втручаємось у дефолт агента');
});

test('codex: reasoning effort = -c model_reasoning_effort=…', () => {
  // це піймає:effort для codex не застосовується
  const patch = codexThinking('high');
  assert.deepEqual(patch.args, ['-c', 'model_reasoning_effort=high']);
  const args = buildCodexArgs('зроби X', '--sandbox read-only', { thinking: patch });
  assert.ok(args.includes('-c') && args.includes('model_reasoning_effort=high'));
  assert.ok(args.indexOf('model_reasoning_effort=high') < args.indexOf('зроби X'), '-c має бути ДО промпту');
  // рівня, якого codex не має, не існує в протоколі → зводимо до сусіднього, а не вигадуємо
  assert.deepEqual(codexThinking('max').args, ['-c', 'model_reasoning_effort=high']);
});

test('cursor: effort записується в назву моделі, бо іншого способу CLI не має', () => {
  // це піймає:-effort не застосовується або псує --model
  const effort = cursorThinking('high').effort;
  const args = buildCursorArgs('завдання', '--model gpt-5', { thinking: { effort } });
  const i = args.indexOf('--model');
  assert.equal(args[i + 1], 'gpt-5[effort=high]', 'бракет-синтаксис з agent --help');
  // вже параметризована назва не чіпається (інакше вийде 'x[effort=a][effort=b]')
  const twice = buildCursorArgs('завдання', '--model claude-opus-4-8[context=1m]', { thinking: { effort } });
  assert.equal(twice[twice.indexOf('--model') + 1], 'claude-opus-4-8[context=1m]');
  // без --model додати effort нікуди — не вигадуємо аргумент
  assert.deepEqual(buildCursorArgs('завдання', [], { thinking: { effort } }).includes('--model'), false);
});

test('claude: бюджет міркувань через MAX_THINKING_TOKENS (без вигаданого прапорця)', () => {
  // це піймає: намагаємось передати unsupported-прапорець
  assert.equal(claudeThinking('medium').env.MAX_THINKING_TOKENS, '8192');
  assert.equal(claudeThinking('off').env.MAX_THINKING_TOKENS, '0');
});

// --- 2. pi rpc: підказка летить у живий процес ---

const STUB = `
import fs from 'node:fs';
const steerFile = process.env.STUB_STEER_FILE;
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === 'prompt') {
      emit({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
      emit({ type: 'agent_start' });
      setTimeout(() => {
        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'зроблено' }], stopReason: 'stop' } });
        emit({ type: 'agent_settled' });
      }, 1200);
    } else if (cmd.type === 'steer') {
      fs.appendFileSync(steerFile, cmd.message + '\\n');
      emit({ type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } });
      emit({ type: 'queue_update', steering: [cmd.message], followUp: [] });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;
const stubPath = path.join(dataDir, 'pi-rpc-stub.mjs');
fs.writeFileSync(stubPath, STUB);
const steerFile = path.join(dataDir, 'stub-got-steer.txt');

test('pi rpc: живий прогон приймає підказку (agent_settled → вихід)', async () => {
  // це піймає: steering не доходить до агента, або прогон вісить (rpc-процес сам не завершується)
  setSetting('pi_node', process.execPath);
  setSetting('pi_cli', stubPath);
  const prev = process.env.STUB_STEER_FILE;
  process.env.STUB_STEER_FILE = steerFile;
  try { fs.rmSync(steerFile, { force: true }); } catch { /* немає — і добре */ }

  const provider = new PiAgentProvider();
  const logs = [];
  let inject = null;
  const done = provider.run({
    prompt: 'зроби X',
    cwd: dataDir,
    timeoutMs: 20000,
    task: { pi_args: '', run_mode: 'rpc', thinking_level: 'high' },
    onLog: (level, message) => logs.push(`${level}: ${message}`),
    onEvent: () => {},
    attachSteer: (fn) => { inject = fn; },
  });

  await waitFor(() => inject, 5000);
  assert.equal(inject('Ліворуч, не праворуч'), true, 'ін’єктор повинен прийняти підказку');

  const res = await done;
  assert.equal(res.status, 'success', logs.join('\n'));
  assert.equal(res.finalMessage, 'зроблено', 'фінальний текст читається з rpc-подій');
  const got = fs.existsSync(steerFile) ? fs.readFileSync(steerFile, 'utf8') : '';
  assert.ok(got.includes('Ліворуч, не праворуч'), `агент не отримав підказку. Логи:\n${logs.join('\n')}`);
  assert.ok(logs.some((l) => l.includes('Підказку прийнято агентом')), 'відповідь steer від pi повинна бути видно в лозі');
  if (prev === undefined) delete process.env.STUB_STEER_FILE; else process.env.STUB_STEER_FILE = prev;
});

// --- 3. черга підказок для агентів без живого протоколу ---

test('черга: підказка без ін’єктора чекає і забирається рівно один раз', async () => {
  // це піймає: підказку гублять, або агент читає те саме двічі
  const task = store.createTask({ name: 'steer-queue', provider: 'shell', prompt: 'p', workdirs: [dataDir], interval_ms: 3600000, timeout_sec: 60, shell_command: 'echo ok' });
  const runId = store.createRun(task.id, 'manual');
  try {
    const send = await fetch(`${base}/api/runs/${runId}/steer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Не чіпай міграції' }),
    });
    assert.equal(send.status, 200);
    const sent = await send.json();
    assert.equal(sent.mode, 'queue', 'без живого ін’єктора — режим черги');

    const list = await (await fetch(`${base}/api/runs/${runId}/steer`)).json();
    assert.equal(list.messages.length, 1);
    assert.equal(list.messages[0].status, 'pending');

    const first = steer.takePendingSteer(runId);
    assert.equal(first.length, 1);
    assert.equal(steer.takePendingSteer(runId).length, 0, 'повторний take не повинен віддавати те саме');
    assert.equal(steer.listSteer({ runId })[0].status, 'delivered');
  } finally {
    store.finalizeRun(runId, { status: 'success', finished_at: new Date().toISOString(), duration_ms: 1 });
    store.deleteTask(task.id);
  }
});

test('завершений прогон не приймає підказок; незакриті стають missed', async () => {
  // це піймає: «успішний steering», якого насправді не було
  const task = store.createTask({ name: 'steer-done', provider: 'shell', prompt: 'p', workdirs: [dataDir], interval_ms: 3600000, timeout_sec: 60, shell_command: 'echo ok' });
  const runId = store.createRun(task.id, 'manual');
  steer.createSteer({ runId, taskId: task.id, text: 'запізно' });
  store.finalizeRun(runId, { status: 'success', finished_at: new Date().toISOString(), duration_ms: 1 });

  const send = await fetch(`${base}/api/runs/${runId}/steer`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'ще підказка' }),
  });
  assert.equal(send.status, 409, 'прогон уже завершений — не робимо вигляд, що втрутилися');

  assert.equal(steer.sealSteer(runId), 1);
  assert.equal(steer.listSteer({ runId })[0].status, 'missed');
  assert.equal(steer.steerSummary(runId).missed, 1);
  store.deleteTask(task.id);
});

test('steer: завелика підказка (>8000 символів) → 400 і в БД нічого', async () => {
  // це піймає регресію F5: інʼєкція в stdin відбувалась ДО валідації createSteer (він кидає на >8000).
  // Fake-інʼєктор у steerInjectors робить тест чутливим до ПОРЯДКУ: на >8000 інʼєктор не викликається зовсім.
  const task = store.createTask({ name: 'steer-big', provider: 'shell', prompt: 'p', workdirs: [dataDir], interval_ms: 3600000, timeout_sec: 60, shell_command: 'echo ok' });
  const runId = store.createRun(task.id, 'manual');
  let injected = 0;
  steerInjectors.set(runId, () => { injected++; return true; });
  try {
    const res = await fetch(`${base}/api/runs/${runId}/steer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'х'.repeat(8001) }),
    });
    assert.equal(res.status, 400, 'ліміт 8000 мусить відкидатись ДО запису/інʼєкції');
    assert.equal(injected, 0, 'інʼєктор живого прогону не має отримувати невалідну підказку');
    assert.equal(steer.listSteer({ runId }).length, 0, 'у базі не має лишатись напівзаписів');

    // Контроль: валідна підказка при живому інʼєкторі йде в native-режимі.
    const ok = await fetch(`${base}/api/runs/${runId}/steer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'ок' }),
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).mode, 'native', 'інʼєктор є → native');
    assert.equal(injected, 1);
  } finally {
    steerInjectors.delete(runId);
    store.finalizeRun(runId, { status: 'success', finished_at: new Date().toISOString(), duration_ms: 1 });
    store.deleteTask(task.id);
  }
});

// --- 4. хелпер scripts/steer.mjs (шлях агента) ---

function runHelper(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [steerScript, ...args], { env: { ...process.env, AUTOMATOR_URL: base, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    child.on('error', reject);
  });
}

test('steer.mjs: забирає підказку і мовчить вдруге', async () => {
  // це піймає: хелпер не бачить чергу або з'їдає підказку двічі
  const task = store.createTask({ name: 'steer-helper', provider: 'shell', prompt: 'p', workdirs: [dataDir], interval_ms: 3600000, timeout_sec: 60, shell_command: 'echo ok' });
  const runId = store.createRun(task.id, 'manual');
  try {
    steer.createSteer({ runId, taskId: task.id, text: 'Тільки read-only, без записів' });
    const first = await runHelper(['--check'], { AUTOMATOR_RUN_ID: String(runId) });
    assert.equal(first.code, 0, `stderr: ${first.err}`);
    const json = JSON.parse(first.out);
    assert.equal(json.messages.length, 1);
    assert.equal(json.messages[0].text, 'Тільки read-only, без записів');

    const second = await runHelper(['--check'], { AUTOMATOR_RUN_ID: String(runId) });
    assert.equal(second.code, 0);
    assert.deepEqual(JSON.parse(second.out).messages, [], 'черга вже порожня');
  } finally {
    store.finalizeRun(runId, { status: 'success', finished_at: new Date().toISOString(), duration_ms: 1 });
    store.deleteTask(task.id);
  }
});

test('steer.mjs: порожня черга — це успіх, а не помилка', async () => {
  // це піймає: агент кидає роботу, бо «порожня черга» повернула ненульовий код
  const task = store.createTask({ name: 'steer-empty', provider: 'shell', prompt: 'p', workdirs: [dataDir], interval_ms: 3600000, timeout_sec: 60, shell_command: 'echo ok' });
  const runId = store.createRun(task.id, 'manual');
  try {
    const res = await runHelper(['--wait', '2'], { AUTOMATOR_RUN_ID: String(runId) });
    assert.equal(res.code, 0, `stderr: ${res.err}`);
    assert.deepEqual(JSON.parse(res.out).messages, []);
  } finally {
    store.finalizeRun(runId, { status: 'success', finished_at: new Date().toISOString(), duration_ms: 1 });
    store.deleteTask(task.id);
  }
});

test('steer.mjs поза прогоном = зрозуміла помилка (код 2)', async () => {
  // це піймає: без AUTOMATOR_RUN_ID хелпер мовчки чекає вічно
  const res = await runHelper(['--check'], { AUTOMATOR_RUN_ID: '' });
  assert.equal(res.code, 2);
  assert.match(res.out, /AUTOMATOR_RUN_ID/);
});

// --- 5. промпт містить інструкцію steering (інакше агент чергу не перевіряє) ---

test('промпт задачі каже агенту перевіряти steering-чергу', () => {
  // це піймає: інструкція зникла — підказки лежать непрочитаними
  const task = { name: 't', prompt: 'роби', memory: '', session_log: '', session_log_enabled: 0, provider: 'pi' };
  const p = runner.buildPrompt(task, { cwd: dataDir, extraDirs: [], trigger: 'manual' });
  assert.match(p, /## Поправки від людини під час роботи \(steering\)/);
  assert.match(p, /steer\.mjs/);
});
