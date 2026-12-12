#!/usr/bin/env node
// Код-ревью хмарним Cursor Agent CLI (`agent -p --output-format stream-json --trust`).
//
// Навіщо окремий скрипт: агенту в прогоні треба отримати РЕВ'Ю іншою моделлю, не своєю.
// Величезний промпт в аргументах cmd.exe — класична ламанка (лапки, &, ^, переноси),
// тому промпт читається з ФАЙЛА, а не з командного рядка.
//
//   node "<автоматор>/scripts/cursor-review.mjs" --cwd "E:\\...\\worktrees\\PROJ-1234" \
//        --prompt-file "E:\\...\\review-prompt.md" [--out review.md] [--bin <шлях>] \
//        [--agent-args "--model gpt-5"] [--timeout 900]
//
// Бінарій: --bin → AUTOMATOR_CURSOR_BIN → Налаштування автоматора (GET /api/settings,
// якщо стоїть AUTOMATOR_URL) → «cursor-agent».
//
// ЗАХИСТ: без --allow-main скрипт відмовляється працювати в основному checkout —
// ревью і правки мають жити в worktree з ім'ям задачі (worktrees/<TASK-ID>).
//
// Коди виходу: 0 = ревью отримано, 1 = агент не відповів/тайм-аут/помилка запуску, 2 = misuse.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_SEC = 900;
const isWin = process.platform === 'win32';

function parseArgs(argv) {
  const a = { cwd: process.cwd(), promptFile: '', prompt: '', instruction: '', out: '', bin: '', agentArgs: '', timeout: DEFAULT_TIMEOUT_SEC, allowMain: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--cwd') a.cwd = String(argv[++i] ?? '');
    else if (k === '--prompt-file') a.promptFile = String(argv[++i] ?? '');
    else if (k === '--prompt') a.prompt = String(argv[++i] ?? '');
    else if (k === '--instruction') a.instruction = String(argv[++i] ?? '');
    else if (k === '--out') a.out = String(argv[++i] ?? '');
    else if (k === '--bin') a.bin = String(argv[++i] ?? '');
    else if (k === '--agent-args') a.agentArgs = String(argv[++i] ?? '');
    else if (k === '--timeout') a.timeout = Math.max(10, Number(argv[++i]) || DEFAULT_TIMEOUT_SEC);
    else if (k === '--allow-main') a.allowMain = true;
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

export function splitArgs(s) {
  // простий shell-like поділ: лапки тримаємо одним шматком (потрібно для --model "x[effort=high]")
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(s || '')))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// Аргумент-інструкція для агента: ОДИН рядок із шляхом до файла промпта (+ бажано формату).
// Багатостроковий текст у cmd.exe ламається (перенесення = окрема команда), тому в аргумент
// іде лише посилання на файл, а сам промпт агент читає сам.
export function reviewDirective(promptFilePath, instruction) {
  const oneLine = (s) => String(s ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
  const base = `Прочитай файл промпта: ${oneLine(promptFilePath)}`;
  const inst = oneLine(instruction);
  return inst ? `${base} ${inst}` : base;
}

// Аргументи cursor-agent — та сама форма, що в провайдера (src/providers/cursor.js).
// Тест перевіряє, що вони не роз'їжджаються.
export function buildReviewArgs(promptText, extraArgs = []) {
  const args = ['-p', '--output-format', 'stream-json', '--trust', ...extraArgs];
  if (promptText) args.push('--', promptText);
  return args;
}

// stream-json → текст ревью. Те, що не «текст» (інструменти, usage), ігноруємо.
export function collectReviewText(line) {
  let evt;
  try {
    evt = JSON.parse(line);
  } catch {
    return '';
  }
  if (!evt || typeof evt !== 'object') return '';
  const t = String(evt.type || '');
  const fromContent = (c) => {
    if (typeof c === 'string') return c;
    if (!Array.isArray(c)) return '';
    return c.filter((b) => b && b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
  };
  if (t === 'assistant' || t === 'message') return fromContent(evt.message?.content ?? evt.content);
  if (t === 'text') return fromContent(evt.content) || String(evt.text ?? '');
  if (t === 'result' || t === 'response' || t === 'done') {
    return typeof evt.result === 'string' ? evt.result : fromContent(evt.content) || String(evt.text ?? '');
  }
  return '';
}

// cmd.exe з'їдає & | ^ < > ( ) і лапки — аргументи для нього екрануємо окремо.
export function quoteCmdArg(arg) {
  const s = String(arg);
  if (/^[\w.:\\/=@+-]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

// Вирішує, ЧИМ запускати: .cmd/.bat без shell'у Node не запускає (EINVAL на Windows).
// Тому: поруч із agent.cmd шукаємо agent.exe; якщо його немає — йдемо через cmd.exe /c.
export function resolveSpawn(bin, argv) {
  if (isWin && /\.(cmd|bat)$/i.test(bin)) {
    const exe = bin.replace(/\.(cmd|bat)$/i, '.exe');
    if (fs.existsSync(exe)) return { cmd: exe, args: argv };
    // .cmd/.bat без shell'у Node не стартує — йдемо через cmd.exe; сам шлях беремо в лапки
    // (інакше шлях із пробілами поріжеться), аргументи екрануємо quoteCmdArg.
    return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', `"${bin}"`, ...argv.map(quoteCmdArg)] };
  }
  return { cmd: bin, args: argv };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (isWin) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { child.kill('SIGKILL'); } catch { /* уже мертвий */ }
  }
}

async function resolveBinary(args) {
  if (args.bin) return args.bin;
  if (process.env.AUTOMATOR_CURSOR_BIN) return process.env.AUTOMATOR_CURSOR_BIN;
  const url = process.env.AUTOMATOR_URL;
  if (url) {
    try {
      const res = await fetch(`${String(url).replace(/\/+$/, '')}/api/settings`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const j = await res.json();
        const b = j?.binaries?.cursor || j?.settings?.binaries?.cursor;
        if (b) return b;
      }
    } catch { /* сервер не відповідає — падаємо на дефолт */ }
  }
  return 'cursor-agent';
}

// Робочі каталоги агента лежать у worktrees/<TASK-ID>; основний checkout — усе решта.
export function looksLikeMainCheckout(cwd) {
  const p = path.resolve(cwd).split(path.sep).join('/').toLowerCase();
  return !p.includes('/worktrees/');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: cursor-review.mjs --cwd <worktree> --prompt-file <file> [--out <file>] [--bin <path>] [--agent-args "..."] [--timeout sec] [--allow-main]');
    return 0;
  }
  let promptText = '';
  let effectivePromptFile = '';
  if (args.promptFile) {
    const p = path.resolve(args.promptFile);
    if (!fs.existsSync(p)) {
      console.error(`Немає файла промпта: ${p}`);
      return 2;
    }
    promptText = fs.readFileSync(p, 'utf8').trim();
    effectivePromptFile = p;
  } else {
    promptText = String(args.prompt || '').trim();
    if (promptText) {
      // Інлайн-промпт теж лягає у файл: той самий cmd.exe-проблем, і агент читає його з файла.
      const dir = path.join(os.tmpdir(), 'prompts');
      fs.mkdirSync(dir, { recursive: true });
      effectivePromptFile = path.join(dir, `cursor-review-${Date.now()}-${process.pid}.md`);
      fs.writeFileSync(effectivePromptFile, promptText + '\n', 'utf8');
    }
  }
  if (!promptText) {
    console.error('Порожній промпт ревью — дай --prompt-file (файл) або --prompt.');
    return 2;
  }
  if (!fs.existsSync(args.cwd) || !fs.statSync(args.cwd).isDirectory()) {
    console.error(`Каталогу немає: ${args.cwd}`);
    return 2;
  }
  if (!args.allowMain && looksLikeMainCheckout(args.cwd)) {
    console.error(`Рев'ю лише в worktree з ім'ям задачі (шлях worktrees/<TASK-ID>), не в основному checkout: ${args.cwd}`);
    console.error('Якщо це свідомо інший каталог — додай --allow-main.');
    return 2;
  }

  const bin = await resolveBinary(args);
  const directive = reviewDirective(effectivePromptFile, args.instruction);
  const { cmd, args: quoted } = resolveSpawn(bin, buildReviewArgs(directive, splitArgs(args.agentArgs)));
  // Живий spawn: cmd.exe /s з'їдає зовнішні лапки command, тому для spawn знімаємо лапки
  // з bin і аргументів — Node сам екранує те, що потребує (пробіли → лапки, & усередині лапок).
  const spawnArgs = cmd === 'cmd.exe'
    ? ['/d', '/s', '/c', ...quoted.slice(3).map((a) => a.replace(/^"(.*)"$/s, '$1'))]
    : quoted;
  const child = spawn(cmd, spawnArgs, { cwd: path.resolve(args.cwd), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: isWin });

  let err = '';
  let text = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, args.timeout * 1000);

  let pending = '';
  child.stdout.on('data', (c) => {
    pending += String(c);
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    for (const l of lines) {
      const t = collectReviewText(l);
      if (t) text += (text ? '\n' : '') + t;
    }
  });
  child.stderr.on('data', (c) => { err += String(c); });

  const code = await new Promise((resolve) => {
    child.on('close', (c) => resolve(c));
    child.on('error', (e) => {
      err += String(e?.message || e);
      resolve(-1);
    });
  });
  clearTimeout(timer);
  if (pending.trim()) {
    const t = collectReviewText(pending);
    if (t) text += (text ? '\n' : '') + t;
  }
  text = text.trim();

  const ok = !timedOut && code === 0 && !!text;
  if (text) {
    if (args.out) {
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(path.resolve(args.out), text + '\n');
    }
    console.log(text);
  } else {
    console.log(`Cursor-agent не дав тексту (exit=${code})`);
  }
  if (err.trim()) console.error(`stderr: ${err.trim().slice(0, 600)}`);
  console.error(`CURSOR_REVIEW ${ok ? 'ok' : 'fail'} bin=${bin} exit=${code} timedOut=${timedOut} chars=${text.length}`);
  return ok ? 0 : 1;
}

const selfPath = fileURLToPath(import.meta.url);
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(selfPath);
if (invokedDirectly) {
  main().then((c) => process.exit(c)).catch((e) => {
    console.error(`CURSOR_REVIEW fail: ${e?.message || e}`);
    process.exit(1);
  });
}
