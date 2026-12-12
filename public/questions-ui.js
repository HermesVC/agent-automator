// Питання агентів у UI: панель з відповідями + браузерні сповіщення.
// Сповіщаємо про: нове питання, завершення прогону, очікування підтвердження.

const seen = {
  seeded: false,          // перший знімок — не сповіщаємо про те, що вже сталося
  runs: new Map(),        // taskId -> "last_run_at|last_status"
  approvals: new Set(),   // taskId з approval_pending
  questions: new Set(),   // id питань, про які вже сповістили
};

let baseTitle = 'Agent Automator';

export function setTitleBase(t) { baseTitle = t; }

export function notificationState() {
  if (!('Notification' in window)) return { supported: false, permission: 'unsupported' };
  return { supported: true, permission: Notification.permission };
}

export async function requestPermission() {
  if (!('Notification' in window)) return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission || 'denied';
  }
}

function notify(title, body, tag) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  try {
    const n = new Notification(title, { body: String(body || '').slice(0, 200), tag: tag || undefined });
    n.onclick = () => { window.focus(); n.close(); };
    return true;
  } catch {
    return false; // iOS Safari/обмежені контексти — Notification без service worker кидає
  }
}

export function notifyRunFinished(task) {
  const key = `${task.last_run_at || ''}|${task.last_status || ''}`;
  const prev = seen.runs.get(task.id);
  seen.runs.set(task.id, key);
  if (!seen.seeded) return false;
  if (prev === key || !task.last_status) return false;
  const label = { success: '✓ успіх', error: '✖ помилка', timeout: '⏱ тайм-аут', cancelled: '■ зупинено' }[task.last_status] || task.last_status;
  return notify(`${task.name} — ${label}`, task.last_run_at ? new Date(task.last_run_at).toLocaleString() : '', `run-${task.id}`);
}

export function notifyApproval(task) {
  const has = !!task.approval_pending;
  const had = seen.approvals.has(task.id);
  if (has) seen.approvals.add(task.id); else seen.approvals.delete(task.id);
  if (!seen.seeded || !has || had) return false;
  return notify(`${task.name} — потрібне підтвердження`, 'Прогін чекає: підтвердити чи відкласти', `approve-${task.id}`);
}

export function markSeeded() { seen.seeded = true; }

// ---------- панель питань ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderQuestions(container, list, { onAnswer, onDismiss } = {}) {
  if (!container) return;
  if (!list.length) {
    container.innerHTML = '';
    container.classList.remove('active');
    document.title = baseTitle;
    return;
  }
  container.classList.add('active');
  document.title = `🔔 ${list.length} · ${baseTitle}`;
  container.innerHTML = list.map((q) => `
    <div class="q-card" data-q="${q.id}">
      <div class="q-head">
        <span class="q-badge">❓ питання #${q.id}</span>
        <span class="muted">${esc(q.provider || 'агент')}${q.source === 'block' ? ' · з звіту' : ''} · ${esc(q.task_name || ('задача #' + q.task_id))}</span>
      </div>
      <div class="q-text">${esc(q.question)}</div>
      ${q.options?.length ? `<div class="q-options">${q.options.map((o) => `<button class="btn q-opt" data-act="q-opt" data-q="${q.id}" data-opt="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : ''}
      <div class="q-answer">
        <input id="q-input-${q.id}" placeholder="Відповідь…" data-q="${q.id}">
        <button class="btn primary" data-act="q-answer" data-q="${q.id}">Відповісти</button>
        <button class="btn" data-act="q-dismiss" data-q="${q.id}">Без відповіді</button>
      </div>
    </div>`).join('');

  if (onAnswer || onDismiss) {
    container.querySelectorAll('[data-act="q-answer"]').forEach((b) => {
      b.onclick = () => {
        const id = Number(b.dataset.q);
        const input = container.querySelector(`#q-input-${id}`);
        onAnswer(id, (input?.value || '').trim());
      };
    });
    container.querySelectorAll('[data-act="q-opt"]').forEach((b) => {
      b.onclick = () => onAnswer(Number(b.dataset.q), b.dataset.opt);
    });
    container.querySelectorAll('[data-act="q-dismiss"]').forEach((b) => {
      b.onclick = () => onDismiss(Number(b.dataset.q));
    });
  }
}

export function notifyNewQuestions(list, tasksById = new Map()) {
  for (const q of list) {
    if (seen.questions.has(q.id)) continue;
    seen.questions.add(q.id);
    if (!seen.seeded) continue;
    const t = tasksById.get(q.task_id);
    notify(`Питання${t ? ` від «${t.name}»` : ''}`, q.question, `question-${q.id}`);
  }
}
