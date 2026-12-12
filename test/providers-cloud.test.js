// Реєстр провайдерів і аргументи хмарних CLI (cursor / codex / claude).
// Очікування з README: дефолтний агент — локальний pi; хмарні CLI доступні як provider;
// кожен викликається у неінтерактивному потоковому режимі.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-p-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const store = await import('../src/store.js');
const { listProviders, getProvider, defaultProviderId, providers } = await import('../src/providers/index.js');
const { splitArgs, resolveCliOutcome, trunc, classifyUnknown } = await import('../src/providers/cli-agent.js');
const { buildClaudeArgs, classifyClaude } = await import('../src/providers/claude.js');
const { buildCodexArgs, classifyCodex } = await import('../src/providers/codex.js');
const { buildCursorArgs, classifyCursor } = await import('../src/providers/cursor.js');

// ---------- реєстр ----------

test('провайдери: pi + три хмарних CLI + shell; дефолт — pi', () => {
  // це піймає: хмарний агент не зареєстрований або дефолт змінився на хмарний
  const ids = listProviders().map((p) => p.id);
  assert.deepEqual(ids, ['pi', 'cursor', 'codex', 'claude', 'shell']);
  assert.equal(defaultProviderId(), 'pi', 'без env дефолт — локальний pi');
  const defs = listProviders().filter((p) => p.default);
  assert.equal(defs.length, 1);
  assert.equal(defs[0].id, 'pi');
  for (const id of ['cursor', 'codex', 'claude']) {
    const p = getProvider(id);
    assert.ok(p, `${id} має бути у реєстрі`);
    assert.equal(typeof p.run, 'function');
    assert.ok(p.description.length > 10, 'опис для UI');
  }
});

test('кожен провайдер має власне налаштування бінарія в UI', async () => {
  // це піймає: CLI не в PATH і його некуда прописати
  const { config } = await import('../src/config.js');
  try {
    store.setSetting('claude_bin', 'C:\\bin\\claude.cmd');
    assert.equal(getProvider('claude').binary(), 'C:\\bin\\claude.cmd');
    store.setSetting('codex_bin', 'C:\\bin\\codex.exe');
    assert.equal(getProvider('codex').binary(), 'C:\\bin\\codex.exe');
    store.setSetting('cursor_bin', 'C:\\Users\\user\\AppData\\Local\\cursor-agent\\agent.cmd');
    assert.equal(getProvider('cursor').binary(), 'C:\\Users\\user\\AppData\\Local\\cursor-agent\\agent.cmd');
  } finally {
    // повертаємо дефолти, щоб решта тестів будувала рядок з 'claude'/'codex'/'agent'
    store.setSetting('claude_bin', config.binaries.claude);
    store.setSetting('codex_bin', config.binaries.codex);
    store.setSetting('cursor_bin', config.binaries.cursor);
  }
});

// ---------- аргументи ----------

test('claude: stream-json + stdin, додаткові аргументи задачі перед промптом', () => {
  // це піймає: інтерактивний режим (claude без -p завис би) і втрату кастомних аргументів
  const p = getProvider('claude');
  const { cmd, args, stdinText } = p.buildCommand('зроби звіт', '--model sonnet');
  assert.equal(cmd, 'claude');
  assert.ok(args.includes('-p'), 'неінтерактивний режим');
  assert.deepEqual(args, ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--permission-mode', 'acceptEdits', '--model', 'sonnet']);
  assert.equal(stdinText, 'зроби звіт', 'промпт зі stdin — без quoting-проблем cmd.exe');
  assert.ok(!args.includes('зроби звіт'), 'промпт не повинен дублюватися в аргументах');
});

test('codex: exec --json (потокові події)', () => {
  // це піймає: codex у інтерактивному TUI-режимі — нічого не розберемо
  const args = buildCodexArgs('зроби звіт', ['--sandbox', 'workspace-write']);
  assert.equal(args[0], 'exec');
  assert.ok(args.includes('--json'));
  assert.deepEqual(args.slice(2, 4), ['--sandbox', 'workspace-write']);
  assert.equal(args[args.length - 1], 'зроби звіт');
  assert.deepEqual(buildCodexArgs(null, []), ['exec', '--json', '-'], 'без текстового промпту — stdin');
});

test('cursor: agent -p stream-json --trust', () => {
  // це піймає: без --trust агент у запиті на дозвіл зависне назавжди
  const args = buildCursorArgs('перевір PR', ['--model', 'bar']);
  assert.deepEqual(args.slice(0, 4), ['-p', '--output-format', 'stream-json', '--trust']);
  assert.ok(args.includes('--model'));
  assert.equal(args[args.length - 1], 'перевір PR');
});

test('splitArgs: кавички зберігають цілий аргумент', () => {
  assert.deepEqual(splitArgs('--model "gpt-5 mini" -c x=1'), ['--model', 'gpt-5 mini', '-c', 'x=1']);
  assert.deepEqual(splitArgs(''), []);
});

// ---------- розбір подій ----------

test('classifyClaude: assistant text / tool_use / result', () => {
  // це піймає: порожній звіт через те, що текст лежить у message.content[]
  assert.deepEqual(classifyClaude({ type: 'assistant', message: { content: [{ type: 'text', text: 'Привіт' }] } }), { kind: 'text', text: 'Привіт' });
  const tool = classifyClaude({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
  assert.equal(tool.kind, 'tool');
  assert.equal(tool.name, 'Bash');
  const res = classifyClaude({ type: 'result', result: 'Готово', usage: { input_tokens: 1 } });
  assert.equal(res.kind, 'final');
  assert.equal(res.text, 'Готово');
  assert.deepEqual(res.usage, { input_tokens: 1 });
  assert.equal(classifyClaude({ type: 'system', subtype: 'init', model: 'x', tools: [] }).kind, 'info');
});

test('classifyCodex: item.completed agent_message → фінал', () => {
  // це піймає: codex дає текст у item.text, а не в evt.text
  assert.deepEqual(classifyCodex({ type: 'item.completed', item: { type: 'agent_message', text: 'Звіт' } }), { kind: 'final', text: 'Звіт' });
  assert.equal(classifyCodex({ type: 'item.completed', item: { type: 'reasoning', text: 'думки' } }).kind, 'thinking');
  assert.equal(classifyCodex({ type: 'turn.completed', usage: { input_tokens: 2 } }).kind, 'usage');
});

test('classifyCursor: result → фінал, tool → інструмент', () => {
  assert.deepEqual(classifyCursor({ type: 'result', result: 'Done' }), { kind: 'final', text: 'Done', usage: null });
  assert.equal(classifyCursor({ type: 'assistant', message: { content: [{ type: 'text', text: 'хелло' }] } }).text, 'хелло');
  assert.equal(classifyCursor({ type: 'tool', name: 'shell', args: { cmd: 'ls' } }).kind, 'tool');
});

test('невідому подію не рахуємо помилкою і не падаємо', () => {
  // це піймає: CLI міняє формат подій — прогон не повинен впасти
  assert.equal(classifyUnknown({ type: 'some_future_event', foo: 1 }), null);
  assert.equal(classifyUnknown(null), null);
  assert.equal(classifyClaude({ type: 'unknown' }), null);
  assert.equal(classifyCodex({ type: 'unknown' }), null);
  assert.equal(classifyCursor({ type: 'unknown' }), null);
});

test('resolveCliOutcome: тайм-аут, spawn-помилка, код, порожній вивід', () => {
  // це піймає: «успіх» при код 1 і при агенті, що нічого не сказав
  assert.equal(resolveCliOutcome({ timedOut: true, code: null, hasText: true, timeoutSec: 60 }).status, 'timeout');
  assert.equal(resolveCliOutcome({ timedOut: false, spawnError: new Error('ENOENT'), code: null, hasText: false, timeoutSec: 60 }).status, 'error');
  assert.equal(resolveCliOutcome({ timedOut: false, code: 1, hasText: true, timeoutSec: 60 }).status, 'error');
  assert.equal(resolveCliOutcome({ timedOut: false, code: 0, hasText: false, timeoutSec: 60 }).status, 'error');
  assert.equal(resolveCliOutcome({ timedOut: false, code: 0, hasText: true, timeoutSec: 60 }).status, 'success');
  assert.match(trunc('1234567890', 4), /символів/);
});

test('порожній робочий каталог → помилка без spawn', async () => {
  // це піймає: spawn у неіснуючому cwd на Windows дає дивну помилку
  const logs = [];
  const res = await getProvider('claude').run({
    prompt: 'x', cwd: path.join(dataDir, 'немає'), timeoutMs: 5000, task: { pi_args: '' },
    onLog: (l, m) => logs.push(`${l}: ${m}`),
  });
  assert.equal(res.status, 'error');
  assert.match(res.errorMessage, /Робочий каталог не існує/);
});
