// Вивід моделі (фенси, фільтр, сортування, пейджинг по байтах),
// prune/retention, CRUD store. Очікування — з доків (ARCHITECTURE v4, README),
// не з коду. Кожен тест має коментар «це піймає X».
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-b-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb, getDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createTask, getTask, listRuns, updateTask, setTaskEnabled, touchTask, postponeTask, deleteTask, createRun, finalizeRun, getRun, setSetting, getSetting, queryLogs, markStaleRuns } = await import('../src/store.js');
const { expandOutputBlock, orderOutputBlocks, selectOutputBlocks } = await import('../public/output-view.js');
const { readOutput, appendOutput } = await import('../src/output-log.js');
const { prune, retentionDays } = await import('../src/prune.js');
const { estimateTokens } = await import('../src/session-log.js');

function makeTask(over = {}) {
  return createTask({
    name: `t-${Math.random().toString(16).slice(2)}`,
    provider: 'no-such-provider',
    prompt: 'x',
    workdirs: [dataDir],
    interval_ms: 60000,
    timeout_sec: 10,
    enabled: false,
    ...over,
  });
}

// ---------- вивід: розгортання й фільтр ----------

test('expandOutputBlock: фенс-код → окремий блок kind=code, проза лишається', () => {
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: 'до\n```python\nprint(1)\n```\nпісля' }),
    [
      { kind: 'text', text: 'до' },
      { kind: 'code', name: 'python', text: 'print(1)' },
      { kind: 'text', text: 'після' },
    ], 'це піймає: код у відповіді не виділяється в окремий блок');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: 'без фенсу' }).map((b) => b.kind), ['text'],
    'це піймає: текст без фенсу розпадається');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: '```python\n\n```' }).map((b) => b.kind), ['text'],
    'це піймає: порожній фенс дає порожній code-блок');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: '```незавершений фенс' }).map((b) => b.kind), ['text'],
    'це піймає: незавершений фенс розрізає блок');
  assert.deepEqual(expandOutputBlock({ kind: 'tool', name: 'x', text: '```json\n{}\n```' }).map((b) => b.kind), ['tool'],
    'це піймає: фенсинг застосовується не до text-блоків');
  assert.deepEqual(expandOutputBlock({ kind: 'text', text: 'a\n```a\n1\n```\nb\n```c\n2\n```\nd' })
    .map((b) => [b.kind, b.text].join('|')), ['text|a', 'code|1', 'text|b', 'code|2', 'text|d'],
    'це піймає: кілька фенсів в одному блоці');
});

test('orderOutputBlocks: за часом, стабільно при рівності; desc — навпаки', () => {
  const blocks = [
    { at: '2026-10-02T08:00:00.000Z', kind: 'a' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'b' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'c' },
    { at: 'не дата', kind: 'd' },
  ];
  assert.deepEqual(orderOutputBlocks(blocks, 'asc').map((b) => b.kind), ['a', 'b', 'c', 'd'],
    'це піймає: сортування asc не зберігає порядок за часом');
  assert.deepEqual(orderOutputBlocks(blocks, 'desc').map((b) => b.kind), ['d', 'c', 'b', 'a'],
    'це піймає: desc не стабільний при рівних часах');
});

test('selectOutputBlocks: фільтр за kinds і розгортання', () => {
  const blocks = [
    { at: '2026-10-02T08:00:00.000Z', kind: 'thinking', text: 'мислю' },
    { at: '2026-10-02T08:01:00.000Z', kind: 'text', text: 'текст з ```js\ncode()\n``` кінцем' },
  ];
  const onlyCode = selectOutputBlocks(blocks, { thinking: false, text: false, code: true, tool: false, tool_result: false }, 'asc');
  assert.deepEqual(onlyCode.map((b) => b.kind), ['code'], 'це піймає: вимкнені kinds проходять фільтр');
  const none = selectOutputBlocks(blocks, { thinking: false, text: false, code: false, tool: false, tool_result: false }, 'asc');
  assert.deepEqual(none, [], 'це піймає: все вимкнено → не порожньо');
});

// ---------- вивід: файл і пейджинг ----------

test('readOutput: цілі рядки, байтові зсуви, пейджинг без дублів і втрат', () => {
  const file = path.join(dataDir, 'out-test.jsonl');
  try {
    for (let i = 0; i < 20; i++) appendOutput(file, { kind: 'text', text: `рядок-${'x'.repeat(40)}-${i}` });
    const size = fs.statSync(file).size;

    const p1 = readOutput(file, 0, 100);
    assert.ok(p1.blocks.length > 0 && p1.blocks.length < 20, 'це піймає: сторінка не обмежена maxBytes');
    assert.equal(p1.more, true, 'це піймає: частковий зсув не позначає more');
    assert.ok(p1.next > 0 && p1.next < size, 'це піймає: next не зсувається вперед');

    const seen = p1.blocks.map((b) => b.text);
    let off = p1.next;
    let guard = 0;
    while (off < size && guard++ < 50) {
      const pg = readOutput(file, off);
      for (const b of pg.blocks) assert.ok(!seen.includes(b.text), 'це піймає: пейджинг дублює блоки');
      seen.push(...pg.blocks.map((b) => b.text));
      off = pg.next;
    }
    assert.equal(seen.length, 20, 'це піймає: пейджинг губить блоки');
    assert.equal(off, size, 'це піймає: кінець файлу не досягається рівним зсувом');

    const tail = readOutput(file, size);
    assert.deepEqual(tail.blocks, [], 'це піймає: на кінці файлу є блоки');
    assert.equal(tail.more, false, 'це піймає: на кінці more=true');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('readOutput: битий рядок пропускається; відсутнього файлу — порожньо', () => {
  const file = path.join(dataDir, 'out-bad.jsonl');
  try {
    appendOutput(file, { kind: 'text', text: 'ок' });
    fs.appendFileSync(file, 'не json взагалі\n');
    appendOutput(file, { kind: 'text', text: 'ок2' });
    const all = readOutput(file, 0);
    assert.deepEqual(all.blocks.map((b) => b.text), ['ок', 'ок2'], 'це піймає: битий рядок ламає стрічку');
    const missing = readOutput(path.join(dataDir, 'ні-так-не-має.jsonl'), 0);
    assert.deepEqual(missing, { blocks: [], next: 0, more: false }, 'це піймає: відсутнього файлу не дає порожнього');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// ---------- prune / retention ----------

test('prune: старі runs/logs/файли — видалені; свіжі — лишаються', () => {
  const db = getDb();
  const t = makeTask({ enabled: true });
  const oldTs = new Date(Date.now() - 100 * 86400000).toISOString();
  const oldRun = createRun(t.id, 'schedule');
  finalizeRun(oldRun, { status: 'success', started_at: oldTs, finished_at: oldTs });
  const freshRun = createRun(t.id, 'schedule');
  finalizeRun(freshRun, { status: 'success', finished_at: new Date().toISOString() });
  db.prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(oldTs, t.id, null, 'info', 't', 'старий лог');
  db.prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), t.id, null, 'info', 't', 'свіжий лог');

  const runDir = path.join(dataDir, 'runs', String(t.id));
  fs.mkdirSync(runDir, { recursive: true });
  const oldFile = path.join(runDir, `${oldRun}.jsonl`);
  fs.writeFileSync(oldFile, 'raw');
  const oldCut = new Date(Date.now() - 100 * 86400000);
  fs.utimesSync(oldFile, oldCut, oldCut);

  const s = prune({ days: 90 });
  assert.ok(s.runs >= 1, 'це піймає (вимога): старий run не видалено');
  assert.ok(s.logs >= 1, 'це піймає: старі логи не видалені');
  assert.ok(s.files >= 1, 'це піймає: старі raw-файли не видалені');
  assert.equal(fs.existsSync(oldFile), false, 'це піймає: файл raw лишається після prune');
  assert.ok(getRun(freshRun), 'це піймає: свіжий run видалено');
  assert.equal(queryLogs({ taskId: t.id, level: null }).filter((l) => l.message === 'старий лог').length, 0,
    'це піймає: старий лог лишається');
  assert.ok(queryLogs({ taskId: t.id, level: null }).some((l) => l.message === 'свіжий лог'), 'це піймає: свіжий лог видалено');
  deleteTask(t.id);
});

test('retentionDays: нечислове налаштування → 90', () => {
  setSetting('retention_days', 'abc');
  try {
    assert.equal(retentionDays(), 90, 'це піймає (spec): нечисловий retention не дає 90');
  } finally {
    setSetting('retention_days', '90');
  }
});

// ---------- store ----------

test('createTask: enabled → next=now+interval; disabled → null; прапорці зберігаються', () => {
  const on = makeTask({ enabled: true, ask_before_run: true, session_log_enabled: true, session_log_max_tokens: 4000 });
  assert.ok(on.next_run_at && Math.abs(new Date(on.next_run_at).getTime() - (Date.now() + 60000)) < 5000,
    'це піймає: enabled-задача без next_run_at');
  assert.equal(on.ask_before_run, true, 'це піймає: ask_before_run не зберігається');
  assert.equal(on.session_log_max_tokens, 4000, 'це піймає: власний ліміт логу не зберігається');
  const off = makeTask({ enabled: false });
  assert.equal(off.next_run_at, null, 'це піймає: disabled-задача отримує next_run_at');
  deleteTask(on.id);
  deleteTask(off.id);
});

test('updateTask: зміна інтервалу скидає next і очікування підтвердження', () => {
  const t = makeTask({ enabled: true, interval_ms: 60000 });
  touchTask(t.id, { approval_pending: 1, next_run_at: null, last_run_at: new Date().toISOString() });
  const before = Date.now();
  const u = updateTask(t.id, { interval_ms: 120000 });
  assert.equal(u.approval_pending, false, 'це піймає: зміна інтервалу не знімає паузу підтвердження');
  const next = new Date(u.next_run_at).getTime();
  assert.ok(next >= before + 120000 - 5000 && next <= Date.now() + 120000 + 5000,
    'це піймає: новий інтервал не ставиться в next_run_at');
  deleteTask(t.id);
});

test('updateTask: вимкнули ask, поки прогін чекав → строк уже настав', () => {
  const t = makeTask({ enabled: true, ask_before_run: true });
  touchTask(t.id, { approval_pending: 1, next_run_at: null, last_run_at: new Date().toISOString() });
  const u = updateTask(t.id, { ask_before_run: false });
  assert.equal(u.approval_pending, false);
  assert.ok(u.next_run_at, 'це піймає: після вимкнення питання строк не поставлений');
  const due = new Date(u.next_run_at).getTime();
  assert.ok(due <= Date.now() + 1000, 'це піймає: строк ставиться в майбутнє замість «зараз»');
  deleteTask(t.id);
});

test('setTaskEnabled: увімкнути без строку → now+interval; вимкнути — next лишається', () => {
  const t = makeTask({ enabled: false });
  assert.equal(t.next_run_at, null);
  const before = Date.now();
  const e = setTaskEnabled(t.id, true);
  const next = new Date(e.next_run_at).getTime();
  assert.ok(next >= before + 60000 - 5000 && next <= Date.now() + 60000 + 5000,
    'це піймає: після ввімкнення інтервал не від «зараз»');
  const d = setTaskEnabled(t.id, false);
  assert.equal(d.enabled, false);
  assert.equal(d.next_run_at, e.next_run_at, 'це піймає: вимкнення скидає next_run_at');
  deleteTask(t.id);
});

test('postponeTask: без очікування — postponed=false, рядок не чіпається', () => {
  const t = makeTask({ enabled: true });
  const before = getTask(t.id);
  const r = postponeTask(t.id);
  assert.equal(r.postponed, false, 'це піймає: postpone без очікування повертає postponed=true');
  assert.equal(getTask(t.id).next_run_at, before.next_run_at);
  deleteTask(t.id);
});

test('touchTask: undefined не пишеться, 0 і null — так', () => {
  const t = makeTask({});
  touchTask(t.id, { memory: undefined, last_status: 'ok', approval_pending: 0, next_run_at: null });
  const w = getTask(t.id);
  assert.equal(w.memory, '', 'це піймає: undefined перезаписує memory');
  assert.equal(w.last_status, 'ok');
  assert.equal(w.approval_pending, false, 'це піймає: 0 не записується як активний прапорець');
  assert.equal(w.next_run_at, null);
  deleteTask(t.id);
});

test('deleteTask: каскадно runs+logs і каталог raw', () => {
  const t = makeTask({});
  const rid = createRun(t.id, 'manual');
  finalizeRun(rid, { status: 'success', finished_at: new Date().toISOString() });
  getDb().prepare('INSERT INTO logs (ts, task_id, run_id, level, source, message) VALUES (?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), t.id, rid, 'info', 't', 'x');
  const dir = path.join(dataDir, 'runs', String(t.id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${rid}.jsonl`), '{}');
  deleteTask(t.id);
  assert.equal(getTask(t.id), null);
  assert.equal(listRuns(t.id).length, 0, 'це піймає: runs лишаються після видалення задачі');
  assert.equal(queryLogs({ taskId: t.id, level: null }).length, 0, 'це піймає: логи лишаються після видалення задачі');
  assert.equal(fs.existsSync(dir), false, 'це піймає: каталог raw лишається');
});

test('markStaleRuns: running → error, інші статуси не чіпаються', () => {
  const t = makeTask({});
  const r1 = createRun(t.id, 'manual');
  const r2 = createRun(t.id, 'manual');
  finalizeRun(r2, { status: 'success', finished_at: new Date().toISOString() });
  markStaleRuns();
  assert.equal(getRun(r1).status, 'error', 'це піймає: після рестарту running не стає error');
  assert.match(getRun(r1).error_message || '', /перезапущено|перервано/i, 'це піймає: у застарілого run немає пояснення');
  assert.equal(getRun(r2).status, 'success');
});
