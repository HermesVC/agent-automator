// Пазливий дедлайн + сховище питань + HTTP-API питань.
// Очікування — з README/ARCHITECTURE, не з реалізації. Кожен тест — «це піймає X».
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-q-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createDeadline } = await import('../src/deadline.js');
const q = await import('../src/questions.js');const store = await import('../src/store.js');
const express = (await import('express')).default;

// ---------- deadline ----------

test('createDeadline: пауза НЕ з’їдає бюджет прогону', async () => {
  // це піймає: повернулись до setTimeout — очікування відповіді вбило б прогін
  let now = 0;
  let paused = true;
  let fired = 0;
  const d = createDeadline({
    timeoutMs: 1000,
    checkMs: 5,
    now: () => now,
    isPaused: () => paused,
    onExpire: () => { fired++; },
  });
  now += 5000;            // людина думає 5 секунд
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fired, 0, 'на паузі тайм-аут не спрацьовує');
  assert.equal(d.elapsedMs(), 0, 'робочий час не накопичується під час паузи');
  assert.equal(d.pausedMs(), 5000, 'пауза рахується окремо');

  paused = false;
  now += 999;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(d.elapsedMs(), 999, 'робочий час накопичується після паузи');
  assert.equal(fired, 0, 'ще не вичерпано бюджет');
  now += 5;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(d.fired(), true, 'прапорець виставлено');
  assert.equal(fired, 1, 'тайм-аут саме після 1000 мс робочого часу');
  d.stop();
});

test('createDeadline: onExpire лише один раз', async () => {
  let now = 0;
  let fired = 0;
  const d = createDeadline({ timeoutMs: 10, checkMs: 5, now: () => now, onExpire: () => { fired++; } });
  now += 100;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(d.elapsedMs(), 100, 'бюджет перевищено');
  assert.equal(fired, 1);
  now += 100;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(d.elapsedMs(), 100, 'після спрацювання час не росте');
  assert.equal(fired, 1, 'повторний спрацьовувати не повинно');
  d.stop();
});

// ---------- сховище питань ----------

test('createQuestion/answerQuestion: нормальний цикл', () => {
  // це піймає: відповідь на вже закрите питання
  const created = q.createQuestion({ runId: 101, taskId: 7, provider: 'pi', question: 'Який варіант?', options: ['A', 'B'], timeoutSec: 600 });
  assert.equal(created.status, 'pending');
  assert.deepEqual(created.options, ['A', 'B']);
  assert.ok(created.expires_at > created.created_at, 'має бути строк відповіді');

  const r = q.answerQuestion(created.id, 'Бери A');
  assert.ok(r.ok);
  assert.equal(r.question.status, 'answered');
  assert.equal(r.question.answer, 'Бери A');
  assert.equal(q.answerQuestion(created.id, 'ще раз').reason, 'not_pending', 'друга відповідь не повинна проходити');
  assert.throws(() => q.createQuestion({ question: '   ' }), /Питання порожнє/);
});

test('pendingForRun — гэйт для таймера прогону', () => {
  // це піймає: таймер не ставить на паузу, коли питання іншого прогону
  const a = q.createQuestion({ runId: 501, taskId: 1, question: 'A?' });
  q.createQuestion({ runId: 502, taskId: 1, question: 'B?' });
  assert.equal(q.pendingForRun(501), 1);
  q.dismissQuestion(a.id);
  assert.equal(q.pendingForRun(501), 0);
  assert.equal(q.pendingForRun(502), 1);
});

test('expireStale / cancelForRun / cancelForTask закривають відкриті питання', () => {
  // це піймає: зависле питання тримає прогін на паузі назавжди
  const old = q.createQuestion({ runId: 601, taskId: 2, question: 'старі', timeoutSec: 10 });
  q.createQuestion({ runId: 602, taskId: 3, question: 'свіже', timeoutSec: 3600 });
  assert.ok(q.expireStale(Date.now() + 60000) >= 1);
  assert.equal(q.getQuestion(old.id).status, 'expired');

  const c = q.createQuestion({ runId: 603, taskId: 4, question: 'скасувати' });
  assert.equal(q.cancelForRun(603), 1);
  assert.equal(q.getQuestion(c.id).status, 'cancelled');

  const t = q.createQuestion({ runId: 604, taskId: 5, question: 'задача закрита' });
  assert.equal(q.cancelForTask(5), 1);
  assert.equal(q.getQuestion(t.id).status, 'cancelled');
});

test('parseQuestionBlock: текст + опції', () => {
  // це піймає: блок-питання з опціями не розбирається і питання не з’являється в UI
  const p = q.parseQuestionBlock("Звіт…\n<<<QUESTION>>>Два варіанти заміни?\noptions: м'який | жорсткий\n<<<END_QUESTION>>>");
  assert.equal(p.question, 'Два варіанти заміни?');
  assert.deepEqual(p.options, ["м'який", 'жорсткий']);
  assert.equal(q.parseQuestionBlock('звичайний звіт'), null);
  const only = q.parseQuestionBlock('<<<QUESTION>>>Просто питання<<<END_QUESTION>>>');
  assert.equal(only.question, 'Просто питання');
  assert.deepEqual(only.options, []);
});

test('unconsumedAnswers: відповідь потрапляє в промпт один раз', () => {
  // це піймає: та сама відповідь повторюється в кожному наступному прогоні
  const qq = q.createQuestion({ runId: 700, taskId: 9, question: 'Що робити?', source: 'block' });
  q.answerQuestion(qq.id, 'Роби X');
  assert.equal(q.unconsumedAnswers(9).length, 1);
  q.markConsumed([qq.id]);
  assert.equal(q.unconsumedAnswers(9).length, 0);
});

// ---------- HTTP ----------

let base = '';
const app = express();
app.use(express.json());
app.use('/api', (await import('../src/api.js')).createApi());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

async function post(url, body) {
  return send('POST', url, body);
}
async function put(url, body) {
  return send('PUT', url, body);
}
async function send(method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const get = async (url) => {
  const r = await fetch(base + url);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

test('API: створення, список, відповідь, повторна відповідь = 409', async () => {
  // це піймає: UI не може відповісти агенту
  const task = store.createTask({ name: 'api-q', provider: 'pi', prompt: 'x', workdirs: [dataDir], interval_ms: 60000, timeout_sec: 60, enabled: false });
  const created = await post('/api/questions', { question: 'Варіант?', options: ['X', 'Y'], timeout_sec: 600, run_id: 900, task_id: task.id });
  assert.equal(created.status, 200);
  const id = created.body.question.id;

  const list = await get('/api/questions?status=pending');
  assert.ok(list.body.questions.some((x) => x.id === id));
  assert.equal(list.body.questions.find((x) => x.id === id).task_name, 'api-q');

  const answer = await post(`/api/questions/${id}/answer`, { answer: 'X' });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.question.answer, 'X');
  assert.equal((await post(`/api/questions/${id}/answer`, { answer: 'Z' })).status, 409);
  assert.equal((await post(`/api/questions/${id}/answer`, { answer: '  ' })).status, 400);
  assert.equal((await get('/api/questions/999999')).status, 404);
});

test('API: /wait повертається одразу після відповіді', async () => {
  // це піймає: хелпер крутиться в цикмі і не чекає на боці сервера
  const created = await post('/api/questions', { question: 'Чекаємо?', timeout_sec: 120 });
  const id = created.body.question.id;
  const waiting = get(`/api/questions/${id}/wait?timeout=4000`);
  await new Promise((r) => setTimeout(r, 300));
  await post(`/api/questions/${id}/answer`, { answer: 'Так' });
  const res = await waiting;
  assert.equal(res.status, 200);
  assert.equal(res.body.question.status, 'answered');
  assert.equal(res.body.question.answer, 'Так');
});

test('API: /wait не висить вічно — повертає pending по строку', async () => {
  // це піймає: з'єднання тримається назавжди і хелпер ніколи не отримує NO_ANSWER
  const created = await post('/api/questions', { question: 'Ніхто не відповідає', timeout_sec: 3600 });
  const res = await get(`/api/questions/${created.body.question.id}/wait?timeout=500`);
  assert.equal(res.body.question.status, 'pending');
  await post(`/api/questions/${created.body.question.id}/dismiss`);
  assert.equal(q.getQuestion(created.body.question.id).status, 'expired');
});

test('API: варіанти одним рядком з `|` → окремі кнопки; видалення задачі закриває питання', async () => {
  // це піймає: варіанти з'їжджаються в одну кнопку; після видалення задачі питання висить
  const task = store.createTask({ name: 'q-del', provider: 'pi', prompt: 'x', workdirs: [dataDir], interval_ms: 60000, timeout_sec: 60, enabled: false });
  const created = await post('/api/questions', { question: 'Варіанти?', options: ['М\u02bcякий | Жорсткий | Не чіпати'], timeout_sec: 600, task_id: task.id });
  assert.deepEqual(created.body.question.options, ['М\u02bcякий', 'Жорсткий', 'Не чіпати']);

  const del = await fetch(`${base}/api/tasks/${task.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(q.listQuestions({ taskId: task.id }).length, 0, 'питання задачі видалені');
});

test('API: PUT /settings зберігає шляхи CLI та вимикає питання', async () => {
  // це піймає: UI пише cursorBin, провайдер читає cursor_bin → налаштування ігнорується мовчки
  const r = await put('/api/settings', { cursorBin: 'C:\\tmp\\agent.cmd', claudeBin: 'C:\\tmp\\claude.cmd', codexBin: 'C:\\tmp\\codex.exe', askUserEnabled: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = (await get('/api/settings')).body;
  assert.equal(s.binaries.cursor, 'C:\\tmp\\agent.cmd');
  assert.equal(s.binaries.claude, 'C:\\tmp\\claude.cmd');
  assert.equal(s.binaries.codex, 'C:\\tmp\\codex.exe');
  assert.equal(s.askUserEnabled, false);
  assert.equal(store.getSetting('cursor_bin'), 'C:\\tmp\\agent.cmd', 'провайдер бачить саме цей ключ');

  const bad = await put('/api/settings', { cursorBin: '   ' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /cursorBin/);

  assert.equal((await put('/api/settings', { askUserEnabled: true })).status, 200);
});

test('API: /state показує кількість питань і дефолтного агента', async () => {
  const before = (await get('/api/state')).body;
  assert.ok('defaultProvider' in before && 'pendingQuestions' in before && 'binaries' in before);
  assert.equal(before.defaultProvider, 'pi');
  const created = await post('/api/questions', { question: 'ще одне', timeout_sec: 60 });
  const after = (await get('/api/state')).body;
  assert.ok(after.pendingQuestions >= before.pendingQuestions + 1);
  await post(`/api/questions/${created.body.question.id}/dismiss`);
});
