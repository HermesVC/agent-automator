// Спільна база для хмарних CLI-агентів (cursor / codex / claude).
// Контракт провайдера — той самий, що в providers/base.js. Відмінність від pi-провайдера:
// кожен CLI має свій формат потокових подій і свій спосіб передати промпт.
//
// Обмеження, які варто знати: живі прогони cursor/codex/claude потребують входу в акаунт
// і мережі, тому на машине без них шляхи перевірлені лише юніт-тестами аргументів
// (див. README, таблиця PASS/FAIL/NOT RUN).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getSetting } from '../store.js';
import { killTree } from '../proc.js';
import { spillPrompt, removePromptFile } from '../prompt-file.js';
import { createDeadline } from '../deadline.js';

const isWin = process.platform === 'win32';

// Довгі промпти в аргументі cmd.exe ламаються; до 3000 символів ще безпечно.
export const ARG_PROMPT_BUDGET = 3000;

export function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s || ''))) out.push(m[1] ?? m[2]);
  return out;
}

export function resolveCliOutcome({ timedOut, spawnError, code, hasText, timeoutSec, requireText = true }) {
  if (timedOut) return { status: 'timeout', errorMessage: `Тайм-аут виконання (${timeoutSec} c)` };
  if (spawnError) return { status: 'error', errorMessage: `spawn error: ${spawnError.message}` };
  if (code !== 0) return { status: 'error', errorMessage: `Агент завершився з кодом ${code}` };
  if (requireText && !hasText) return { status: 'error', errorMessage: 'Агент завершився без фінального тексту' };
  return { status: 'success', errorMessage: null };
}

export function trunc(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `… (+${s.length - n} символів)` : s;
}

// Толерантний розбір потокових подій: CLI міняють формат, тому не падаємо на невідомому.
export function classifyUnknown(evt) {
  if (!evt || typeof evt !== 'object') return null;
  const t = String(evt.type || '');
  if (t === 'text' || t === 'assistant' || t === 'message') {
    const text = typeof evt.text === 'string' ? evt.text
      : typeof evt.content === 'string' ? evt.content
      : Array.isArray(evt.content) ? evt.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
      : '';
    return text ? { kind: 'text', text } : null;
  }
  if (t === 'result' || t === 'response') {
    const text = typeof evt.result === 'string' ? evt.result : typeof evt.text === 'string' ? evt.text : '';
    return text ? { kind: 'final', text } : null;
  }
  return null;
}

export class CliAgentProvider {
  constructor({ id, name, description, binarySetting, defaultBinary, buildArgs, classify = classifyUnknown, promptMode = 'arg', needsStdin = false, thinking = null }) {
    this.id = id;
    this.name = name;
    this.description = description;
    this.binarySetting = binarySetting;
    this.defaultBinary = defaultBinary;
    this.buildArgs = buildArgs;   // (promptText|null, cliArgs, helper) => string[]
    this.classify = classify;
    this.promptMode = promptMode; // 'stdin' | 'arg'
    this.needsStdin = needsStdin;
    this.thinking = thinking;     // (level) => {args?, env?} — переклад thinking_level задачі у протокол цього CLI
  }

  binary() {
    return getSetting(this.binarySetting, config.binaries?.[this.id] || this.defaultBinary);
  }

  // Повертає {cmd, args, stdinText|null}. Для режиму 'stdin' промпт НЕ потрапляє в аргументи.
  buildCommand(promptText, cliArgs, helpers = {}) {
    const argPrompt = this.promptMode === 'stdin' ? null : promptText;
    const args = this.buildArgs(argPrompt, splitArgs(cliArgs), helpers);
    return { cmd: this.binary(), args, stdinText: this.promptMode === 'stdin' ? promptText : null };
  }

  async run(ctx) {
    const { prompt, cwd, timeoutMs, onLog, rawFile, task } = ctx;
    const res = { status: 'success', exitCode: null, finalMessage: '', stopReason: null, usage: null, eventsCount: 0, pausedMs: null, errorMessage: null };
    const startedAt = Date.now();

    if (!fs.existsSync(cwd)) {
      res.status = 'error';
      res.errorMessage = `Робочий каталог не існує: ${cwd}`;
      onLog('error', res.errorMessage);
      return res;
    }

    const spilled = spillPrompt(prompt);
    let promptText = prompt;
    let lastMessageFile = null;
    if (this.promptMode !== 'stdin' && prompt.length > ARG_PROMPT_BUDGET && spilled.file) {
      promptText = `Довгий промпт у файлі ${spilled.file}. Прочитай цей файл і виконай його як завдання.`;
      onLog('info', `Промпт ${prompt.length} символів → передаємо через файл ${spilled.file}`);
    }

    const tmpDir = path.join(config.dataDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    lastMessageFile = path.join(tmpDir, `last-${this.id}-${Date.now()}-${process.pid}.txt`);

    const thinkingPatch = this.thinking ? this.thinking(task?.thinking_level) : null;
    const { cmd, args, stdinText } = this.buildCommand(promptText, String(task?.pi_args || ''), { lastMessageFile, thinking: thinkingPatch });
    const env = { ...process.env, ...(ctx.env || {}), ...(ctx.askEnv || {}), ...(thinkingPatch?.env || {}) };

    onLog('info', `Запуск ${this.name}: ${cmd} ${args.slice(0, 8).join(' ')} … (cwd=${cwd}, timeout=${Math.round(timeoutMs / 1000)}s)`);
    onLog('debug', `Повний рядок: ${JSON.stringify([cmd, ...args.slice(0, -1)])}${stdinText ? ' <prompt зі stdin>' : ''}`);

    try {
      await new Promise((resolve) => {
        let child;
        try {
          child = spawn(cmd, args, { cwd, stdio: [stdinText ? 'pipe' : 'ignore', 'pipe', 'pipe'], env, windowsHide: isWin });
          ctx.onChild?.(child);
        } catch (e) {
          res.status = 'error';
          res.errorMessage = `Помилка spawn ${this.name}: ${e.message}`;
          onLog('error', res.errorMessage);
          resolve();
          return;
        }
        if (stdinText) {
          child.stdin.on('error', (e) => onLog('warn', `stdin: ${e.message}`));
          child.stdin.end(stdinText, 'utf8');
        }

        let timedOut = false;
        let spawnError = null;
        let lastText = '';
        let finalText = null;
        let usage = null;
        let stdoutBuf = Buffer.alloc(0);

        const deadline = createDeadline({
          timeoutMs,
          checkMs: 5000,
          isPaused: ctx.isPaused || (() => false),
          onExpire: () => {
            timedOut = true;
            onLog('error', `Тайм-аут ${Math.round(timeoutMs / 1000)} c (без пауз на очікування відповіді) — вбиваємо ${this.name}`);
            killTree(child);
          },
        });

        const handleEvent = (evt) => {
          res.eventsCount++;
          if (rawFile) {
            try { fs.appendFileSync(rawFile, JSON.stringify(evt) + '\n'); } catch { /* не критично */ }
          }
          ctx.onEvent?.(evt);
          const c = this.classify(evt) || (evt && evt.type ? classifyUnknown(evt) : null);
          if (!c) { onLog('debug', `Подія ${evt?.type ?? '?'}: ${trunc(JSON.stringify(evt), 600)}`); return; }
          if (c.kind === 'text') { lastText = c.text; onLog('info', `Текст: ${trunc(c.text, 1000)}`); ctx.onOutput?.({ kind: 'text', text: c.text }); }
          else if (c.kind === 'thinking') { ctx.onOutput?.({ kind: 'thinking', text: c.text }); }
          else if (c.kind === 'final') { finalText = c.text || finalText; if (c.usage) usage = c.usage; onLog('info', `Фінальний результат (${(c.text || '').length} символів)`); if (c.text) ctx.onOutput?.({ kind: 'text', text: c.text }); }
          else if (c.kind === 'tool') { onLog('info', `Інструмент: ${c.name} ${trunc(c.args ?? '', 500)}`); ctx.onOutput?.({ kind: 'tool', name: c.name, text: String(c.args ?? '') }); }
          else if (c.kind === 'tool_result') { onLog('info', `Інструмент ${c.name} → ${c.error ? 'Помилка' : 'OK'}: ${trunc(c.text, 1200)}`); ctx.onOutput?.({ kind: 'tool_result', name: c.name, text: trunc(c.text, 8000), error: !!c.error }); }
          else if (c.kind === 'usage' && c.usage) { usage = c.usage; }
          else if (c.kind === 'error') { onLog('error', `Помилка агента: ${trunc(c.text, 400)}`); }
        };

        child.stdout.on('data', (chunk) => {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
          let idx;
          while ((idx = stdoutBuf.indexOf(10)) !== -1) {
            const line = stdoutBuf.slice(0, idx).toString('utf8').replace(/\r$/, '');
            stdoutBuf = stdoutBuf.slice(idx + 1);
            if (!line.trim()) continue;
            let evt;
            try { evt = JSON.parse(line); } catch { onLog('warn', `Не-JSON рядок у stdout: ${trunc(line, 300)}`); continue; }
            handleEvent(evt);
          }
        });

        child.stderr.on('data', (chunk) => {
          for (const l of chunk.toString('utf8').split(/\r?\n/)) if (l.trim()) onLog('warn', `${this.id} stderr: ${trunc(l, 1000)}`);
        });

        child.on('error', (e) => {
          spawnError = e;
          onLog('error', `Помилка процесу ${this.name}: ${e.message}`);
        });

        child.on('close', (code, signal) => {
          deadline.stop();
          if (stdoutBuf.length) {
            try { handleEvent(JSON.parse(stdoutBuf.toString('utf8'))); } catch { /* не JSON */ }
          }
          res.exitCode = code;
          let fileText = '';
          if (lastMessageFile && fs.existsSync(lastMessageFile)) {
            try { fileText = fs.readFileSync(lastMessageFile, 'utf8').trim(); } catch { /* ігноруємо */ }
          }
          const outcome = resolveCliOutcome({
            timedOut, spawnError, code,
            hasText: !!(finalText || fileText || lastText),
            timeoutSec: Math.round(timeoutMs / 1000),
          });
          res.status = outcome.status;
          res.errorMessage = outcome.errorMessage;
          res.finalMessage = finalText || fileText || lastText || '';
          res.usage = usage;
          res.pausedMs = deadline.pausedMs();
          onLog('info', `Процес ${this.name} завершився: code=${code} signal=${signal} status=${res.status} подій=${res.eventsCount} часу=${Math.round((Date.now() - startedAt) / 1000)}s пауза=${Math.round(deadline.pausedMs() / 1000)}s`);
          resolve();
        });
      });
    } finally {
      removePromptFile(spilled.file);
      if (lastMessageFile) { try { fs.unlinkSync(lastMessageFile); } catch { /* вже немає */ } }
    }

    return res;
  }
}
