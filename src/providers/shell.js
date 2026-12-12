// Провайдер: довільна shell-команда (CLI). Для тестів конвеєру та інших агентів,
// які є простими командами.
// Шаблон-заменники в команді: {prompt}, {memory}, {workdir}.
// Додатково в environment процесу: AUTOMATOR_PROMPT, AUTOMATOR_MEMORY, AUTOMATOR_WORKDIR
// (безпечно для багаторядкових промптів — уникаємо quoting-проблем).
//
// Windows: команда пишеться в тимчасовий .bat і запускається через `cmd /d /c file.bat`.
// Це минає відому проблему cmd.exe, який ре-парсить рядок команди й втрачає кавички.
// Для тексту з кирилицею в команді використовуй %AUTOMATOR_PROMPT% / $env:AUTOMATOR_PROMPT,
// а не {prompt} (cmd працює в OEM code page, bat пишеться UTF-8).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { killTree } from '../proc.js';
import { spillPrompt, removePromptFile } from '../prompt-file.js';

const isWin = process.platform === 'win32';

function trunc(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `… (+${s.length - n})` : s;
}

export class ShellAgentProvider {
  id = 'shell';
  name = 'Shell / CLI команда';
  description = 'Запускає довільну команду-шаблон ({prompt}, {memory}, {workdir}). Корисно для тестів та інших CLI-агентів.';

  async run(ctx) {
    const { prompt, memory, cwd, timeoutMs, onLog, rawFile, task } = ctx;
    const res = { status: 'success', exitCode: null, finalMessage: '', stopReason: null, usage: null, eventsCount: 0, errorMessage: null };
    const startedAt = Date.now();

    if (!fs.existsSync(cwd)) {
      res.status = 'error';
      res.errorMessage = `Робочий каталог не існує: ${cwd}`;
      onLog('error', res.errorMessage);
      return res;
    }

    const spilled = spillPrompt(prompt);
    const promptText = spilled.file
      ? `Повний промпт у файлі ${spilled.file} (змінна AUTOMATOR_PROMPT_FILE).`
      : prompt;
    const env = {
      ...process.env,
      ...(ctx.env || {}),
      ...(ctx.askEnv || {}),
      AUTOMATOR_PROMPT: promptText,
      AUTOMATOR_MEMORY: memory || '',
      AUTOMATOR_WORKDIR: cwd,
      ...(spilled.file ? { AUTOMATOR_PROMPT_FILE: spilled.file } : {}),
    };
    const template = String(task?.shell_command || '').trim();
    if (!template) {
      res.status = 'error';
      res.errorMessage = 'Не вказано shell-команду (поле "Shell-команда" у формі задачі)';
      onLog('error', res.errorMessage);
      removePromptFile(spilled.file);
      return res;
    }
    const substituted = template
      .replaceAll('{prompt}', promptText)
      .replaceAll('{memory}', memory || '')
      .replaceAll('{workdir}', cwd);

    let cmd, args, batFile = null;
    if (isWin) {
      const tmpDir = path.join(config.dataDir, 'tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      batFile = path.join(tmpDir, `cmd-${Date.now()}-${process.pid}.bat`);
      fs.writeFileSync(batFile, '@echo off\r\nchcp 65001 >nul\r\n' + substituted + '\r\n', 'utf8');
      cmd = 'cmd.exe';
      args = ['/d', '/c', batFile];
      onLog('info', `Shell-команда (.bat ${path.basename(batFile)}): ${trunc(substituted, 300)} (cwd=${cwd})`);
    } else {
      cmd = '/bin/sh';
      args = ['-c', substituted];
      onLog('info', `Shell-команда: ${trunc(substituted, 300)} (cwd=${cwd})`);
    }

    let outBuf = '';
    await new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
        ctx.onChild?.(child);
      } catch (e) {
        res.status = 'error';
        res.errorMessage = `Помилка spawn: ${e.message}`;
        onLog('error', res.errorMessage);
        resolve();
        return;
      }

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        onLog('error', `Тайм-аут ${Math.round(timeoutMs / 1000)} c — вбиваємо процес`);
        killTree(child);
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        outBuf += text;
        res.eventsCount += text.split(/\r?\n/).filter((l) => l.trim()).length;
        if (rawFile) {
          for (const l of text.split(/\r?\n/)) if (l.trim()) fs.appendFileSync(rawFile, JSON.stringify({ type: 'stdout', line: l }) + '\n');
        }
        for (const l of text.split(/\r?\n/)) if (l.trim()) onLog('info', `stdout: ${trunc(l, 2000)}`);
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        for (const l of text.split(/\r?\n/)) if (l.trim()) onLog('warn', `stderr: ${trunc(l, 2000)}`);
      });

      child.on('error', (e) => {
        res.status = 'error';
        res.errorMessage = `spawn error: ${e.message}`;
        onLog('error', res.errorMessage);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        res.exitCode = code;
        if (timedOut) { res.status = 'timeout'; res.errorMessage = `Тайм-аут виконання (${Math.round(timeoutMs / 1000)} c)`; }
        else if (res.status !== 'error' && code !== 0) { res.status = 'error'; res.errorMessage = res.errorMessage || `Команда завершилась з кодом ${code}`; }
        res.finalMessage = outBuf.trim();
        onLog('info', `Процес завершився: code=${code} status=${res.status} часу=${Math.round((Date.now() - startedAt) / 1000)}s`);
        resolve();
      });
    });

    if (batFile) {
      try { fs.unlinkSync(batFile); } catch { /* ігноруємо */ }
    }
    removePromptFile(spilled.file);
    return res;
  }
}
