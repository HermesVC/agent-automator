// Пре-/пост-скрипти запуску: окрема команда ДО або ПОСЛІ агента.
// Механіки ті самі, що й у shell-провайдера (Windows-питфолы):
// команда пишеться в тимчасовий .bat і запускається через `cmd /d /c file.bat`
// (cmd.exe ре-парсить рядок команди й втрачає кавички), chcp 65001 — UTF-8 вивід.
// Оточення: AUTOMATOR_WORKDIR + стандартне; дитя передається навізу для stop/delete.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { killTree } from './proc.js';

function trunc(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `… (+${s.length - n})` : s;
}

// status: success | error | timeout. exitCode — код виходу (null при spawn-помилці/тайм-ауті).
export async function runCommand({ script, name, cwd, timeoutMs, env = {}, onLog = () => {}, onChild }) {
  const res = { status: 'success', exitCode: null, durationMs: 0, output: '', errorMessage: null };
  const startedAt = Date.now();
  const fail = (status, message) => {
    res.status = status;
    res.errorMessage = message;
    res.durationMs = Date.now() - startedAt;
    onLog('error', `${name}: ${message}`);
    return res;
  };

  if (!String(script || '').trim()) return fail('error', `${name}: порожня команда`);
  if (!fs.existsSync(cwd)) return fail('error', `${name}: робочий каталог не існує: ${cwd}`);

  const isWin = process.platform === 'win32';
  let cmd, args, batFile = null;
  if (isWin) {
    const tmpDir = path.join(config.dataDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    batFile = path.join(tmpDir, `script-${Date.now()}-${process.pid}.bat`);
    fs.writeFileSync(batFile, '@echo off\r\nchcp 65001 >nul\r\n' + String(script).trim() + '\r\n', 'utf8');
    cmd = 'cmd.exe';
    args = ['/d', '/c', batFile];
  } else {
    cmd = '/bin/sh';
    args = ['-c', String(script).trim()];
  }
  onLog('info', `${name}: ${trunc(String(script).trim(), 300)} (cwd=${cwd}, timeout=${Math.round(timeoutMs / 1000)}s)`);

  await new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, AUTOMATOR_WORKDIR: cwd, ...env },
      });
      onChild?.(child);
    } catch (e) {
      fail('error', `${name}: spawn-помилка: ${e.message}`);
      resolve();
      return;
    }

    let timedOut = false;
    let outBuf = '';
    const timer = setTimeout(() => {
      timedOut = true;
      onLog('error', `${name}: тайм-аут ${Math.round(timeoutMs / 1000)} c — вбиваємо процес`);
      killTree(child);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      outBuf += text;
      for (const l of text.split(/\r?\n/)) if (l.trim()) onLog('info', `${name} stdout: ${trunc(l, 2000)}`);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      for (const l of text.split(/\r?\n/)) if (l.trim()) onLog('warn', `${name} stderr: ${trunc(l, 2000)}`);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      fail('error', `${name}: spawn-помилка: ${e.message}`);
      resolve();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      res.output = outBuf.trim();
      res.durationMs = Date.now() - startedAt;
      if (timedOut) {
        res.status = 'timeout';
        res.errorMessage = `${name}: тайм-аут виконання (${Math.round(timeoutMs / 1000)} c)`;
        onLog('error', res.errorMessage);
      } else if (code !== 0) {
        res.status = 'error';
        res.exitCode = code;
        res.errorMessage = `${name}: завершилась з кодом ${code}${res.output ? ` — хвіст виводу: ${trunc(res.output, 500)}` : ''}`;
        onLog('error', res.errorMessage);
      } else {
        res.exitCode = code;
        onLog('info', `${name}: успіх за ${res.durationMs} ms`);
      }
      resolve();
    });
  });

  if (batFile) {
    try { fs.unlinkSync(batFile); } catch { /* уже прибраний */ }
  }
  res.durationMs = Date.now() - startedAt;
  return res;
}
