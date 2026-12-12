// HTTP API (Express) — JSON.
import { Router } from 'express';
import fs from 'node:fs';
import { config } from './config.js';
import { logger } from './log.js';
import * as store from './store.js';
import { runner, steerInjectors } from './runner.js';
import { outputPath, readOutput } from './output-log.js';
import { getProvider, listProviders } from './providers/index.js';
import { prune, retentionDays } from './prune.js';
import { SESSION_LOG_TOKENS_MAX, SESSION_LOG_TOKENS_MIN } from './session-log.js';
import * as questions from './questions.js';
import { defaultProviderId } from './providers/index.js';
import { askUserEnabled } from './runner.js';
// Портативний формат (експорт/імпорт) і валідація задачі — одне джерело правди для API та імпорту.
import { validateTask, buildTaskExport, buildBackup, importPayload, safeFilename, UI_LANGUAGES } from './portable.js';
import * as steer from './steer.js';

// Шляхи до бінаріїв хмарних CLI (Налаштування UI > env > автопошук).
function binariesView() {
  return {
    cursor: store.getSetting('cursor_bin', config.binaries.cursor),
    codex: store.getSetting('codex_bin', config.binaries.codex),
    claude: store.getSetting('claude_bin', config.binaries.claude),
  };
}

export function collectSettings(body) {
  const b = body || {};
  const updates = {};
  const errs = [];
  if (b.retentionDays !== undefined) {
    const n = Number(b.retentionDays);
    if (!Number.isFinite(n) || n < 1 || n > 3650) errs.push('retentionDays: 1…3650 днів');
    else updates.retention_days = String(Math.round(n));
  }
  if (b.maxConcurrent !== undefined) {
    const n = Number(b.maxConcurrent);
    if (!Number.isFinite(n) || n < 1 || n > 8) errs.push('maxConcurrent: 1…8');
    else updates.max_concurrent = String(Math.round(n));
  }
  if (b.piNode !== undefined) {
    const s = String(b.piNode).trim();
    if (!s) errs.push('piNode: порожній шлях');
    else updates.pi_node = s;
  }
  if (b.piCli !== undefined) {
    const s = String(b.piCli).trim();
    if (!s) errs.push('piCli: порожній шлях');
    else updates.pi_cli = s;
  }
  if (b.sessionLogMaxTokens !== undefined) {
    const n = Number(b.sessionLogMaxTokens);
    if (!Number.isFinite(n) || n < SESSION_LOG_TOKENS_MIN || n > SESSION_LOG_TOKENS_MAX) {
      errs.push(`sessionLogMaxTokens: ${SESSION_LOG_TOKENS_MIN}…${SESSION_LOG_TOKENS_MAX}`);
    } else updates.session_log_max_tokens = String(Math.round(n));
  }
  // Шляхи до хмарних CLI: API-поля camelCase (як ui), у БД — snake_case-ключі
  // (їх читають провайдери: getSetting('cursor_bin') тощо).
  for (const [field, column] of [['cursorBin', 'cursor_bin'], ['codexBin', 'codex_bin'], ['claudeBin', 'claude_bin']]) {
    if (b[field] !== undefined) {
      const s = String(b[field]).trim();
      if (!s) errs.push(`${field}: порожній шлях`);
      else updates[column] = s;
    }
  }
  if (b.askUserEnabled !== undefined) updates.ask_user_enabled = b.askUserEnabled ? '1' : '0';
  if (b.language !== undefined) {
    const lang = String(b.language);
    if (!UI_LANGUAGES.includes(lang)) errs.push('language:.невідома мова');
    else updates.ui_language = lang;
  }
  return { updates, errs };
}

function checkWorkdirs(workdirs) {
  for (const d of workdirs) {
    if (!fs.existsSync(d)) {
      logger.warn('api', `Робочий каталог не існує: ${d} (запуск зазнає помилки, доки не з'явиться)`);
    }
  }
}

export function createApi() {
  const r = Router();

  r.get('/healthz', (req, res) => res.json({ ok: true }));

  // --- глобальний стан для UI ---
  r.get('/state', (req, res) => {
    const tasks = store.listTasks().map((t) => ({
      ...t,
      active: runner.isTaskActive(t.id),
      activeRunId: runner.activeRunId(t.id),
    }));
    res.json({
      serverTime: new Date().toISOString(),
      host: config.host,
      port: config.port,
      providers: listProviders(),
      tasks,
      retentionDays: retentionDays(),
      sessionLogMaxTokens: Number(store.getSetting('session_log_max_tokens', String(config.sessionLogMaxTokens))),
      activeTaskIds: runner.activeTaskIds(),
      defaultProvider: defaultProviderId(),
      askUserEnabled: askUserEnabled(),
      pendingQuestions: questions.pendingCount(),
      binaries: binariesView(),
      language: store.getSetting('ui_language', config.language),
      languages: UI_LANGUAGES,
    });
  });

  r.get('/providers', (req, res) => res.json(listProviders()));

  // --- задачі ---
  r.post('/tasks', (req, res) => {
    const data = validateTask(req.body);
    if (typeof data === 'string') return res.status(400).json({ error: data });
    checkWorkdirs(data.workdirs);
    const task = store.createTask(data);
    logger.info('api', `Створено задачу #${task.id} "${task.name}" (provider=${task.provider}, interval=${task.interval_ms}ms)`, { taskId: task.id });
    res.json({ task });
  });

  r.get('/tasks/:id', (req, res) => {
    const task = store.getTask(Number(req.params.id));
    if (!task) return res.status(404).json({ error: 'Задачу не знайдено' });
    res.json({ task });
  });

  r.put('/tasks/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!store.getTask(id)) return res.status(404).json({ error: 'Задачу не знайдено' });
    const data = validateTask(req.body);
    if (typeof data === 'string') return res.status(400).json({ error: data });
    checkWorkdirs(data.workdirs);
    const task = store.updateTask(id, data);
    logger.info('api', `Оновлено задачу #${id} "${task.name}"`, { taskId: id });
    res.json({ task });
  });

  r.post('/tasks/:id/enable', (req, res) => {
    const id = Number(req.params.id);
    if (!store.getTask(id)) return res.status(404).json({ error: 'Задачу не знайдено' });
    const task = store.setTaskEnabled(id, !!req.body?.enabled);
    logger.info('api', `Задача #${id} ${task.enabled ? 'увімкнена' : 'вимкнена'}`, { taskId: id });
    res.json({ task });
  });

  r.delete('/tasks/:id', (req, res) => {
    const id = Number(req.params.id);
    const t = store.getTask(id);
    if (!t) return res.status(404).json({ error: 'Задачу не знайдено' });
    runner.cancel(id);
    questions.cancelForTask(id);
    store.deleteTask(id);
    logger.warn('api', `Видалено задачу #${id} "${t.name}" (всі її звіти та логи видалено каскадно)`, { taskId: id });
    res.json({ ok: true });
  });

  r.post('/tasks/:id/run', (req, res) => {
    const id = Number(req.params.id);
    const t = store.getTask(id);
    if (!t) return res.status(404).json({ error: 'Задачу не знайдено' });
    const result = runner.enqueue(t, 'manual');
    if (result.rejected) return res.status(409).json({ error: result.rejected });
    res.json({ ok: true });
  });

  r.post('/tasks/:id/stop', (req, res) => {
    const id = Number(req.params.id);
    if (!store.getTask(id)) return res.status(404).json({ error: 'Задачу не знайдено' });
    if (!runner.isTaskActive(id)) return res.status(409).json({ error: 'Задача не виконується' });
    runner.cancel(id);
    logger.warn('api', `Зупинено задачу #${id}`, { taskId: id });
    res.json({ ok: true });
  });

  r.post('/tasks/:id/approve', (req, res) => {
    const id = Number(req.params.id);
    const t = store.getTask(id);
    if (!t) return res.status(404).json({ error: 'Задачу не знайдено' });
    if (!t.approval_pending) return res.status(409).json({ error: 'Немає прогону, що очікує підтвердження' });
    if (runner.isTaskActive(id)) return res.status(409).json({ error: 'Задача вже виконується' });
    store.touchTask(id, { approval_pending: 0, next_run_at: null });
    const result = runner.enqueue(t, 'approved');
    if (result.rejected) return res.status(409).json({ error: result.rejected });
    logger.info('api', `Прогін задачі #${id} підтверджено`, { taskId: id });
    res.json({ ok: true });
  });

  r.post('/tasks/:id/postpone', (req, res) => {
    const id = Number(req.params.id);
    const result = store.postponeTask(id);
    if (!result) return res.status(404).json({ error: 'Задачу не знайдено' });
    if (!result.postponed) return res.status(409).json({ error: 'Немає прогону, що очікує підтвердження' });
    logger.info('api', `Прогін задачі #${id} відкладено до ${result.task.next_run_at}`, { taskId: id });
    res.json(result);
  });

  // --- питання агента до людини ---
  // Створює їх агент (через scripts/ask.mjs) або блок у фінальному звіті;
  // людина відповідає в UI, прогін поки на паузі.
  r.post('/questions', (req, res) => {
    try {
      const q = questions.createQuestion({
        runId: req.body?.run_id ?? null,
        taskId: req.body?.task_id ?? null,
        provider: req.body?.provider ?? '',
        question: req.body?.question,
        options: req.body?.options ?? [],
        timeoutSec: req.body?.timeout_sec ?? 1800,
        source: 'tool',
      });
      logger.info('questions', `Питання #${q.id} (задача #${q.task_id}, прогін #${q.run_id}): ${q.question.slice(0, 160)}`, { taskId: q.task_id, runId: q.run_id });
      res.json({ question: q });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  r.get('/questions', (req, res) => {
    const names = new Map(store.listTasks().map((t) => [t.id, t.name]));
    const list = questions.listQuestions({
      status: req.query.status || null,
      taskId: req.query.task_id ? Number(req.query.task_id) : null,
      runId: req.query.run_id ? Number(req.query.run_id) : null,
      limit: Math.min(500, Number(req.query.limit) || 100),
    }).map((q) => ({ ...q, task_name: names.get(q.task_id) || null }));
    res.json({ questions: list, pending: questions.pendingCount() });
  });

  r.get('/questions/:id', (req, res) => {
    questions.expireStale();
    const q = questions.getQuestion(Number(req.params.id));
    if (!q) return res.status(404).json({ error: 'Питання не знайдено' });
    res.json({ question: q });
  });

  // Довге очікування: хелпер не крутиться в циклі — сервер тримає з'єднання.
  r.get('/questions/:id/wait', async (req, res) => {
    const id = Number(req.params.id);
    const waitMs = Math.min(300000, Math.max(0, Number(req.query.timeout) || 120000));
    const until = Date.now() + waitMs;
    let q = questions.getQuestion(id);
    if (!q) return res.status(404).json({ error: 'Питання не знайдено' });
    while (q.status === 'pending' && Date.now() < until) {
      await new Promise((r2) => setTimeout(r2, 300));
      questions.expireStale();
      q = questions.getQuestion(id);
      if (!q) return res.status(404).json({ error: 'Питання не знайдено' });
    }
    res.json({ question: q });
  });

  r.post('/questions/:id/answer', (req, res) => {
    const answer = req.body?.answer ?? req.body?.option ?? '';
    const result = questions.answerQuestion(Number(req.params.id), answer);
    if (!result.ok) {
      const code = result.reason === 'empty_answer' ? 400 : result.reason === 'not_found' ? 404 : 409;
      return res.status(code).json({ error: result.reason });
    }
    const q = result.question;
    let followUp = false;
    if (q.source === 'block' && q.task_id != null) {
      const t = store.getTask(q.task_id);
      if (t && !runner.isTaskActive(t.id)) followUp = !runner.enqueue(t, 'answered').rejected;
    }
    logger.info('questions', `Питання #${q.id} — відповідь: ${String(q.answer).slice(0, 120)}${followUp ? ' → запущено прогін' : ''}`, { taskId: q.task_id, runId: q.run_id });
    res.json({ question: q, followUpStarted: followUp });
  });

  r.post('/questions/:id/dismiss', (req, res) => {
    const result = questions.dismissQuestion(Number(req.params.id));
    if (!result.ok) {
      const code = result.reason === 'not_found' ? 404 : 409;
      return res.status(code).json({ error: result.reason });
    }
    logger.warn('questions', `Питання #${result.question.id} відхилено — агент продовжує без відповіді`, { taskId: result.question.task_id });
    res.json({ question: result.question });
  });

  // --- звіти ---
  r.get('/tasks/:id/reports', (req, res) => {
    const taskId = Number(req.params.id);
    if (!store.getTask(taskId)) return res.status(404).json({ error: 'Задачу не знайдено' });
    const limit = Math.min(500, Number(req.query.limit) || 50);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    res.json({ reports: store.listRuns(taskId, { limit, offset }) });
  });

  r.get('/runs/:runId', (req, res) => {
    const run = store.getRun(Number(req.params.runId));
    if (!run) return res.status(404).json({ error: 'Звіт не знайдено' });
    res.json({ run });
  });

  r.get('/runs/:runId/output', (req, res) => {
    const run = store.getRun(Number(req.params.runId));
    if (!run) return res.status(404).json({ error: 'Звіт не знайдено' });
    const file = outputPath(config.dataDir, run.task_id, run.id);
    const page = readOutput(file, Number(req.query.after) || 0);
    const partial = runner.partialOutput(run.id);
    res.json({ ...page, partial, running: runner.activeRunId(run.task_id) === run.id });
  });

  // --- логи ---
  r.get('/logs', (req, res) => {
    const q = {
      taskId: req.query.task_id ? Number(req.query.task_id) : null,
      runId: req.query.run_id ? Number(req.query.run_id) : null,
      level: req.query.level || null,
      afterId: req.query.after_id ? Number(req.query.after_id) : null,
      limit: Math.min(1000, Number(req.query.limit) || 200),
      latest: req.query.latest === '1',
    };
    res.json({ logs: store.queryLogs(q), lastId: store.lastLogId({ taskId: q.taskId, runId: q.runId }) });
  });

  // --- налаштування ---
  r.get('/settings', (req, res) => {
    res.json({
      retentionDays: Number(store.getSetting('retention_days', '90')),
      maxConcurrent: Number(store.getSetting('max_concurrent', '1')),
      piNode: store.getSetting('pi_node', config.pi.node),
      piCli: store.getSetting('pi_cli', config.pi.cli),
      sessionLogMaxTokens: Number(store.getSetting('session_log_max_tokens', String(config.sessionLogMaxTokens))),
      binaries: binariesView(),
      askUserEnabled: askUserEnabled(),
      defaultProvider: defaultProviderId(),
      language: store.getSetting('ui_language', config.language),
    });
  });

  r.put('/settings', (req, res) => {
    const { updates, errs } = collectSettings(req.body);
    if (errs.length) return res.status(400).json({ error: errs.join('; ') });
    for (const [k, v] of Object.entries(updates)) store.setSetting(k, v);
    runner.refreshSettings();
    logger.info('api', 'Налаштування оновлено');
    res.json({ ok: true });
  });

  // --- експорт/імпорт (портативний формат: конфігурація без локального стану) ---
  r.get('/tasks/:id/export', (req, res) => {
    const t = store.getTask(Number(req.params.id));
    if (!t) return res.status(404).json({ error: 'Задачу не знайдено' });
    const fname = safeFilename(t.name, `task-${t.id}`);
    // RFC 6266/5987: ASCII-fallback + UTF-8-версія. Node не пропускає не-latin1 символи
    // у заголовку (ERR_INVALID_CHAR), а назви задач у проєкту — українською.
    const ascii = fname.replace(/[^\x20-\x7e]/g, '_');
    res.setHeader('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.json(buildTaskExport(t));
  });

  r.get('/export', (req, res) => {
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('content-disposition', `attachment; filename="agent-automator-backup-${day}.json"`);
    res.json(buildBackup());
  });

  r.post('/import', (req, res) => {
    const { data, mode, onConflict, confirm } = req.body || {};
    const summary = importPayload(data, { mode: mode || 'merge', onConflict: onConflict || 'skip', confirm: !!confirm });
    if (summary.ok) logger.info('api', `Імпорт: створено ${summary.created.length}, оновлено ${summary.updated.length}, пропущено ${summary.skipped.length}`);
    res.status(summary.ok ? 200 : 400).json(summary);
  });

  // --- steering: підказки людини в живий прогін ---
  // Є живий ін'єктор (pi rpc) — підказка летить у процес (mode=native); інакше — черга,
  // яку агент забирає scripts/steer.mjs (mode=queue). Завершений прогон підказок не приймає.
  r.post('/runs/:runId/steer', (req, res) => {
    const runId = Number(req.params.runId);
    const run = store.getRun(runId);
    if (!run || run.status !== 'running') {
      return res.status(409).json({ error: 'Прогін не виконується — підказку не прийнято' });
    }
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'Порожня підказка' });
    // Валідація ДОВЖИНИ — до інʼєкції: createSteer кидає на >8000, а інʼєкція вже була б відправлена в stdin.
    if (text.length > 8000) return res.status(400).json({ error: 'Steering: максимум 8000 символів' });
    let mode = 'queue';
    const inject = steerInjectors.get(runId);
    if (inject) {
      try {
        if (inject(text)) mode = 'native';
      } catch { /* ін'єктор впав — падаємо в чергу */ }
    }
    try {
      const s = steer.createSteer({
        runId,
        taskId: run.task_id,
        text,
        mode,
        status: mode === 'native' ? steer.STEER_DELIVERED : steer.STEER_PENDING,
      });
      logger.info('steer', `Підказка #${s.id} для прогону #${runId}: режим ${mode}: ${text.slice(0, 120)}`, { taskId: run.task_id, runId });
      res.json({ mode, id: s.id });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  r.get('/runs/:runId/steer', (req, res) => {
    res.json({ messages: steer.listSteer({ runId: Number(req.params.runId) }) });
  });

  // Забір черги агентом (scripts/steer.mjs): одразу позначає delivered, щоб не з'їсти двічі.
  r.post('/runs/:runId/steer/take', (req, res) => {
    res.json({ messages: steer.takePendingSteer(Number(req.params.runId)) });
  });

  // --- ручне прибирання ---
  r.post('/prune', (req, res) => {
    const s = prune({});
    res.json(s);
  });

  return r;
}
