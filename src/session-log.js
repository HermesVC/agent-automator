// Ковзний лог сесії між запусками. Оцінка токенів без зовнішнього токенайзера:
// латиниця ~4 символи на токен, решта (зокрема кирилиця) ~2.
export const LOG_OPEN = '<<<LOG>>>';
export const LOG_CLOSE = '<<<END_LOG>>>';
export const DEFAULT_SESSION_LOG_TOKENS = 15000;
export const SESSION_LOG_TOKENS_MIN = 200;
export const SESSION_LOG_TOKENS_MAX = 500000;

export function estimateTokens(text) {
  const s = String(text ?? '');
  let n = 0;
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    n += cp <= 0x7f ? 0.25 : 0.5;
  }
  return Math.ceil(n);
}

export function sessionLogLimit(task, globalTokens) {
  const own = task?.session_log_max_tokens;
  if (own != null && own !== '' && Number.isFinite(Number(own)) && Number(own) > 0) return Math.round(Number(own));
  const g = Number(globalTokens);
  return Number.isFinite(g) && g > 0 ? Math.round(g) : DEFAULT_SESSION_LOG_TOKENS;
}

// Якщо агент дав блок <<<LOG>>>, у лог іде лише він. Інакше — весь фінальний текст.
export function extractLogEntry(finalMessage) {
  const s = String(finalMessage || '');
  const re = /<<<LOG>>>([\s\S]*?)<<<END_LOG>>>/g;
  let last = null;
  let m;
  while ((m = re.exec(s))) last = m[1];
  if (last != null && last.trim()) return last.trim();
  return s.trim();
}

export function trimLogToTokens(text, maxTokens) {
  const max = Math.max(1, Math.round(Number(maxTokens) || DEFAULT_SESSION_LOG_TOKENS));
  let log = String(text || '').replace(/^\n+/, '').replace(/\s+$/, '');
  if (!log || estimateTokens(log) <= max) return log;
  const parts = log.split('\n---\n');
  while (parts.length > 1 && estimateTokens(parts.join('\n---\n')) > max) parts.shift();
  log = parts.join('\n---\n');
  if (estimateTokens(log) <= max) return log;
  let lo = 0;
  let hi = log.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (estimateTokens(log.slice(mid)) > max) lo = mid + 1;
    else hi = mid;
  }
  const nl = log.indexOf('\n', lo);
  if (nl !== -1 && nl < log.length - 1 && estimateTokens(log.slice(nl + 1)) <= max) {
    return log.slice(nl + 1).replace(/^\n+/, '');
  }
  return log.slice(lo);
}

export function appendSessionLog(prev, entry, maxTokens) {
  const body = String(entry || '').trim();
  if (!body) return String(prev || '').trim();
  const block = `---\n${body}`;
  const base = String(prev || '').trim();
  return trimLogToTokens(base ? `${base}\n${block}` : block, maxTokens);
}

export function closedIssueKeys(logText, issuePrefix = '') {
  const closed = new Set();
  const prefix = String(issuePrefix || '').trim();
  // Префікс проєкту — з налаштування (session_log_issue_prefix); без нього —
  // будь-який стандартний Jira-ключ (PROJ-123).
  const keyRe = prefix
    ? new RegExp(`^(${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+)\\s*\\|\\s*(done|ignored|blocked|merge-conflict)\\b`, 'i')
    : /^([A-Z][A-Z0-9]+-\d+)\s*\|\s*(done|ignored|blocked|merge-conflict)\b/i;
  for (const part of String(logText || '').split('\n---\n')) {
    const runStatus = part.match(/run #\d+ (success|error|timeout)/)?.[1];
    if (runStatus === 'error' || runStatus === 'timeout') continue;
    for (const line of part.split('\n')) {
      const key = line.match(keyRe);
      if (key) closed.add(key[1].toUpperCase());
    }
  }
  return [...closed];
}

export function formatLogSection(task, maxTokens) {
  if (!task?.session_log_enabled) return '';
  const log = String(task.session_log || '').trim();
  const used = estimateTokens(log);
  return [
    '## Лог сесії',
    `У тебе є лог попередніх запусків цієї задачі. Зараз у ньому приблизно ${used} токенів із ліміту ${maxTokens}.`,
    'Новий запис дописується в кінець. Якщо ліміт перевищено, початок логу відкидається, а новий текст лишається в кінці.',
    `Щоб покласти в лог стислий запис замість усього звіту, заверши повідомлення блоком ${LOG_OPEN} ... ${LOG_CLOSE}.`,
    log || '(лог порожній — записів ще немає)',
    '',
  ].join('\n');
}
