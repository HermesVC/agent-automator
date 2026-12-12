// Портативний формат задач і налаштувань: експорт (файл) + імпорт (з файлу).
//
// Файл — snake_case, як об'єкти задачі в API: його можна відкрити й поправити вручну.
// свідомо НЕ зберігаємо: id, next_run_at, last_run_at, last_status, approval_pending,
// звіти/логи/питання/підказки — це локальний стан конкретної бази, а не конфігурація.
import * as store from './store.js';
import { config, UI_LANGUAGES } from './config.js';
import { getProvider, listProviders, defaultProviderId, THINKING_LEVELS } from './providers/index.js';
import { SESSION_LOG_TOKENS_MAX, SESSION_LOG_TOKENS_MIN } from './session-log.js';

export const TASK_SCHEMA = 'agent-automator-task/v1';
export const BACKUP_SCHEMA = 'agent-automator-backup/v1';

// Мови інтерфейсу: джерело правди для всього бекенду — config.js (UI беруть список зі /state;
// браузерний public/i18n.js тримає власний LANGS із перекладами — це окреме середовище).
export { UI_LANGUAGES };

// Що саме експортується з задачі. Специфічно: без id і без стану черги.
export const PORTABLE_TASK_FIELDS = [
  'name', 'provider', 'prompt', 'workdirs', 'interval_ms', 'timeout_sec', 'pi_args', 'shell_command',
  'memory', 'session_log_enabled', 'session_log', 'session_log_max_tokens', 'ask_before_run',
  'pre_script', 'post_script', 'thinking_level', 'run_mode', 'enabled',
];

// Поля налаштувань, які можна переносити. Шляхи до бінаріїв (node, cli.js, cursor-agent…)
// НЕ переносимо: вони прив'язані до конкретної машини й зобов'язали б ламати чужу машину.
export const PORTABLE_SETTINGS = ['retentionDays', 'maxConcurrent', 'sessionLogMaxTokens', 'askUserEnabled', 'language'];

// ---------- валідація задачі (той самий код для API та для імпорту) ----------

export function validateTask(body) {
  const name = String(body?.name ?? '').trim();
  if (!name || name.length > 200) return 'Вкажи назву задачі (1–200 символів)';
  const provider = String(body?.provider ?? '').trim() || defaultProviderId();
  if (!getProvider(provider)) return `Невідомий провайдер: "${provider}". Доступні: ${listProviders().map((p) => p.id).join(', ')}`;
  const prompt = String(body?.prompt ?? '');
  if (!prompt.trim()) return 'Вкажи промпт для агента';
  let workdirs = body?.workdirs;
  if (typeof workdirs === 'string') workdirs = workdirs.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!Array.isArray(workdirs) || workdirs.length === 0) return 'Вкажи хоча б один робочий каталог';
  workdirs = workdirs.map((s) => String(s).trim()).filter(Boolean);
  const intervalMs = Number(body?.intervalMs);
  if (!Number.isFinite(intervalMs) || intervalMs < 10000 || intervalMs > 365 * 86400000) return 'Інтервал: число від 10 с до 365 днів (у мілісекундах)';
  const timeoutSec = Number(body?.timeoutSec ?? 3600);
  if (!Number.isFinite(timeoutSec) || timeoutSec < 10 || timeoutSec > 86400) return 'Тайм-аут: від 10 с до 86400 с';
  let sessionLogMax = null;
  if (body?.sessionLogMaxTokens !== undefined && body?.sessionLogMaxTokens !== null && body?.sessionLogMaxTokens !== '') {
    const n = Number(body.sessionLogMaxTokens);
    if (!Number.isFinite(n) || n < SESSION_LOG_TOKENS_MIN || n > SESSION_LOG_TOKENS_MAX) {
      return `Ліміт лога сесії: ${SESSION_LOG_TOKENS_MIN}…${SESSION_LOG_TOKENS_MAX} токенів або порожньо (глобальне значення)`;
    }
    sessionLogMax = Math.round(n);
  }
  const preScript = String(body?.preScript ?? '');
  if (preScript.length > 4000) return 'Пре-скрипт: максимум 4000 символів';
  const postScript = String(body?.postScript ?? '');
  if (postScript.length > 4000) return 'Пост-скрипт: максимум 4000 символів';
  // «auto» = не передавати агенту нічого (його власний дефолт). Невідомий рівень = auto, а не «вгадали за користувача».
  const thinkingLevel = THINKING_LEVELS.includes(body?.thinkingLevel) ? body.thinkingLevel : 'auto';
  // rpc — тільки для pi (живе втручання); для решти провайдерів значення не впливає на запуск.
  const runMode = body?.runMode === 'rpc' ? 'rpc' : 'json';
  return {
    name,
    provider,
    prompt,
    workdirs,
    interval_ms: Math.round(intervalMs),
    timeout_sec: Math.round(timeoutSec),
    pi_args: String(body?.piArgs ?? ''),
    shell_command: String(body?.shellCommand ?? ''),
    memory: String(body?.memory ?? ''),
    session_log_enabled: !!body?.sessionLogEnabled,
    session_log: String(body?.sessionLog ?? body?.session_log ?? ''),
    session_log_max_tokens: sessionLogMax,
    ask_before_run: !!body?.askBeforeRun,
    pre_script: preScript,
    post_script: postScript,
    thinking_level: thinkingLevel,
    run_mode: runMode,
    enabled: body?.enabled === undefined ? true : !!body.enabled,
  };
}

// ---------- експорт ----------

function bool(v) {
  return v === true || v === 1 || v === '1';
}

// Числові поля задачі — для них відсутній value означає 0, не ''.
const NUMERIC_TASK_FIELDS = ['interval_ms', 'timeout_sec'];

// Знімок задачі: лише портативні поля, у зрозумілих типах.
export function taskSnapshot(t) {
  const out = {};
  for (const f of PORTABLE_TASK_FIELDS) {
    if (f === 'workdirs') out.workdirs = Array.isArray(t.workdirs) ? t.workdirs : [];
    else if (f === 'session_log_enabled' || f === 'ask_before_run' || f === 'enabled') out[f] = bool(t[f]);
    else if (f === 'session_log_max_tokens') out[f] = t[f] ?? null;
    else out[f] = t[f] ?? (NUMERIC_TASK_FIELDS.includes(f) ? 0 : '');
  }
  return out;
}

export function buildTaskExport(task) {
  return { schema: TASK_SCHEMA, exportedAt: new Date().toISOString(), task: taskSnapshot(task) };
}

export function settingsSnapshot() {
  return {
    retentionDays: Number(store.getSetting('retention_days', '90')),
    maxConcurrent: Number(store.getSetting('max_concurrent', '1')),
    sessionLogMaxTokens: Number(store.getSetting('session_log_max_tokens', String(config.sessionLogMaxTokens))),
    askUserEnabled: store.getSetting('ask_user_enabled', null) === null ? !!config.askUser : store.getSetting('ask_user_enabled') === '1',
    language: store.getSetting('ui_language', config.language),
    // для довідку: шляхи в файл потрапляють, але імпорт їх НЕ застосовує
    binaries: {
      cursor: store.getSetting('cursor_bin', config.binaries.cursor),
      codex: store.getSetting('codex_bin', config.binaries.codex),
      claude: store.getSetting('claude_bin', config.binaries.claude),
    },
    piNode: store.getSetting('pi_node', config.pi.node),
    piCli: store.getSetting('pi_cli', config.pi.cli),
    defaultProvider: defaultProviderId(),
  };
}

export function buildBackup() {
  return {
    schema: BACKUP_SCHEMA,
    exportedAt: new Date().toISOString(),
    app: 'agent-automator',
    settings: settingsSnapshot(),
    tasks: store.listTasks().map(taskSnapshot),
  };
}

// ---------- імпорт ----------

// snake_case (файл) → camelCase (валідатор/API)
function toApiBody(raw) {
  return {
    name: raw?.name,
    provider: raw?.provider,
    prompt: raw?.prompt,
    workdirs: raw?.workdirs,
    intervalMs: raw?.interval_ms,
    timeoutSec: raw?.timeout_sec,
    piArgs: raw?.pi_args,
    shellCommand: raw?.shell_command,
    memory: raw?.memory,
    sessionLogEnabled: raw?.session_log_enabled,
    sessionLogMaxTokens: raw?.session_log_max_tokens,
    sessionLog: raw?.session_log,
    askBeforeRun: raw?.ask_before_run,
    preScript: raw?.pre_script,
    postScript: raw?.post_script,
    thinkingLevel: raw?.thinking_level,
    runMode: raw?.run_mode,
    enabled: raw?.enabled,
  };
}

// Приймаємо і повний бекап, і одиночну експорт-задачу — визначаємо по schema.
export function parsePayload(payload) {
  if (!payload || typeof payload !== 'object') return { error: 'Порожній файл: очікується JSON з експортом автоматора' };
  const schema = String(payload.schema || '');
  if (schema === TASK_SCHEMA || (!schema && payload.task && typeof payload.task === 'object')) {
    if (!payload.task) return { error: 'У файлі задачі немає поля "task"' };
    return { tasks: [payload.task], settings: null };
  }
  if (schema === BACKUP_SCHEMA || Array.isArray(payload.tasks)) {
    const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    if (!tasks.length) return { error: 'У файлі немає жодної задачі' };
    return { tasks, settings: payload.settings && typeof payload.settings === 'object' ? payload.settings : null };
  }
  return { error: `Незнайомий формат (schema="${schema || '—'}"). Очікується ${TASK_SCHEMA} або ${BACKUP_SCHEMA}` };
}

// Застосовуємо лише переносимі налаштування; шляхи до бінаріїв свідомо ігноруємо.
// Невідома мова — це помилка (як у PUT /api/settings), а не тихий пропуск.
function applySettings(s) {
  const applied = {};
  const skipped = [];
  const errors = [];
  const num = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const retention = num(s.retentionDays);
  if (retention !== null && retention >= 1 && retention <= 3650) { store.setSetting('retention_days', String(retention)); applied.retentionDays = retention; }
  const conc = num(s.maxConcurrent);
  if (conc !== null && conc >= 1 && conc <= 8) { store.setSetting('max_concurrent', String(conc)); applied.maxConcurrent = conc; }
  const slog = num(s.sessionLogMaxTokens);
  if (slog !== null && slog >= SESSION_LOG_TOKENS_MIN && slog <= SESSION_LOG_TOKENS_MAX) { store.setSetting('session_log_max_tokens', String(slog)); applied.sessionLogMaxTokens = slog; }
  if (s.askUserEnabled !== undefined) { store.setSetting('ask_user_enabled', s.askUserEnabled ? '1' : '0'); applied.askUserEnabled = !!s.askUserEnabled; }
  // Увага: цю перевірку дзеркалить перед-валідація мови в importPayload — атомарність F4 тримається
  // на тому, що жодна помилка не виникає ПІСЛЯ змін у БД. Додаєш тут новий error-branch — додай і туди.
  if (s.language !== undefined) {
    if (UI_LANGUAGES.includes(String(s.language))) {
      store.setSetting('ui_language', String(s.language));
      applied.language = String(s.language);
    } else {
      errors.push(`language: невідома мова "${s.language}" (доступні: ${UI_LANGUAGES.join(', ')})`);
    }
  }
  for (const k of ['binaries', 'piNode', 'piCli', 'defaultProvider']) if (s[k] !== undefined) skipped.push(k);
  return { applied, skippedPaths: skipped, errors };
}

// mode: 'merge' (додати; конфлікт за назвою → skip або overwrite) | 'replace' (зняти всі задачі й поставити з файлу)
// АТОМНО: валідуємо увесь файл (задачі + мову налаштувань) ПЕРЕД будь-якими змінами в БД —
// невалідний файл не руйнує наявні задачі (replace видаляє лише коли файл повністю валідний).
export function importPayload(payload, { mode = 'merge', onConflict = 'skip', confirm = false } = {}) {
  const parsed = parsePayload(payload);
  if (parsed.error) return { ok: false, errors: [{ name: '—', error: parsed.error }], created: [], updated: [], skipped: [] };
  if (mode !== 'merge' && mode !== 'replace') {
    return { ok: false, errors: [{ name: '—', error: `Невідомий режим імпорту: ${mode}` }], created: [], updated: [], skipped: [] };
  }
  if (mode === 'replace' && !confirm) {
    return { ok: false, errors: [{ name: '—', error: 'replace видаляє ВСІ задачі з бази — потрібне підтвердження (confirm)' }], created: [], updated: [], skipped: [] };
  }

  const prepared = [];
  const errors = [];
  parsed.tasks.forEach((raw, i) => {
    const label = String(raw?.name || `#${i + 1}`);
    const data = validateTask(toApiBody(raw));
    if (typeof data === 'string') {
      errors.push({ name: label, error: data });
      return;
    }
    prepared.push(data);
  });
  if (parsed.settings && parsed.settings.language !== undefined && !UI_LANGUAGES.includes(String(parsed.settings.language))) {
    errors.push({ name: 'settings', error: `language: невідома мова "${parsed.settings.language}" (доступні: ${UI_LANGUAGES.join(', ')})` });
  }
  if (errors.length) {
    return { ok: false, mode, created: [], updated: [], skipped: [], errors, settings: null };
  }

  const summary = { ok: true, mode, created: [], updated: [], skipped: [], errors: [], settings: null };
  if (mode === 'replace') {
    for (const t of store.listTasks()) store.deleteTask(t.id);
    summary.replacedTasks = true;
  }

  for (const data of prepared) {
    const existing = store.listTasks().find((t) => t.name === data.name);
    if (existing && mode === 'merge') {
      if (onConflict === 'overwrite') {
        store.updateTask(existing.id, data);
        summary.updated.push(data.name);
      } else {
        summary.skipped.push({ name: data.name, reason: 'duplicate_name' });
      }
      continue;
    }
    const created = store.createTask(data);
    summary.created.push(created.name);
  }

  if (parsed.settings) {
    const st = applySettings(parsed.settings);
    summary.settings = st;
    for (const e of st.errors || []) summary.errors.push({ name: 'settings', error: e });
  }
  summary.ok = summary.errors.length === 0;
  return summary;
}

// Безпечне ім'я файлу для завантаження (ім'я задачі може бути кірилицею/з пробілами)
export function safeFilename(name, prefix = 'task') {
  const slug = String(name || '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${prefix}-${slug || 'untitled'}.json`;
}
