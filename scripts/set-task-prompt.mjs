#!/usr/bin/env node
// Синхронізує prompt задачі з файлом сценарію (файл = джерело правди, у БД — копія).
//   node scripts/set-task-prompt.mjs --task 4 --file scenarios/jira-monitor.md [--url http://127.0.0.1:8899]
// Робить GET задачі → PUT з новим prompt (решта полів не чіпається).
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const a = { url: process.env.AUTOMATOR_URL || 'http://127.0.0.1:8899' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--task') a.task = Number(argv[++i]);
    else if (k === '--file') a.file = String(argv[++i]);
    else if (k === '--url') a.url = String(argv[++i]).replace(/\/+$/, '');
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.task || !a.file) {
    console.error('usage: set-task-prompt.mjs --task <id> --file <scenarius.md> [--url http://127.0.0.1:8899]');
    process.exitCode = 2;
    return;
  }
  const file = path.resolve(a.file);
  const prompt = fs.readFileSync(file, 'utf8');
  if (!prompt.trim()) { console.error(`Порожній файл: ${file}`); process.exitCode = 2; return; }

  const cur = await fetch(`${a.url}/api/tasks/${a.task}`).then(async (r) => ({ ok: r.ok, status: r.status, body: await r.json() }));
  if (!cur.ok) {
    // 404 — власне формулювання (API-текст призначений для UI); решта помилок — з тіла відповіді.
    const detail = cur.status === 404 ? 'не знайдена' : (cur.body?.error || 'помилка запиту');
    console.error(`Задача #${a.task}: ${detail}`);
    process.exitCode = 1;
    return;
  }
  const t = cur.body.task;

  const r = await fetch(`${a.url}/api/tasks/${a.task}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: t.name,
      provider: t.provider,
      prompt,
      workdirs: t.workdirs,
      intervalMs: t.interval_ms,
      timeoutSec: t.timeout_sec,
      piArgs: t.pi_args,
      shellCommand: t.shell_command,
      memory: t.memory,
      sessionLogEnabled: t.session_log_enabled,
      sessionLog: t.session_log,
      sessionLogMaxTokens: t.session_log_max_tokens,
      askBeforeRun: t.ask_before_run,
      preScript: t.pre_script,
      postScript: t.post_script,
      // інакше PUT Скидає thinking_level/run_mode в дефолти (валідація повна, а не часткова)
      thinkingLevel: t.thinking_level,
      runMode: t.run_mode,
      enabled: t.enabled,
    }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`PUT не вдався: ${body.error || r.status}`); process.exitCode = 1; return; }
  console.log(`Завдання #${a.task} «${t.name}»: prompt ${prompt.length} символів ← ${file}`);
}

main().catch((e) => { console.error(`set-task-prompt: ${e.message}`); process.exitCode = 1; });
