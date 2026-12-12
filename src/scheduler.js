// Розкладчик: кожен tick перевіряє задачі та запускає ті, що «за цу» (next_run_at <= now).
import { listTasks, touchTask } from './store.js';
import { logger } from './log.js';
import { prune } from './prune.js';
import { runner } from './runner.js';
import { expireStale } from './questions.js';

const TICK_MS = 5000;
let timer = null;
let pruneTimer = null;

export function startScheduler() {
  stopScheduler();
  runner.refreshSettings();
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  setTimeout(tick, 2000);
  // Запас безпеки: повне прибирання раз на годину (основне — перед кожним звітним записом)
  pruneTimer = setInterval(() => {
    try { prune({}); } catch (e) { logger.error('scheduler', `Прибирання не виконано: ${e.message}`); }
  }, 3600000);
  pruneTimer.unref?.();
  logger.info('scheduler', `Розкладчик запущений (tick=${TICK_MS / 1000}с, concurrency=${runner.maxConcurrent})`);
}

export function stopScheduler() {
  if (timer) { clearInterval(timer); timer = null; }
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
}

export function tick() {
  // Питання, які ніхто не забрав (агент помер, сервер перезапустили), закриваємо самі —
  // інакше прогон завис би на паузі назавжди.
  try {
    const expired = expireStale();
    if (expired > 0) logger.warn('scheduler', `Протерміновано відкритих питань: ${expired}`);
  } catch (e) {
    logger.error('scheduler', `Не вдалося закрити протерміновані питання: ${e.message}`);
  }
  let tasks;
  try {
    tasks = listTasks();
  } catch (e) {
    logger.error('scheduler', `Не вдалося прочитати задачі: ${e.message}`);
    return;
  }
    const now = Date.now();
    for (const task of tasks) {
      if (!task.enabled) continue;
      // Поки прогін іде, інтервал не тікає. Наступний строк ставить runner після завершення.
      if (runner.isTaskActive(task.id)) continue;
      // Очікування підтвердження: інтервал стоїть, повторно в чергу не ставимо.
      if (task.approval_pending) continue;
      if (!task.next_run_at) {
        // Немає строку після вже існуючого запуску — процес помер посеред прогону. Беремо зараз.
        if (task.last_run_at) {
          if (task.ask_before_run) {
            // Запуск, який має питати, після рестарту сам собою не стартує — на підтвердження.
            touchTask(task.id, { approval_pending: 1 });
            logger.warn('scheduler', `Задача #${task.id} "${task.name}": немає next_run_at після попереднього запуску, а запуск має питати — ставимо на підтвердження`, { taskId: task.id });
          } else {
            logger.warn('scheduler', `Задача #${task.id} "${task.name}": немає next_run_at після попереднього запуску — ставимо в чергу`, { taskId: task.id });
            runner.enqueue(task, 'schedule');
          }
        } else {
          touchTask(task.id, { next_run_at: new Date(now + task.interval_ms).toISOString() });
          logger.info('scheduler', `Задача #${task.id} "${task.name}": перший запуск через ${task.interval_ms / 1000}s`, { taskId: task.id });
        }
        continue;
      }
      const due = new Date(task.next_run_at).getTime();
      if (due > now) continue;
      if (task.ask_before_run) {
        touchTask(task.id, { approval_pending: 1, next_run_at: null });
        logger.info('scheduler', `Задача #${task.id} "${task.name}": строк настав, очікуємо підтвердження. Таймер на паузі.`, { taskId: task.id });
        continue;
      }
      const overdue = Math.round((now - due) / 1000);
      logger.info('scheduler', `⏰ Задача #${task.id} "${task.name}" по завершенню (прострочено на ${overdue}s) — в чергу`, { taskId: task.id });
      runner.enqueue(task, 'schedule');
    }
}
