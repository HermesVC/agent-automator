// Agent Automator — UI (vanilla JS, polling).
import { pickInterval } from './interval.js';
import { tx } from './i18n.js';
import { OUTPUT_KINDS, defaultOutputKinds, expandOutputBlock, selectOutputBlocks } from './output-view.js';
import {
  markSeeded, notificationState, notifyApproval, notifyNewQuestions, notifyRunFinished,
  renderQuestions, requestPermission, setTitleBase,
} from './questions-ui.js';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const api = {
  async req(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },
  get: (u) => api.req('GET', u),
  post: (u, b) => api.req('POST', u, b === undefined ? {} : b),
  put: (u, b) => api.req('PUT', u, b),
  del: (u) => api.req('DELETE', u),
};

const S = {
  data: null,
  online: false,
  taskId: null,
  tab: 'reports',
  reports: [],
  selectedRunId: null,
  report: null,
  editing: null,
  logs: { afterId: 0, lines: [], levels: { debug: true, info: true, warn: true, error: true }, runId: '', auto: true, busy: false, loaded: false },
  output: { runId: null, offset: 0, follow: true, blocks: [], sort: 'asc', kinds: defaultOutputKinds() },
  questions: [],
};
const MAX_LOG_LINES = 3000;
let viewKey = '';
let listSig = '';
let logGen = 0;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, isErr = true) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (isErr ? ' err' : '');
  setTimeout(() => (t.className = 'toast'), 4500);
}

function fmtRel(iso) {
  if (iso === 'pending') return 'очікує підтвердження';
  if (!iso) return '—';
  const d = new Date(iso).getTime() - Date.now();
  const a = Math.abs(d);
  let txt;
  if (a < 60000) txt = `${Math.round(a / 1000)} с`;
  else if (a < 3600000) txt = `${Math.round(a / 60000)} хв`;
  else if (a < 86400000) txt = `${Math.round(a / 3600000)} год`;
  else txt = `${Math.round(a / 86400000)} дн`;
  return d > 0 ? `через ${txt}` : `${txt} тому`;
}
function fmtDur(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} х ${s % 60} с`;
  return `${Math.floor(m / 60)} год ${m % 60} х`;
}
function fmtInterval(ms) {
  const s = ms / 1000;
  if (s % 86400 === 0 && s >= 86400) return `${s / 86400} дн`;
  if (s % 3600 === 0 && s >= 3600) return `${s / 3600} год`;
  if (s % 60 === 0) return `${s / 60} хв`;
  return `${Math.round(s)} с`;
}
const STATUS = {
  running: ['⏳ виконується', 'st-running'],
  success: ['✓ успіх', 'st-success'],
  error: ['✖ помилка', 'st-error'],
  timeout: ['⏱ тайм-аут', 'st-timeout'],
  skipped: ['⊘ пропущено', 'st-skipped'],
  cancelled: ['■ зупинено', 'st-timeout'],
};
function statusChip(s) {
  const [t, c] = STATUS[s] || [s || 'ще не запускалась', 'st-none'];
  return `<span class="status ${c}">${t}</span>`;
}

// ---------- основний рендер ----------

function taskListSig(tasks) {
  return tasks.map((t) => [t.id, t.name, t.provider, t.enabled ? 1 : 0, t.active ? 1 : 0, t.session_log_enabled ? 1 : 0, t.ask_before_run ? 1 : 0, t.approval_pending ? 1 : 0, t.last_status || '', t.next_run_at || '', t.interval_ms].join('\u001f')).join('\u001e');
}

function tickRels() {
  for (const el of $$('[data-rel]')) el.textContent = fmtRel(el.dataset.rel || '');
}

async function refresh() {
  try {
    S.data = await api.get('/api/state');
    S.online = true;
    render();
    syncNotifications(S.data);
  } catch {
    S.online = false;
    const d = $('#server-status');
    if (d) d.className = 'dot bad';
  }
}

// ---------- питання агентів + сповіщення ----------

async function loadQuestions() {
  try {
    const r = await api.get('/api/questions?status=pending');
    S.questions = r.questions || [];
    renderQuestions($('#questions'), S.questions, { onAnswer: answerQuestion, onDismiss: dismissQuestion });
    const byId = new Map((S.data?.tasks || []).map((t) => [t.id, t]));
    notifyNewQuestions(S.questions, byId);
  } catch {
    /* сервер недоступний — refresh() уже покаже */
  }
}

async function answerQuestion(id, answer) {
  if (!answer) { toast('Порожня відповідь'); return; }
  try {
    const r = await api.post(`/api/questions/${id}/answer`, { answer });
    toast(r.followUpStarted ? 'Відповідь прийнято — запущено прогін ✓' : 'Відповідь прийнято ✓', false);
    await loadQuestions();
    refresh();
  } catch (e) {
    toast(e.message);
    loadQuestions();
  }
}

async function dismissQuestion(id) {
  try {
    await api.post(`/api/questions/${id}/dismiss`);
    toast('Питання закрито без відповіді — агент продовжує', false);
    await loadQuestions();
  } catch (e) {
    toast(e.message);
  }
}

function syncNotifications(data) {
  const tasks = data?.tasks || [];
  for (const t of tasks) {
    notifyRunFinished(t);
    notifyApproval(t);
  }
  markSeeded();
}

function syncNotifyButton() {
  const btn = $('#btn-notify');
  if (!btn) return;
  const st = notificationState();
  if (!st.supported) { btn.textContent = '🔅 без сповіщень'; btn.disabled = true; return; }
  btn.textContent = st.permission === 'granted' ? '🔔 сповіщення увімкнено' : '🔔 дозволити сповіщення';
  btn.classList.toggle('primary', st.permission !== 'granted');
}

function render() {
  const dot = $('#server-status');
  if (dot) dot.className = 'dot ' + (S.online ? 'ok' : 'bad');
  const clock = $('#clock');
  if (clock) clock.textContent = new Date().toLocaleTimeString();
  if (!S.data) return;
  if (S.taskId !== null && !S.data.tasks.find((t) => t.id === S.taskId)) {
    S.taskId = null;
    viewKey = '';
  }
  if (S.taskId === null) {
    const sig = taskListSig(S.data.tasks);
    if (viewKey !== 'list' || sig !== listSig) {
      viewKey = 'list';
      listSig = sig;
      $('#main').innerHTML = tasksView();
    }
    tickRels();
    return;
  }
  const key = `task:${S.taskId}:${S.tab}`;
  const task = S.data.tasks.find((t) => t.id === S.taskId);
  if (viewKey !== key) {
    viewKey = key;
    listSig = '';
    S._detailActive = !!task?.active;
    $('#main').innerHTML = detailView();
    if (S.tab === 'reports') renderReportsAsync();
    if (S.tab === 'logs') loadLogs();
    if (S.tab === 'output') openOutput();
    tickRels();
    return;
  }
  const prevActive = S._detailActive;
  S._detailActive = !!task?.active;
  patchDetail(prevActive, task);
}

function patchDetail(prevActive, task) {
  if (!task) return;
  const status = task.active ? 'running' : (task.last_status || 'none');
  const st = $('#d-status');
  if (st) st.innerHTML = statusChip(status);
  const rel = $('#d-next');
  if (rel) rel.dataset.rel = task.approval_pending ? 'pending' : (task.next_run_at || '');
  const btn = $('#d-run');
  if (btn) btn.disabled = !!task.active;
  const stop = $('#d-stop');
  if (stop) stop.hidden = !task.active;
  const approval = $('#d-approval');
  if (approval) approval.hidden = !task.approval_pending;
  tickRels();
  if (S.tab === 'reports' && prevActive !== !!task.active) renderReportsAsync();
}

function tasksView() {
  if (!S.data.tasks.length) {
    return `<div class="empty">Завдань поки що немає.<br><button class="btn primary" data-act="new-task">+ Створити перше завдання</button></div>`;
  }
  return `<div class="task-grid">${S.data.tasks.map(taskCard).join('')}</div>`;
}

function taskCard(t) {
  return `<div class="card${t.active ? ' active' : ''}" data-task="${t.id}">
    <div class="card-top">
      <span class="card-name" title="${esc(t.name)}">${esc(t.name)}</span>
      <span class="chip">${esc(t.provider)}</span>
      ${t.session_log_enabled ? '<span class="chip">лог</span>' : ''}
      ${t.ask_before_run ? '<span class="chip">питати</span>' : ''}
      ${t.approval_pending ? '<span class="chip off">очікує</span>' : ''}
      ${t.enabled ? '' : '<span class="chip off">вимкнена</span>'}
    </div>
    <div class="card-meta">
      <span title="Інтервал">⏱ ${fmtInterval(t.interval_ms)}</span>
      <span title="Наступний запуск">⏭ <span data-rel="${t.approval_pending ? 'pending' : esc(t.next_run_at || '')}">${esc(t.approval_pending ? 'очікує підтвердження' : fmtRel(t.next_run_at))}</span></span>
      ${t.last_status ? statusChip(t.last_status) : '<span class="status st-none">ще не запускалась</span>'}
    </div>
    ${approvalBar(t)}
    <div class="card-actions">
      <button class="btn small" data-act="run" data-task="${t.id}" ${t.active ? 'disabled' : ''}>▶ Запустити</button>
      ${t.active ? `<button class="btn small danger" data-act="stop" data-task="${t.id}">■ Зупинити</button>` : ''}
      <button class="btn small" data-act="open" data-task="${t.id}">Відкрити</button>
      <button class="btn small" data-act="edit" data-task="${t.id}">✎</button>
      <button class="btn small danger" data-act="del" data-task="${t.id}">🗑</button>
      <span class="spacer"></span>
      <label class="switch" title="Плановий запуск увімкнено/вимкнено"><input type="checkbox" data-act="toggle" data-task="${t.id}" ${t.enabled ? 'checked' : ''}><span></span></label>
    </div>
  </div>`;
}

function approvalBar(t) {
  if (!t.approval_pending) return '';
  return `<div class="approval">
    <span>Потрібен прогін. Таймер на паузі, поки немає відповіді.</span>
    <button class="btn small primary" data-act="approve" data-task="${t.id}">Підтвердити</button>
    <button class="btn small" data-act="postpone" data-task="${t.id}">Відкласти</button>
  </div>`;
}

function detailView() {
  const t = S.data.tasks.find((x) => x.id === S.taskId);
  if (!t) return '';
  const status = t.active ? 'running' : t.last_status || 'none';
  return `<div class="detail-head">
    <button class="btn" data-act="back">← Назад</button>
    <h2>${esc(t.name)} <span class="chip">${esc(t.provider)}</span> <span id="d-status">${statusChip(status)}</span></h2>
    <div class="detail-meta">
      <span>⏱ ${fmtInterval(t.interval_ms)}</span>
      <span>⏭ <span id="d-next" data-rel="${t.approval_pending ? 'pending' : esc(t.next_run_at || '')}">${esc(t.approval_pending ? 'очікує підтвердження' : fmtRel(t.next_run_at))}</span></span>
      <span>⌛ тайм-аут ${t.timeout_sec} с</span>
      <span>📁 ${esc((t.workdirs || []).join(', '))}</span>
      ${t.last_run_at ? `<span>останній запуск: ${new Date(t.last_run_at).toLocaleString()}</span>` : ''}
      <span class="spacer"></span>
      <button class="btn small" id="d-run" data-act="run" data-task="${t.id}" ${t.active ? 'disabled' : ''}>▶ Запустити зараз</button>
      <button class="btn small danger" id="d-stop" data-act="stop" data-task="${t.id}" ${t.active ? '' : 'hidden'}>■ Зупинити</button>
      <button class="btn small" data-act="edit" data-task="${t.id}">✎ Редагувати</button>
    </div>
    <div class="approval" id="d-approval" ${t.approval_pending ? '' : 'hidden'}>
      <span>Потрібен прогін. Таймер на паузі, поки немає відповіді.</span>
      <button class="btn small primary" data-act="approve" data-task="${t.id}">Підтвердити</button>
      <button class="btn small" data-act="postpone" data-task="${t.id}">Відкласти</button>
    </div>
    <div class="tabs">
      <button class="tab${S.tab === 'reports' ? ' active' : ''}" data-tab="reports">📄 Звіти</button>
      <button class="tab${S.tab === 'output' ? ' active' : ''}" data-tab="output">💬 Вивід</button>
      <button class="tab${S.tab === 'logs' ? ' active' : ''}" data-tab="logs">📜 Логи</button>
    </div>
  </div>
  <div id="tab-content">${S.tab === 'reports' ? reportsSkeleton() : S.tab === 'output' ? outputSkeleton() : logsView(t)}</div>`;
}

// ---------- звіти ----------

function reportsSkeleton() {
  return `<div class="muted" id="reports-placeholder">Завантаження звітів…</div>`;
}

async function renderReportsAsync() {
  try {
    S.reports = (await api.get(`/api/tasks/${S.taskId}/reports?limit=100`)).reports;
  } catch {
    S.reports = [];
  }
  const box = $('#tab-content');
  const main = $('#main');
  if (!box || S.tab !== 'reports' || S.taskId === null) return;
  box.innerHTML = reportsView();
}

function reportsView() {
  if (!S.reports.length && !S.selectedRunId) {
    return '<div class="muted">Звітів поки що немає — запусти задачу кнопкою «▶ Запустити».</div>';
  }
  let html = `<table class="reports">
    <thead><tr><th>Звіт</th><th>Час</th><th>Статус</th><th>Запуск</th><th>Тривалість</th><th>Короткий висновок</th><th>Exit</th></tr></thead>
    <tbody>
      ${S.reports.map((r) => `<tr data-run="${r.id}">
        <td>#${r.id}</td>
        <td>${r.started_at ? new Date(r.started_at).toLocaleString() : '—'}</td>
        <td>${statusChip(r.status)}</td>
        <td>${r.triggered_by === 'schedule' ? 'план' : 'ручний'}</td>
        <td>${fmtDur(r.duration_ms)}</td>
        <td class="summary" title="${esc(r.summary || '')}">${esc(r.summary || '')}</td>
        <td>${r.exit_code ?? '—'}</td>
      </tr>`).join('')}
    </tbody>
  </table>`;
  if (S.selectedRunId) html += reportPanel();
  return html;
}

function reportPanel() {
  const r = S.report;
  if (!r) return '';
  const rep = r.report || {};
  const usage = rep.usage || r.usage || null;
  const meta = (k, v) => v === null || v === undefined || v === '' ? '' : `<div><span class="k">${k}: </span>${esc(String(v))}</div>`;
  return `<div class="report">
    <div class="report-head">
      <b>Звіт #${r.id}</b>
      ${statusChip(r.status)}
      <span class="muted">запуск: ${r.triggered_by === 'schedule' ? 'плановий' : 'ручний'} · ${esc(rep.agent || '')}</span>
      <span class="spacer"></span>
      <button class="btn small" data-act="close-report">✕ Закрити</button>
    </div>
    <div class="meta-grid">
      ${meta('Початок', r.started_at && new Date(r.started_at).toLocaleString())}
      ${meta('Завершення', r.finished_at && new Date(r.finished_at).toLocaleString())}
      ${meta('Тривалість', fmtDur(r.duration_ms))}
      ${meta('Exit code', r.exit_code ?? '—')}
      ${meta('Stop reason', r.stop_reason || '—')}
      ${meta('Подій', r.events_count ?? '—')}
      ${usage ? meta('Токени (всього)', usage.totalTokens ?? '—') : ''}
      ${r.raw_log_path ? meta('Сирі події (JSONL)', r.raw_log_path) : ''}
    </div>
    ${r.error_message ? `<div class="block err"><b>Помилка</b><pre>${esc(r.error_message)}</pre></div>` : ''}
    <div class="block"><b>Фінальний звіт агента</b><pre>${esc(r.final_message || '(немає тексту)')}</pre></div>
    ${rep.memoryAfter ? `<div class="block"><b>Пам'ять після запуску</b><pre>${esc(rep.memoryAfter)}</pre></div>` : ''}
    <details><summary>Повний промпт, який отримав агент</summary><pre>${esc(rep.prompt || '')}</pre></details>
  </div>`;
}

async function openReport(runId) {
  S.selectedRunId = runId;
  S.report = null;
  try {
    S.report = (await api.get(`/api/runs/${runId}`)).run;
  } catch (e) {
    toast(e.message);
  }
  const box = $('#tab-content');
  if (box && S.tab === 'reports') box.innerHTML = reportsView();
}

// ---------- логи ----------

function logsView(t) {
  const L = S.logs;
  const runOpts = S.reports.length
    ? S.reports.map((r) => `<option value="${r.id}" ${String(L.runId) === String(r.id) ? 'selected' : ''}>#${r.id} · ${r.status} · ${new Date(r.started_at || 0).toLocaleTimeString()}</option>`).join('')
    : '';
  return `<div class="logs-toolbar">
    <span class="muted">Рівні:</span>
    ${['debug', 'info', 'warn', 'error'].map((lv) => `<label class="lvl"><input type="checkbox" data-lvl="${lv}" ${L.levels[lv] ? 'checked' : ''}> ${lv}</label>`).join(' ')}
    <span class="muted">Запуск:</span>
    <select data-act="log-run"><option value="">всі</option>${runOpts}</select>
    <label class="muted"><input type="checkbox" data-act="log-auto" ${L.auto ? 'checked' : ''}> авто-скрол</label>
    <span class="muted" style="margin-left:auto">показується ${L.lines.length.toLocaleString()} рядків</span>
    <button class="btn small" data-act="clear-logs">Очистити перегляд</button>
  </div>
  <div class="log-view" id="log-view"></div>`;
}

function renderLogView() {
  const el = $('#log-view');
  if (!el) return;
  const L = S.logs;
  const lines = L.lines.filter((l) => L.levels[l.level]);
  const prevScroll = el.scrollTop;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 60;
  el.innerHTML = lines
    .map(
      (l) => `<div class="logline">
        <span class="lts">${new Date(l.ts).toLocaleTimeString()}</span>
        <span class="llv ${l.level}">${l.level}</span>
        <span class="lsrc">${esc(l.source)}</span>
        <span class="lmsg">${esc(l.message)}</span>
      </div>`
    )
    .join('');
  if (L.auto && (nearBottom || lines.length < 50)) el.scrollTop = el.scrollHeight;
  else el.scrollTop = prevScroll;
}

async function loadLogs() {
  const gen = ++logGen;
  const L = S.logs;
  const taskId = S.taskId;
  const runId = L.runId;
  L.lines = [];
  L.afterId = 0;
  L.loaded = false;
  if (taskId === null) return;
  try {
    const runQ = runId ? `&run_id=${encodeURIComponent(runId)}` : '';
    const d = await api.get(`/api/logs?task_id=${taskId}${runQ}&limit=200&latest=1`);
    if (gen !== logGen || S.tab !== 'logs' || S.taskId !== taskId) return;
    L.lines = d.logs;
    L.afterId = d.logs.length ? d.logs[d.logs.length - 1].id : Number(d.lastId || 0);
    renderLogView();
  } catch { /* сервер недоступний */ }
  finally { L.loaded = true; }
}

async function pollLogs() {
  const L = S.logs;
  if (S.taskId === null || S.tab !== 'logs' || L.busy || !$('#log-view')) return;
  // Поки перша сторінка не завантажена, не опитуємо: інакше after_id=0
  // витягне найстаріші рядки замість хвоста. Але і порожній журнал не блокує
  // подальше опитування — нові рядки мають з'являться живцем.
  if (!L.loaded) return;
  const gen = logGen;
  const taskId = S.taskId;
  const runId = L.runId;
  L.busy = true;
  try {
    const url = `/api/logs?task_id=${taskId}${runId ? `&run_id=${encodeURIComponent(runId)}` : ''}&after_id=${L.afterId}&limit=500`;
    const d = await api.get(url);
    if (gen !== logGen || S.taskId !== taskId || S.tab !== 'logs' || S.logs.runId !== runId) return;
    if (d.logs.length) {
      L.lines.push(...d.logs);
      if (L.lines.length > MAX_LOG_LINES) L.lines = L.lines.slice(-MAX_LOG_LINES);
      L.afterId = d.logs[d.logs.length - 1].id;
      renderLogView();
    }
  } catch { /* ігноруємо, наступний цикл */ }
  finally { L.busy = false; }
}

// ---------- дії ----------

function openTask(id) {
  S.taskId = id;
  S.tab = 'reports';
  S.reports = [];
  S.selectedRunId = null;
  S.report = null;
  S.logs.runId = '';
  S.logs.lines = [];
  S.logs.afterId = 0;
  S.output = freshOutput();
  logGen++;
  render();
}

function backToList() {
  S.taskId = null;
  S.reports = [];
  S.selectedRunId = null;
  S.report = null;
  render();
}

async function runTask(id) {
  const t = S.data?.tasks?.find((x) => x.id === id);
  if (t) t.active = true;
  if (S.taskId === id) {
    S.tab = 'output';
    S.output = freshOutput();
    viewKey = '';
  }
  render();
  try {
    await api.post(`/api/tasks/${id}/run`);
    toast('Запущено ✓', false);
    refresh();
  } catch (e) {
    if (t) t.active = false;
    toast(e.message);
    refresh();
  }
}

async function toggleTask(id, enabled) {
  try {
    await api.post(`/api/tasks/${id}/enable`, { enabled });
    refresh();
  } catch (e) {
    toast(e.message);
  }
}

async function approveTask(id) {
  try {
    await api.post(`/api/tasks/${id}/approve`, {});
    toast('Прогін підтверджено', false);
    refresh();
  } catch (e) {
    toast(e.message);
  }
}

async function postponeTask(id) {
  try {
    await api.post(`/api/tasks/${id}/postpone`, {});
    toast('Відкладено: інтервал пішов заново, час очікування не враховано', false);
    refresh();
  } catch (e) {
    toast(e.message);
  }
}

async function deleteTask(id) {
  const t = S.data.tasks.find((x) => x.id === id);
  if (!confirm(`Видалити задачу "${t.name}"? Її звіти та логи буде видалено назавжди.`)) return;
  try {
    await api.del(`/api/tasks/${id}`);
    if (S.taskId === id) backToList();
    refresh();
  } catch (e) {
    toast(e.message);
  }
}

// ---------- форма задачі ----------

function openTaskForm(t) {
  S.editing = t;
  const provs = S.data.providers.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  const picked = pickInterval(t ? t.interval_ms : 3600000);
  const val = picked.val;
  const unit = picked.unit;
  const globalLogMax = S.data.sessionLogMaxTokens || 15000;

  modal(`
    <h3>${t ? `Редагування задачі «${esc(t.name)}»` : 'Нова задача'}</h3>
    <div class="form-grid">
      <label>Назва<input id="f-name" value="${t ? esc(t.name) : ''}" placeholder="напр. Джіра-рев'ю щогодини"></label>
      <label>Провайдер (агент)<select id="f-provider">${provs}</select></label>
      <label>Промпт для агента<textarea id="f-prompt" rows="8" placeholder="Що агент має робити на кожному запуску…">${t ? esc(t.prompt) : ''}</textarea></label>
      <label>Робочі каталоги (кожен з нового рядка; перший = cwd агента)
        <textarea id="f-workdirs" rows="3" placeholder="E:\\Software\\…">${t ? esc((t.workdirs || []).join('\n')) : ''}</textarea></label>
      <label>Інтервал запуску
        <div class="inline">
          <input type="number" id="f-iv-val" value="${val}" min="1" step="1">
          <select id="f-iv-unit"><option>с</option><option>хв</option><option>год</option><option>дн</option></select>
        </div></label>
      <label>Тайм-аут, хвилин (локальна модель може бодатись і 2 години; пауза на очікування відповіді не враховується)
        <div class="inline">
          <input type="number" id="f-timeout" value="${t ? Math.round(t.timeout_sec / 60) : 120}" min="1" max="1440">
          <span class="muted">хв</span>
          <button class="btn small" data-timeout="30" type="button">30</button>
          <button class="btn small" data-timeout="60" type="button">60</button>
          <button class="btn small" data-timeout="120" type="button">120</button>
          <button class="btn small" data-timeout="180" type="button">180</button>
          <button class="btn small" data-timeout="240" type="button">240</button>
        </div></label>
      <label id="f-label-pi">Додаткові CLI-аргументи pi (для провайдера «pi»)
        <input id="f-pi" value="${t ? esc(t.pi_args) : ''}" placeholder="напр. --model anthropic/claude-sonnet-4 --thinking low"></label>
      <label id="f-label-shell" hidden>Shell-команда — шаблон з {prompt}, {memory}, {workdir}
        <textarea id="f-shell" rows="3" placeholder="напр. echo {prompt} > out.txt">${t ? esc(t.shell_command) : ''}</textarea></label>
      <label>Пре-скрипт (команда ДО агента; не пройшов — прогон не стартує)
        <textarea id="f-prescript" rows="2" placeholder="напр. node scripts/model-gate.mjs --port 9797 --bat \"C:\\...\\start.bat\"">${t ? esc(t.pre_script) : ''}</textarea></label>
      <label>Пост-скрипт (команда ПОСЛІ агента; збій не міняє результат прогону)
        <textarea id="f-postscript" rows="2" placeholder="напр. echo done >> post.log">${t ? esc(t.post_script) : ''}</textarea></label>
      <label>Пам'ять (короткий стан між запусками; редагується вручну або агентом)
        <textarea id="f-memory" rows="4" placeholder="напр. Останній перевірений коментар Jira: PROJ-123 від 12.01 14:00">${t ? esc(t.memory) : ''}</textarea></label>
      <label class="check"><input type="checkbox" id="f-ask" ${t?.ask_before_run ? 'checked' : ''}> Питати перед кожним запуском</label>
      <label class="check"><input type="checkbox" id="f-slog" ${t?.session_log_enabled ? 'checked' : ''}> Лог між запусками</label>
      <div id="f-slog-box" ${t?.session_log_enabled ? '' : 'hidden'}>
        <label>Ліміт токенів цього лога (порожньо = глобальні ${esc(globalLogMax)})
          <input type="number" id="f-slog-max" min="200" max="500000" value="${t?.session_log_max_tokens ?? ''}" placeholder="${esc(globalLogMax)}"></label>
        <label>Записи лога (можна правити вручну; початок зрізається, коли ліміт перевищено)
          <textarea id="f-slog-text" rows="6">${t ? esc(t.session_log) : ''}</textarea></label>
      </div>
      ${t ? '<label class="check"><input type="checkbox" id="f-enabled" ' + (t.enabled ? 'checked' : '') + '> Увімкнена (плановий запуск)</label>' : ''}
    </div>
    <div class="form-actions">
      <button class="btn" id="f-cancel">Скасувати</button>
      <button class="btn primary" id="f-save">Зберегти</button>
    </div>`);

  $('#f-provider').value = t ? t.provider : (S.data.defaultProvider || 'pi');
  $('#f-iv-unit').value = unit;
  for (const b of $$('#modal-root [data-timeout]')) b.onclick = () => { $('#f-timeout').value = b.dataset.timeout; };
  const updateProv = () => {
    const p = $('#f-provider').value;
    $('#f-label-pi').style.display = p === 'pi' ? '' : 'none';
    $('#f-label-shell').hidden = p !== 'shell';
  };
  updateProv();
  $('#f-provider').addEventListener('change', updateProv);
  const syncLog = () => { $('#f-slog-box').hidden = !$('#f-slog').checked; };
  syncLog();
  $('#f-slog').addEventListener('change', syncLog);
  $('#f-cancel').onclick = closeModal;
  $('#f-save').onclick = saveTaskForm;
}

async function saveTaskForm() {
  const unitMs = { 'с': 1000, 'хв': 60000, 'год': 3600000, 'дн': 86400000 }[$('#f-iv-unit').value];
  const body = {
    name: $('#f-name').value.trim(),
    provider: $('#f-provider').value,
    prompt: $('#f-prompt').value,
    workdirs: $('#f-workdirs').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    intervalMs: Math.round(Number($('#f-iv-val').value || 0) * unitMs),
    timeoutSec: Math.round(Number($('#f-timeout').value || 0)) * 60,
    piArgs: $('#f-pi').value,
    shellCommand: $('#f-shell').value,
    preScript: $('#f-prescript').value,
    postScript: $('#f-postscript').value,
    memory: $('#f-memory').value,
    sessionLogEnabled: $('#f-slog').checked,
    sessionLogMaxTokens: $('#f-slog-max').value.trim() === '' ? null : Number($('#f-slog-max').value),
    sessionLog: $('#f-slog-text').value,
    askBeforeRun: $('#f-ask').checked,
    enabled: $('#f-enabled') ? $('#f-enabled').checked : true,
  };
  try {
    if (S.editing) await api.put(`/api/tasks/${S.editing.id}`, body);
    else await api.post('/api/tasks', body);
    closeModal();
    toast('Збережено ✓', false);
    refresh();
  } catch (e) {
    toast(e.message);
  }
}

// ---------- налаштування ----------

async function openSettings() {
  let s;
  try {
    s = await api.get('/api/settings');
  } catch (e) {
    toast(e.message);
    return;
  }
  modal(`
    <h3>Налаштування</h3>
    <div class="form-grid">
      <label>Поширюваність звітів і логів, днів (замовчуванням 90 = 3 місяці)<input type="number" id="s-retention" value="${esc(s.retentionDays)}" min="1"></label>
      <label>Макс. одночасних виконань задач<input type="number" id="s-conc" value="${esc(s.maxConcurrent)}" min="1" max="8"></label>
      <label>Ліміт лога сесії, токенів (глобальний дефолт; порожнє поле задачі бере це значення)<input type="number" id="s-slog" value="${esc(s.sessionLogMaxTokens)}" min="200" max="500000"></label>
      <label>Шлях до node (для pi)<input id="s-pinode" value="${esc(s.piNode)}"></label>
      <label>Шлях до cli.js pi-coding-agent<input id="s-picli" value="${esc(s.piCli)}"></label>
      <label>Cursor Agent CLI (cursor-agent зазвичай не в PATH)<input id="s-cursor" value="${esc(s.binaries?.cursor || '')}"></label>
      <label>Codex CLI<input id="s-codex" value="${esc(s.binaries?.codex || '')}"></label>
      <label>Claude Code CLI<input id="s-claude" value="${esc(s.binaries?.claude || '')}"></label>
      <label class="check"><input type="checkbox" id="s-ask" ${s.askUserEnabled ? 'checked' : ''}> Дозволити агенту ставити питання (панель + сповіщення; таймер прогону на паузі)</label>
      <div class="muted">Дефолтний агент: <b>${esc(s.defaultProvider || 'pi')}</b> (змінюється змінною оточення AUTOMATOR_DEFAULT_PROVIDER)</div>
    </div>
    <div class="form-actions">
      <button class="btn" id="s-prune">🧹 Прибрати старі зараз</button>
      <span id="s-prune-result" class="muted"></span>
      <span class="spacer"></span>
      <button class="btn" id="s-cancel">Скасувати</button>
      <button class="btn primary" id="s-save">Зберегти</button>
    </div>`);
  $('#s-cancel').onclick = closeModal;
  $('#s-save').onclick = async () => {
    try {
      await api.put('/api/settings', {
        retentionDays: Number($('#s-retention').value),
        maxConcurrent: Number($('#s-conc').value),
        sessionLogMaxTokens: Number($('#s-slog').value),
        piNode: $('#s-pinode').value.trim(),
        piCli: $('#s-picli').value.trim(),
        cursorBin: $('#s-cursor').value.trim(),
        codexBin: $('#s-codex').value.trim(),
        claudeBin: $('#s-claude').value.trim(),
        askUserEnabled: $('#s-ask').checked,
      });
      closeModal();
      toast('Налаштування збережено ✓', false);
      refresh();
    } catch (e) {
      toast(e.message);
    }
  };
  $('#s-prune').onclick = async () => {
    try {
      const r = await api.post('/api/prune');
      $('#s-prune-result').textContent = `видалено: звітів ${r.runs}, логів ${r.logs}, питань ${r.questions ?? 0}, файлів ${r.files}`;
    } catch (e) {
      toast(e.message);
    }
  };
}

// ---------- модалки ----------

function modal(html) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-bg" id="modal-bg"><div class="modal">${html}</div></div>`;
  $('#modal-bg').addEventListener('mousedown', (e) => {
    if (e.target.id === 'modal-bg') closeModal();
  });
}
function closeModal() {
  $('#modal-root').innerHTML = '';
  S.editing = null;
}

// ---------- вивід моделі ----------

const OUT_LABEL = Object.fromEntries(OUTPUT_KINDS.map((k) => [k.id, k.label]));
let outputBusy = false;

function freshOutput() {
  return {
    runId: null,
    offset: 0,
    follow: true,
    blocks: [],
    sort: S.output?.sort || 'asc',
    kinds: { ...(S.output?.kinds || defaultOutputKinds()) },
  };
}

function outputSkeleton() {
  const kinds = OUTPUT_KINDS.map((k) => `<label class="lvl"><input type="checkbox" data-out-kind="${k.id}" ${S.output.kinds[k.id] ? 'checked' : ''}> ${tx(k.label)}</label>`).join('');
  return `<div class="logs-toolbar">
    ${kinds}
    <select data-act="out-sort" title="Сортування за часом блоку">
      <option value="asc" ${S.output.sort === 'asc' ? 'selected' : ''}>старі спочатку</option>
      <option value="desc" ${S.output.sort === 'desc' ? 'selected' : ''}>нові спочатку</option>
    </select>
    <span class="spacer"></span>
    <span class="muted" id="out-meta"></span>
  </div>
  <div class="log-view out-view" id="out-view"></div>`;
}

function outputRunId() {
  const t = S.data?.tasks?.find((x) => x.id === S.taskId);
  if (t?.active && t.activeRunId && S.output.follow) return t.activeRunId;
  return S.output.runId || t?.activeRunId || null;
}

function openOutput() {
  const id = outputRunId();
  const view = $('#out-view');
  if (id && id !== S.output.runId) {
    S.output.runId = id;
    S.output.offset = 0;
    S.output.blocks = [];
  }
  if (!S.output.runId && S.taskId) {
    // Активна задача: попередній прогін не показуємо — інакше після «Запустити»
    // спливає вивід старого запуску, доки не з'явиться activeRunId.
    const t = S.data?.tasks?.find((x) => x.id === S.taskId);
    if (t?.active) {
      if (view) view.innerHTML = '<div class="muted">Очікуємо старт прогону…</div>';
      return;
    }
    if (view) view.innerHTML = '<div class="muted">Завантаження…</div>';
    api.get(`/api/tasks/${S.taskId}/reports?limit=1`).then((data) => {
      const latest = data.reports?.[0]?.id;
      if (!latest || S.tab !== 'output' || S.output.runId) return;
      S.output.runId = latest;
      S.output.offset = 0;
      S.output.blocks = [];
      pullOutput();
    }).catch(() => {});
    return;
  }
  if (view && !S.output.runId) {
    view.innerHTML = '<div class="muted">Немає прогону. Запусти задачу — вивід з’явиться тут.</div>';
    return;
  }
  renderOutput();
  pullOutput();
}

function blockInner(b) {
  const kind = b.kind || 'text';
  const name = b.name ? ` · ${esc(b.name)}` : '';
  const when = b.at ? new Date(b.at) : null;
  const clock = when && !Number.isNaN(when.getTime()) ? ` · ${esc(when.toLocaleTimeString())}` : '';
  return `<div class="out-label">${OUT_LABEL[kind] ? tx(OUT_LABEL[kind]) : esc(kind)}${name}${clock}</div><pre>${esc(b.text || '')}</pre>`;
}

function renderOutput() {
  const view = $('#out-view');
  if (!view || S.tab !== 'output') return;
  const partial = S.output.partial;
  const followBottom = S.output.sort !== 'desc' && view.scrollHeight - view.scrollTop - view.clientHeight < 120;
  const followTop = S.output.sort === 'desc' && view.scrollTop < 40;
  const blocks = selectOutputBlocks(S.output.blocks, S.output.kinds, S.output.sort);
  const showPartial = partial?.text && S.output.kinds[partial.kind || 'text'] !== false;
  view.innerHTML = '';
  if (!blocks.length && !showPartial) {
    view.innerHTML = `<div class="muted">${S.output.blocks.length ? 'Немає блоків за цими фільтрами.' : 'Вивід ще порожній.'}</div>`;
  }
  for (const b of blocks) {
    const el = document.createElement('div');
    el.className = `out-block ${b.kind || 'text'}${b.error ? ' err' : ''}`;
    el.innerHTML = blockInner(b);
    view.appendChild(el);
  }
  if (showPartial) {
    const el = document.createElement('div');
    el.id = 'out-partial';
    el.className = `out-block partial ${partial.kind || 'text'}`;
    el.innerHTML = blockInner(partial);
    if (S.output.sort === 'desc') view.prepend(el);
    else view.appendChild(el);
  }
  const meta = $('#out-meta');
  if (meta && S.output.runId) {
    const total = S.output.blocks.reduce((n, b) => n + expandOutputBlock(b).length, 0);
    const state = S.output.running ? 'іде' : 'прогін';
    meta.textContent = `${state} #${S.output.runId} · показано ${blocks.length} з ${total}`;
  }
  if (followBottom) view.scrollTop = view.scrollHeight;
  else if (followTop) view.scrollTop = 0;
}

async function pullOutput() {
  if (outputBusy || S.tab !== 'output' || S.taskId == null) return;
  outputBusy = true;
  try {
    const t = S.data?.tasks?.find((x) => x.id === S.taskId);
    if (t?.active && t.activeRunId && S.output.follow && t.activeRunId !== S.output.runId) {
      S.output.runId = t.activeRunId;
      S.output.offset = 0;
      S.output.blocks = [];
    }
    const runId = S.output.runId;
    const view = $('#out-view');
    if (!runId || !view) return;
    let hops = 0;
    let more = true;
    let partial = null;
    let running = false;
    while (more && hops < 30 && S.tab === 'output') {
      hops += 1;
      const before = S.output.offset;
      const page = await api.get(`/api/runs/${runId}/output?after=${before}`);
      if (page.blocks?.length) S.output.blocks.push(...page.blocks);
      S.output.offset = page.next ?? before;
      partial = page.partial;
      running = !!page.running;
      more = !!page.more && page.next !== before;
    }
    S.output.partial = partial;
    S.output.running = running;
    renderOutput();
  } catch (e) {
    const meta = $('#out-meta');
    if (meta) meta.textContent = e.message;
  } finally {
    outputBusy = false;
  }
}

async function stopTask(id) {
  const t = S.data?.tasks?.find((x) => x.id === id);
  if (!confirm(`Зупинити прогін «${t?.name || id}»? Процес буде вбито.`)) return;
  try {
    await api.post(`/api/tasks/${id}/stop`);
    toast('Зупинено', false);
    refresh();
  } catch (e) {
    toast(e.message);
  }
}

// ---------- події ----------

document.addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    S.tab = tab.dataset.tab;
    S.selectedRunId = null;
    S.report = null;
    render();
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) {
    const card = e.target.closest('.card[data-task]');
    if (card && !e.target.closest('button, label, select, input')) openTask(Number(card.dataset.task));
    const row = e.target.closest('tr[data-run]');
    if (row) openReport(Number(row.dataset.run));
    return;
  }
  const act = btn.dataset.act;
  const id = btn.dataset.task ? Number(btn.dataset.task) : null;
  switch (act) {
    case 'new-task': openTaskForm(null); break;
    case 'open': openTask(id); break;
    case 'back': backToList(); break;
    case 'run': runTask(id); break;
    case 'stop': stopTask(id); break;
    case 'approve': approveTask(id); break;
    case 'postpone': postponeTask(id); break;
    case 'edit': {
      const t = S.data.tasks.find((x) => x.id === id);
      openTaskForm(t || null);
      break;
    }
    case 'del': deleteTask(id); break;
    case 'close-report': S.selectedRunId = null; S.report = null; render(); break;
    case 'clear-logs': S.logs.lines = []; renderLogView(); break;
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.act === 'toggle') toggleTask(Number(t.dataset.task), t.checked);
  else if (t.dataset.lvl) { S.logs.levels[t.dataset.lvl] = t.checked; renderLogView(); }
  else if (t.dataset.outKind) {
    S.output.kinds[t.dataset.outKind] = t.checked;
    renderOutput();
  } else if (t.dataset.act === 'out-sort') {
    S.output.sort = t.value === 'desc' ? 'desc' : 'asc';
    renderOutput();
  }
  else if (t.dataset.act === 'log-auto') S.logs.auto = t.checked;
  else if (t.dataset.act === 'log-run') { S.logs.runId = t.value; loadLogs(); }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

$('#btn-new-task').onclick = () => openTaskForm(null);
$('#btn-settings').onclick = openSettings;
$('#btn-notify').onclick = async () => {
  const p = await requestPermission();
  syncNotifyButton();
  toast(p === 'granted' ? 'Сповіщення дозволено ✓' : `Дозвіл на сповіщення: ${p}`, p !== 'granted');
};
setTitleBase(document.title || 'Agent Automator');
syncNotifyButton();
loadQuestions();

// ---------- старт ----------
refresh();
setInterval(refresh, 3000);
setInterval(loadQuestions, 3000);
setInterval(pollLogs, 2500);
setInterval(pullOutput, 10000);
setInterval(() => {
  const c = $('#clock');
  if (c) c.textContent = new Date().toLocaleTimeString();
  tickRels();
}, 1000);
