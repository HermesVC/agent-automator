// Оркестрація виконань: черга, конкаренція, збирання промпту, пам'ять, звіт, prune.
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.js';
import { logger } from './log.js';
import { createRun, finalizeRun, touchTask, getSetting } from './store.js';
import { getProvider, listProviders } from './providers/index.js';
import { prune } from './prune.js';
import { trackChild, killChild, killAllChildren } from './proc.js';
import { runCommand } from './scripts.js';
import { appendSessionLog, closedIssueKeys, estimateTokens, extractLogEntry, formatLogSection, sessionLogLimit } from './session-log.js';
import { appendOutput, outputPath } from './output-log.js';
import * as questions from './questions.js';
import { sealSteer, steerSummary } from './steer.js';

// Живі ін'єктори підказок: runId -> (text) => boolean. Провайдер rpc-режиму реєструє сюди
// свій ін'єктор через ctx.attachSteer; API кладе підказку туди, поки прогон живий.
export const steerInjectors = new Map();

export const QUESTION_OPEN = questions.QUESTION_OPEN;
export const QUESTION_CLOSE = questions.QUESTION_CLOSE;

// Адреса самого автоматора для агента (scripts/ask.mjs бере її з AUTOMATOR_URL).
export function automatorBaseUrl() {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return `http://${host}:${config.port}`;
}

// Чи вмикаємо інструкцію/хелпер питань: Налаштування UI > env AUTOMATOR_ASK_USER.
export function askUserEnabled() {
  const v = getSetting('ask_user_enabled', null);
  return v === null ? !!config.askUser : v === '1';
}

export const MEMORY_OPEN = '<<<MEMORY>>>';
export const MEMORY_CLOSE = '<<<END_MEMORY>>>';

export class Runner {
  constructor() {
    this.queue = [];
    this.queued = new Set(); // taskId, ще не стартували, але слот уже зайнятий за ними
    this.active = new Map(); // taskId -> runId (число) або true, поки runId ще немає
    this.partials = new Map(); // runId -> { kind, text } незавершений шматок генерації
    this.cancelled = new Set(); // taskId: видалення або зупинка — звіт не пишемо
    this.maxConcurrent = 1;
  }

  refreshSettings() {
    const n = Number(getSetting('max_concurrent', '1'));
    this.maxConcurrent = Math.max(1, Number.isFinite(n) ? Math.round(n) : 1);
  }

  isTaskActive(taskId) {
    return this.active.has(taskId) || this.queued.has(taskId);
  }

  activeTaskIds() {
    return [...new Set([...this.active.keys(), ...this.queued])].map((id) => Number(id));
  }

  activeRunId(taskId) {
    const v = this.active.get(taskId);
    return typeof v === 'number' ? v : null;
  }

  partialOutput(runId) {
    return this.partials.get(runId) || null;
  }

  enqueue(task, trigger) {
    this.refreshSettings();
    if (this.isTaskActive(task.id)) {
      logger.warn('runner', `Задача #${task.id} "${task.name}": вже виконується або стоїть у черзі — запуск (${trigger}) відкинуто`, { taskId: task.id });
      return { rejected: 'already_running' };
    }
    this.queued.add(task.id);
    this.queue.push({ task, trigger });
    this.pump();
    return { queued: true };
  }

  // Прибрати з черги і вбити процес. Звіт після цього не зберігається.
  cancel(taskId) {
    this.queue = this.queue.filter((item) => item.task.id !== taskId);
    this.queued.delete(taskId);
    if (this.active.has(taskId)) {
      this.cancelled.add(taskId);
      const runId = this.active.get(taskId);
      if (typeof runId === 'number') {
        questions.cancelForRun(runId); // відкрите питання більше ніхто не чекає
        steerInjectors.delete(runId);  // живий ін'єктор теж більше не діє
      }
    }
    killChild(taskId);
  }

  shutdownAll() {
    for (const item of this.queue) this.queued.delete(item.task.id);
    this.queue = [];
    for (const id of this.active.keys()) this.cancelled.add(id);
    killAllChildren();
  }

  pump() {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const { task, trigger } = this.queue.shift();
      this.queued.delete(task.id);
      this.active.set(task.id, true);
      this.execute(task, trigger).finally(() => {
        this.active.delete(task.id);
        this.cancelled.delete(task.id);
        this.pump();
      });
    }
  }

  async execute(task, trigger) {
    const runId = createRun(task.id, trigger);
    const ctx = { taskId: task.id, runId };
    logger.info('runner', `▶ Старт задачі #${task.id} "${task.name}" (trigger=${trigger}, provider=${task.provider}, timeout=${task.timeout_sec}s)`, ctx);
    const startedAt = new Date().toISOString();
    let rawFile = null;
    // Інтервал піде від кінця прогону. Час очікування підтвердження сюди не входить: його вже скинуто в approval_pending.
    touchTask(task.id, { next_run_at: null, approval_pending: 0 });

    try {
      const dirs = Array.isArray(task.workdirs) ? task.workdirs : [];
      const cwd = dirs[0] || config.appDir;
      const extraDirs = dirs.slice(1);

      // сирі події виконання (JSONL) — повна деталізація
      const rawDir = path.join(config.dataDir, 'runs', String(task.id));
      fs.mkdirSync(rawDir, { recursive: true });
      const rawFilePath = path.join(rawDir, `${runId}.jsonl`);
      rawFile = rawFilePath;
      const modelFile = outputPath(config.dataDir, task.id, runId);
      this.active.set(task.id, runId);

      const fullPrompt = this.buildPrompt(task, { cwd, extraDirs, trigger });
      logger.info('runner', `Зібраний промпт (${fullPrompt.length} символів):\n${fullPrompt}`, ctx);

      const provider = getProvider(task.provider);
      if (!provider) {
        throw new Error(`Невідомий провайдер: "${task.provider}". Доступні: ${listProviders().map((p) => p.id).join(', ')}`);
      }

      // Питання до людини: агент отримує адресу автоматора і шлях до хелпера через env,
      // а таймер прогону стає на паузу, доки питання відкрите.
      const askEnv = askUserEnabled() ? {
        AUTOMATOR_URL: automatorBaseUrl(),
        AUTOMATOR_RUN_ID: String(runId),
        AUTOMATOR_TASK_ID: String(task.id),
        AUTOMATOR_ASK_SCRIPT: path.join(config.appDir, 'scripts', 'ask.mjs').replaceAll('/', '\\'),
      } : {};
      // Steering-хелпер (scripts/steer.mjs) працює завжди — не тільки коли увімкнені питання.
      const runEnv = {
        AUTOMATOR_URL: automatorBaseUrl(),
        AUTOMATOR_RUN_ID: String(runId),
        AUTOMATOR_TASK_ID: String(task.id),
      };

      const onLog = (level, message) => {
        const lv = level === 'error' ? 'error' : level === 'warn' ? 'warn' : level === 'debug' ? 'debug' : 'info';
        logger[lv]('agent', message, ctx);
      };

      // Пре-скрипт: НЕ пройшов → прогон абортується, агент не стартує.
      let preReport = null;
      const preScriptText = String(task.pre_script || '').trim();
      if (preScriptText) {
        const pre = await runCommand({
          script: preScriptText, name: 'пре-скрипт', cwd,
          timeoutMs: (task.timeout_sec || 3600) * 1000,
          onLog, onChild: (child) => trackChild(task.id, child),
        });
        preReport = { status: pre.status, exitCode: pre.exitCode, durationMs: pre.durationMs, errorMessage: pre.errorMessage };
        if (this.cancelled.has(task.id)) {
          this.finishCancelled(task, runId, startedAt, rawFile, ctx);
          return;
        }
        if (pre.status !== 'success') {
          const finishedAt = new Date().toISOString();
          const durationMs = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
          const runStatus = pre.status === 'timeout' ? 'timeout' : 'error';
          const message = `Пре-скрипт не пройшов (${pre.errorMessage}). Агент не запускався.`;
          logger.error('runner', `✖ Задача #${task.id} "${task.name}": ${message}`, ctx);
          this.saveReport(task, runId, {
            status: runStatus,
            started_at: startedAt,
            finished_at: finishedAt,
            duration_ms: durationMs,
            exit_code: pre.exitCode,
            error_message: message,
            report_json: JSON.stringify({
              schema: 'agent-automator-report/v1',
              runId, taskId: task.id, taskName: task.name, provider: task.provider,
              triggeredBy: trigger, status: runStatus, startedAt, finishedAt, durationMs,
              errorMessage: message, memoryBefore: task.memory || null, memoryAfter: task.memory || null,
              preScript: preReport, postScript: null,
            }),
          }, this.taskPatch({ last_run_at: finishedAt, last_status: runStatus }));
          return;
        }
      }

      const result = await provider.run({
        prompt: fullPrompt,
        cwd,
        memory: task.memory || '',
        timeoutMs: (task.timeout_sec || 3600) * 1000,
        task,
        runId,
        askEnv,
        env: runEnv,
        // Жива підказка (rpc-провайдер): ін'єктор реєструється тут, API кладе в нього текст.
        attachSteer: (fn) => {
          if (typeof fn === 'function') steerInjectors.set(runId, fn);
        },
        // Predicate для паузи таймера прогону та гейт-очікування для провайдерів.
        isPaused: () => questions.pendingForRun(runId) > 0,
        waitGate: () => new Promise((resolve) => {
          const check = () => {
            if (questions.pendingForRun(runId) === 0) resolve();
            else setTimeout(check, 250);
          };
          check();
        }),
        onLog,
        onEvent: () => {},
        onChild: (child) => trackChild(task.id, child),
        rawFile: rawFilePath,
        onOutput: (block) => {
          this.partials.delete(runId);
          try {
            appendOutput(modelFile, { at: new Date().toISOString(), ...block });
          } catch (e) {
            logger.warn('runner', `Не вдалося дописати вивід моделі: ${e.message}`, ctx);
          }
        },
        onPartial: (partial) => {
          if (partial && partial.text) this.partials.set(runId, partial);
          else this.partials.delete(runId);
        },
      });

      // Агента вже немає — усі не забрані підказки одразу вважаємо missed. Інакше звіт
      // бачив би їх як pending (sealSteer у finally виконується ПІСЛЯ запису report_json).
      try { sealSteer(runId); } catch { /* БД може бути вже закрита */ }

      // Пост-скрипт: після агента, перед звітом. Збій НЕ переписує результат агента.
      let postReport = null;
      if (!this.cancelled.has(task.id)) {
        const postScriptText = String(task.post_script || '').trim();
        if (postScriptText) {
          const post = await runCommand({
            script: postScriptText, name: 'пост-скрипт', cwd,
            timeoutMs: (task.timeout_sec || 3600) * 1000,
            onLog, onChild: (child) => trackChild(task.id, child),
          });
          postReport = { status: post.status, exitCode: post.exitCode, durationMs: post.durationMs, errorMessage: post.errorMessage };
          if (post.status !== 'success') {
            logger.error('runner', `✖ Задача #${task.id} "${task.name}": пост-скрипт не пройшов: ${post.errorMessage}. Результат агента зберігається.`, ctx);
          }
        }
      }

      if (this.cancelled.has(task.id)) {
        this.finishCancelled(task, runId, startedAt, rawFile, ctx);
        return;
      }

      // --- пам'ять стану: блок <<<MEMORY>>> ... <<<END_MEMORY>>> у фінальному звіті
      let memoryAfter = task.memory || '';
      let memoryChanged = false;
      const matches = result.finalMessage ? result.finalMessage.match(/<<<MEMORY>>>\s*[\s\S]*?\s*<<<END_MEMORY>>/g) : null;
      if (matches && matches.length > 0) {
        const block = matches[matches.length - 1]
          .replace(/^<<<MEMORY>>>\s*/, '')
          .replace(/\s*<<<END_MEMORY>>$/, '');
        if (block.trim() && block.trim() !== memoryAfter.trim()) {
          memoryAfter = block.trim();
          memoryChanged = true;
        }
      }

      const finishedAt = new Date().toISOString();
      const durationMs = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
      const summary = this.summarize(result, task);

      // Блок-питання у фінальному звіті (для агентів без шеллу/мережі): питання живе,
      // доки на нього не відповідять; відповідь запускає наступний прогін.
      let askedQuestion = null;
      const qBlock = questions.parseQuestionBlock(result.finalMessage);
      if (qBlock) {
        try {
          askedQuestion = questions.createQuestion({
            runId, taskId: task.id, provider: task.provider,
            question: qBlock.question, options: qBlock.options,
            timeoutSec: 7 * 86400, source: 'block',
          });
          logger.warn('runner', `Задача #${task.id} "${task.name}": агент залишив відкрите питання #${askedQuestion.id}: ${qBlock.question.slice(0, 160)}`, ctx);
        } catch (e) {
          logger.error('runner', `Не вдалося створити питання з блоку звіту: ${e.message}`, ctx);
        }
      }
      const sessionLogAfter = this.rollSessionLog(task, {
        at: finishedAt,
        runId,
        status: result.status,
        text: result.finalMessage,
      });

      const report = {
        schema: 'agent-automator-report/v1',
        runId,
        taskId: task.id,
        taskName: task.name,
        provider: task.provider,
        triggeredBy: trigger,
        status: result.status,
        startedAt,
        finishedAt,
        durationMs,
        cwd,
        prompt: fullPrompt,
        exitCode: result.exitCode,
        stopReason: result.stopReason,
        summary,
        finalMessage: result.finalMessage || null,
        errorMessage: result.errorMessage,
        usage: result.usage,
        memoryBefore: task.memory || null,
        memoryAfter,
        sessionLogTokens: task.session_log_enabled ? estimateTokens(sessionLogAfter || '') : null,
        sessionLogMaxTokens: task.session_log_enabled ? this.sessionLogMax(task) : null,
        eventsCount: result.eventsCount,
        rawLogPath: rawFile,
        agent: provider.name,
        preScript: preReport,
        postScript: postReport,
        pausedMs: result.pausedMs ?? null,
        steer: steerSummary(runId),
        ask: askEnv.AUTOMATOR_URL ? { url: askEnv.AUTOMATOR_URL, helper: askEnv.AUTOMATOR_ASK_SCRIPT } : null,
        question: askedQuestion ? { id: askedQuestion.id, text: askedQuestion.question, options: askedQuestion.options } : null,
      };

      const saved = this.saveReport(task, runId, {
        status: result.status,
        started_at: startedAt,
        finished_at: finishedAt,
        duration_ms: durationMs,
        exit_code: result.exitCode,
        stop_reason: result.stopReason,
        final_message: result.finalMessage || null,
        summary,
        error_message: result.errorMessage,
        usage: result.usage ? JSON.stringify(result.usage) : null,
        events_count: result.eventsCount,
        raw_log_path: rawFile,
        report_json: JSON.stringify(report),
      }, this.taskPatch({ last_run_at: finishedAt, last_status: result.status, memory: memoryAfter, session_log: sessionLogAfter }));
      if (saved) {
        logger.info('runner', `✔ Задача #${task.id} "${task.name}": ${result.status} за ${Math.round(durationMs / 1000)}s${memoryChanged ? ' (пам\'ять оновлена)' : ''}${(task.session_log_enabled && (sessionLogAfter || '') !== String(task.session_log || '')) ? ' (лог сесії оновлено)' : ''}`, ctx);
      }
    } catch (e) {
      if (this.cancelled.has(task.id)) {
        this.finishCancelled(task, runId, startedAt, rawFile, ctx);
        return;
      }
      const finishedAt = new Date().toISOString();
      const durationMs = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
      logger.error('runner', `✖ Задача #${task.id} "${task.name}": помилка виконання: ${e.stack || e.message}`, ctx);
      const sessionLogAfter = this.rollSessionLog(task, { at: finishedAt, runId, status: 'error', text: e.message });
      this.saveReport(task, runId, {
        status: 'error',
        started_at: startedAt,
        finished_at: finishedAt,
        duration_ms: durationMs,
        error_message: e.message,
        report_json: JSON.stringify({
          schema: 'agent-automator-report/v1',
          runId,
          taskId: task.id,
          taskName: task.name,
          provider: task.provider,
          triggeredBy: trigger,
          status: 'error',
          startedAt,
          finishedAt,
          durationMs,
          errorMessage: e.message,
          steer: steerSummary(runId),
        }),
      }, this.taskPatch({ last_run_at: finishedAt, last_status: 'error', session_log: sessionLogAfter }));
    } finally {
      this.partials.delete(runId);
      steerInjectors.delete(runId);
      try { sealSteer(runId); } catch { /* БД може бути вже закрита */ }
      this.scheduleFromFinish(task);
    }
  }

  // Повна пауза interval_ms після завершення, включно зі зупинкою і помилкою.
  scheduleFromFinish(task) {
    if (!task.enabled) return;
    const interval = Number(task.interval_ms);
    if (!Number.isFinite(interval) || interval <= 0) return;
    const next = new Date(Date.now() + interval).toISOString();
    touchTask(task.id, { next_run_at: next });
    logger.info('runner', `Задача #${task.id}: наступний запуск ${next} (інтервал від завершення прогону)`, { taskId: task.id });
  }

  // Зупинений прогін лишає рядок звіту і файл виводу. Лог сесії не змінюємо.
  finishCancelled(task, runId, startedAt, rawFile, ctx) {
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime());
    finalizeRun(runId, {
      status: 'cancelled',
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      error_message: 'Зупинено вручну',
      raw_log_path: rawFile,
    });
    touchTask(task.id, { last_run_at: finishedAt, last_status: 'cancelled' });
    logger.warn('runner', `Задачу #${task.id} зупинено — звіт #${runId} позначено cancelled, вивід моделі збережено`, ctx);
  }

  // Prune перед КОЖНИМ звітом (успіх і помилка). Скасований запуск нічого не пише.
  saveReport(task, runId, fields, taskPatch) {
    if (this.cancelled.has(task.id)) {
      logger.warn('runner', `Задачу #${task.id} скасовано — звіт #${runId} не зберігаємо`, { taskId: task.id, runId });
      return false;
    }
    prune({});
    finalizeRun(runId, fields);
    if (taskPatch) touchTask(task.id, taskPatch);
    return true;
  }

  sessionLogMax(task) {
    return sessionLogLimit(task, getSetting('session_log_max_tokens', String(config.sessionLogMaxTokens)));
  }

  rollSessionLog(task, { at, runId, status, text }) {
    if (!task.session_log_enabled) return undefined;
    const piece = extractLogEntry(text);
    if (!piece) return task.session_log || '';
    return appendSessionLog(task.session_log || '', `[${at}] run #${runId} ${status}\n${piece}`, this.sessionLogMax(task));
  }

  taskPatch(patch) {
    if (patch.session_log === undefined) {
      const { session_log, ...rest } = patch;
      return rest;
    }
    return patch;
  }

  buildPrompt(task, { cwd, extraDirs, trigger }) {
    const p = [];
    p.push(String(task.prompt || '').trim());
    p.push('---');
    p.push('## Контекст автоматизованого запуску');
    p.push(`- Завдання: "${task.name}" (запуск: ${trigger === 'schedule' ? 'плановий' : 'ручний'})`);
    p.push(`- Робочий каталог (cwd): ${cwd}`);
    if (extraDirs.length > 0) p.push(`- Додаткові робочі каталоги: ${extraDirs.join(', ')}`);
    p.push('');
    p.push("## Пам'ять (стан з попереднього запуску)");
    p.push(task.memory ? task.memory : '(порожня — перший запуск)');
    p.push('');
    p.push('## Правила завершення');
    p.push('1. У фінальному повідомлінні дай структурований звіт: що зроблено, ключові результати, проблеми.');
    p.push(`2. Якщо потрібно передати стан наступному запуску (напр. останні перевірені ревью/ID, timestamp), ВКЛЮЧИ в кінець звіту блок: ${MEMORY_OPEN} ... ${MEMORY_CLOSE} з новим станом.`);
    p.push("3. Якщо стан не змінився — блок пам'яті можеш пропустити.");
    const answered = questions.unconsumedAnswers(task.id);
    if (answered.length) {
      p.push('');
      p.push('## Відповіді на твої попередні питання (ще не використані)');
      for (const a of answered) p.push(`- П: ${a.question}\n  В: ${a.answer}`);
      p.push('Використай ці відповіді й НЕ питай повторно про те, що вже затверджено.');
      questions.markConsumed(answered.map((a) => a.id));
    }
    if (askUserEnabled()) {
      const askScript = path.join(config.appDir, 'scripts', 'ask.mjs').replaceAll('/', '\\');
      p.push('');
      p.push('## Питання до людини (якщо доказів для рішення немає)');
      p.push('Не вгадуй — запитай. Команда блокує прогін і чекає відповіді у браузері:');
      p.push(`  node "${askScript}" --question "Що саме обрати?" --options "Варіант A|Варіант B" --wait 120`);
      p.push('Поки питання відкрите, таймер прогону на паузі (час не згорає). Хелпер виводить JSON: {"status":"answered","answer":"…"} або {"status":"no_answer"}.');
      p.push('Якщо NO_ANSWER — роби найбезпечнішу з варіантів і явно познач у звіті, що рішення ухвалено без людини.');
      p.push(`Якщо шелл/мережа недоступні — заверши звіт блоком: ${questions.QUESTION_OPEN} текст питання\noptions: A | B ${questions.QUESTION_CLOSE} — питання з’явиться в інтерфейсі, а відповідь запустить наступний прогін.`);
    }
    const steerScript = path.join(config.appDir, 'scripts', 'steer.mjs').replaceAll('/', '\\');
    p.push('');
    p.push('## Поправки від людини під час роботи (steering)');
    p.push('Людина може додати підказку, поки ти працюєш. Перевіряй чергу періодично (наприклад, перед кожним великим кроком або після тривалих інструментальних викликів):');
    p.push(`  node "${steerScript}" --wait 60`);
    p.push('Хелпер виводить JSON: {"messages":[{"text":"…"}]} — це інструкції людини, які треба виконати під час роботи; {"messages":[]} — підказок немає (це нормально, продльуй роботу).');
    const logSection = formatLogSection(task, task.session_log_enabled ? this.sessionLogMax(task) : null);
    if (logSection) {
      const closed = closedIssueKeys(task.session_log, getSetting('session_log_issue_prefix', ''));
      if (closed.length) {
        p.push('');
        p.push('## Closed issue keys');
        p.push('These keys already have a decision in the session log. Do not select them again. Do not resume their merge, branch, or worktree.');
        p.push('A key may be taken again only when the automator run itself failed technically (llama.cpp crash, network loss, process error, timeout) and the log has no decision line for that key.');
        p.push(closed.join('\n'));
      }
      p.push('');
      p.push(logSection.trimEnd());
    }
    return p.join('\n');
  }

  summarize(result, task) {
    if (result.status === 'timeout') return `Тайм-аут: виконання перевищило ${task.timeout_sec} c.`;
    if (result.status === 'error') return result.errorMessage ? `Помилка: ${result.errorMessage}` : 'Помилка виконання';
    const text = (result.finalMessage || '').trim();
    return text ? text.slice(0, 300).replace(/\s+/g, ' ').trim() : '(без тексту результату)';
  }
}

export const runner = new Runner();
