// Хелпер код-ревью для агента: scripts/cursor-review.mjs.
// Живий cursor-agent тут не запускається (це хмара й логін), але запускається ПІДСТАВНИЙ
// .cmd-бінарій — і це перевіряє головне: форму аргументів, Windows-шлях через cmd.exe й те,
// що довгий багатостроковий промпт доходить до агента (через файл, не через аргумент).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-rev-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';
const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const script = path.join(appDir, 'scripts', 'cursor-review.mjs');
const { buildReviewArgs, collectReviewText, quoteCmdArg, looksLikeMainCheckout, resolveSpawn, reviewDirective } = await import('../scripts/cursor-review.mjs');
const { buildCursorArgs } = await import('../src/providers/cursor.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-review-'));
const worktree = path.join(tmp, 'worktrees', 'PROJ-9999');
fs.mkdirSync(worktree, { recursive: true });
const isWinLike = process.platform === 'win32';

function run(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...(opts.env || {}) } });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.on('error', reject);
  });
}

// підставний «cursor-agent»: stream-json + звіт про те, що саме йому передали
const FAKE = `
const args = process.argv.slice(2);
console.log(JSON.stringify({ type: 'system', hint: 'це не текст — його ігноруємо' }));
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: "РЕВ'Ю:MARK-1" }, { type: 'tool_use', name: 'read' }] } }));
console.log(JSON.stringify({ type: 'result', result: 'ARGC=' + args.length + ' FILE=' + (args.some((a) => a.includes('prompts')) ? 'YES' : 'NO') + ' INSTR=' + (args.join(' ').includes('ВИСНОВОК') ? 'YES' : 'NO') + ' TRUST=' + (args.includes('--trust') ? 'YES' : 'NO') }));
`;
fs.writeFileSync(path.join(tmp, 'fake-cursor.mjs'), FAKE);
const fakeBin = isWinLike
  ? path.join(tmp, 'fake-cursor.cmd')
  : path.join(tmp, 'fake-cursor.sh');
if (isWinLike) {
  fs.writeFileSync(fakeBin, '@echo off\r\nnode "%~dp0fake-cursor.mjs" %*\r\n');
} else {
  fs.writeFileSync(fakeBin, `#!/bin/sh\nexec node "${path.join(tmp, 'fake-cursor.mjs')}" "$@"\n`);
  fs.chmodSync(fakeBin, 0o755);
}

function promptFile(name) {
  const p = path.join(tmp, 'prompts', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
}

test('cursor-review: аргументи збігаються з провайдером cursor', () => {
  const mine = buildReviewArgs('перевір код', ['--model', 'gpt-5']);
  const provider = buildCursorArgs('перевір код', ['--model', 'gpt-5']);
  assert.deepEqual(mine, provider);
  assert.deepEqual(mine.slice(0, 4), ['-p', '--output-format', 'stream-json', '--trust']);
});

test('cursor-review: в аргумент йде один рядок із шляхом до файла промпта', () => {
  // це піймає «багатостроковий промпт у cmd.exe»: перенесення рядка = окрема команда,
  // агент отримував уривок, а решта летіло як смішні помилки shell
  const d = reviewDirective(path.join(tmp, 'prompts', 'p.md'), 'Давай ВИСНОВОК списком.');
  assert.doesNotMatch(d, /[\r\n]/, 'в аргументі не може бути перенесення рядка');
  assert.ok(d.includes(path.join(tmp, 'prompts', 'p.md')), 'шлях до файла промпта вказаний');
  assert.match(d, /ВИСНОВОК/, 'інструкцію одним рядком додаємо');
});

test('cursor-review: з text-подій беремо текст, службові події ігноруємо', () => {
  assert.equal(collectReviewText(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'рядок 1' }, { type: 'tool_use', name: 'read' }] } })), 'рядок 1');
  assert.equal(collectReviewText(JSON.stringify({ type: 'result', result: 'висновок' })), 'висновок');
  assert.equal(collectReviewText(JSON.stringify({ type: 'usage', usage: {} })), '');
  assert.equal(collectReviewText('не json'), '');
});

test('cursor-review: .cmd на Windows іде через cmd.exe, лапки та & екрануються', () => {
  assert.equal(quoteCmdArg('C:\\Users\\user\\AppData\\Local\\cursor-agent\\agent.cmd'), 'C:\\Users\\user\\AppData\\Local\\cursor-agent\\agent.cmd');
  assert.equal(quoteCmdArg('a & b'), '"a & b"');
  assert.equal(quoteCmdArg('казка "x"'), '"казка ""x"""');
  if (isWinLike) {
    assert.deepEqual(resolveSpawn('tool.cmd', ['x & y']), { cmd: 'cmd.exe', args: ['/d', '/s', '/c', '"tool.cmd"', '"x & y"'] });
    assert.equal(resolveSpawn('tool.exe', ['x']).cmd, 'tool.exe', '.exe не потребує cmd.exe');
  } else {
    assert.deepEqual(resolveSpawn('tool.cmd', ['x']), { cmd: 'tool.cmd', args: ['x'] });
  }
});

test('cursor-review: основний checkout під забороною', async () => {
  assert.equal(looksLikeMainCheckout(path.join('E:', 'Software', 'Work', 'myproject', 'service')), true);
  assert.equal(looksLikeMainCheckout(path.join('E:', 'Software', 'Work', 'myproject', 'worktrees', 'PROJ-1234', 'service')), false);

  const pf = promptFile('main.md');
  fs.writeFileSync(pf, 'Зроби ревью & скажи висновок');
  const mainCheckout = path.join(tmp, 'service');
  fs.mkdirSync(mainCheckout, { recursive: true });

  const denied = await run(['--cwd', mainCheckout, '--prompt-file', pf, '--bin', fakeBin]);
  assert.equal(denied.code, 2);
  assert.match(denied.err, /worktrees/);

  const allowed = await run(['--cwd', mainCheckout, '--prompt-file', pf, '--bin', fakeBin, '--allow-main']);
  assert.equal(allowed.code, 0, allowed.err);
});

test('cursor-review: живий запуск підставного бінарія — промпт і аргументи доходять цілими', async () => {
  const pf = promptFile('long.md');
  fs.writeFileSync(pf, '# Ревю\nЗроби ревью & скажи висновок\na b тут один аргумент\n' + 'x'.repeat(4000));
  const outFile = path.join(tmp, 'review.md');

  const r = await run(['--cwd', worktree, '--prompt-file', pf, '--instruction', 'Формат: ВИСНОВОК списком.', '--bin', fakeBin, '--out', outFile]);
  assert.equal(r.code, 0, `stderr: ${r.err}\nstdout: ${r.out}`);
  assert.match(r.out, /РЕВ'Ю:MARK-1/);
  assert.match(r.out, /ARGC=6/, 'аргументів рівно стільки, скільки має бути —	cmd не порізав промпт');
  assert.match(r.out, /FILE=YES/, 'агент отримав шлях до файла промпта');
  assert.match(r.out, /INSTR=YES/, '--instruction доходить');
  assert.match(r.out, /TRUST=YES/);
  assert.ok(fs.existsSync(outFile), '--out пише ревью у файл (далі в звіт задачі)');
  assert.match(fs.readFileSync(outFile, 'utf8'), /MARK-1/);
  assert.match(r.err, /CURSOR_REVIEW ok/);
});

test('cursor-review: --prompt теж пише у файл; порожній промпт і битий шлях = 2', async () => {
  const inline = await run(['--cwd', worktree, '--prompt', 'review me & co', '--bin', fakeBin]);
  assert.equal(inline.code, 0, inline.err);
  assert.match(inline.out, /FILE=YES|ARGC=6/);

  const empty = promptFile('empty.md');
  fs.writeFileSync(empty, '   \n');
  const noPrompt = await run(['--cwd', worktree, '--prompt-file', empty, '--bin', fakeBin]);
  assert.equal(noPrompt.code, 2);
  assert.match(noPrompt.err, /Порожній промпт/);

  const missing = await run(['--cwd', worktree, '--prompt-file', path.join(tmp, 'немає.md'), '--bin', fakeBin]);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /Немає файла промпта/);
});

test('cursor-review: бінарій береться з Налаштувань автоматора (AUTOMATOR_URL)', async () => {
  // це піймає: агент кличе `cursor-agent`, якого в PATH немає, і ревью «просто не працює»
  const express = (await import('express')).default;
  const app = express();
  app.get('/api/settings', (req, res) => res.json({ binaries: { cursor: fakeBin } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const pf = promptFile('via-settings.md');
    fs.writeFileSync(pf, 'review via settings bin');
    const r = await run(['--cwd', worktree, '--prompt-file', pf], {
      env: { AUTOMATOR_URL: `http://127.0.0.1:${server.address().port}`, AUTOMATOR_CURSOR_BIN: '' },
    });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /CURSOR_REVIEW ok/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
