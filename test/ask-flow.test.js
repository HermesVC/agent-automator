// Живий цикл «агент питає → людина відповідає → агент продовжує» і блок-питання в кінці прогону.
// Очікування з README: тайм-аут прогону не згорає, поки агент чекає відповіді людини;
// відповідь на блок-питання потрапляє в наступний прогін рівно один раз.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ask-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const store = await import('../src/store.js');
const questions = await import('../src/questions.js');
const { runner, automatorBaseUrl, askUserEnabled } = await import('../src/runner.js');
const { providers } = await import('../src/providers/index.js');
const { createDeadline } = await import('../src/deadline.js');

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// Чекаємо, поки прогін задачі завершиться (звіт закритий). Подій у runner немає —
// дивимось у БД, як це робить UI.
async function waitRunDone(taskId, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const runs = store.listRuns(taskId, { limit: 5 });
    if (runs.length && runs[0].status !== 'running' && runs[0].finished_at) return runs[0];
    if (Date.now() > until) throw new Error(`прогін не завершився: ${JSON.stringify(runs.map((r) => r.status))}`);
    await settle();
  }
}

function makeTask(over = {}) {
  return store.createTask({
    name: `ask-${Math.random().toString(16).slice(2)}`,
    provider: 'ask',
    prompt: 'роби роботу',
    workdirs: [dataDir],
    interval_ms: 60000,
    timeout_sec: 1,          // навмисно малий: очікування відповіді не повинно його з'їсти
    enabled: false,
    ...over,
  });
}

// Провайдер, який ставлячи питання реально чекає відповіді (ctx.waitGate) і веде
// власний пазливий таймер (ctx.isPaused) — так само, як pi/claude/cursor провайдери.
class AskProvider {
  id = 'ask';
  name = 'Ask Agent';
  description = 'тестовий агент із питанням';
  seen = null;
  answerDelayMs = 1200;
  async run(ctx) {
    const qq = questions.createQuestion({ runId: ctx.runId, taskId: ctx.task.id, provider: 'ask', question: 'Який варіант обрати?', options: ['A', 'B'], timeoutSec: 600 });
    setTimeout(() => questions.answerQuestion(qq.id, 'Бери A'), this.answerDelayMs);

    const deadline = createDeadline({
      timeoutMs: ctx.timeoutMs,
      checkMs: 50,
      isPaused: ctx.isPaused || (() => false),
      onExpire: () => { deadline.killed = true; },
    });

    const gate = await Promise.race([
      ctx.waitGate().then(() => 'gate-resolved'),
      settle(4000).then(() => 'gate-timeout'),
    ]);
    const after = questions.getQuestion(qq.id);
    this.seen = {
      gate,
      status: after.status,
      answer: after.answer,
      pausedMs: deadline.pausedMs(),
      elapsedMs: deadline.elapsedMs(),
      killed: !!deadline.killed,
      askEnv: ctx.askEnv,
      timeoutMs: ctx.timeoutMs,
    };
    deadline.stop();
    return {
      status: 'success', exitCode: 0,
      finalMessage: `відповідь=${after.answer ?? ''}`,
      stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null,
      pausedMs: this.seen.pausedMs,
    };
  }
}
const ask = new AskProvider();
providers.set('ask', ask);

test('питання посеред прогону: пауза, відповідь, продовження; тайм-аут не згорає', async () => {
  // це піймає: звичайний setTimeout вбив би прогін на 1-й секунді, поки людина думає
  const task = makeTask();
  const enq = runner.enqueue(task, 'manual');
  assert.equal(enq.queued, true, 'прогін має стартувати');
  const run0 = await waitRunDone(task.id);
  assert.equal(ask.seen.gate, 'gate-resolved', 'waitGate повинен розкритися після відповіді людини');
  assert.equal(ask.seen.status, 'answered');
  assert.equal(ask.seen.answer, 'Бери A', 'агент бачить текст відповіді');
  assert.equal(ask.seen.killed, false, 'тайм-аут не повинен спрацювати під час паузи');
  assert.ok(ask.seen.pausedMs >= 1000, `пауза рахується окремо (pausedMs=${ask.seen.pausedMs})`);

  assert.equal(run0.status, 'success', 'прогін вижив при timeout_sec=1 і паузі 1.2 с');
  const run = store.getRun(run0.id);
  assert.match(run.final_message ?? '', /відповідь=Бери A/);
  assert.ok((run.report.pausedMs ?? 0) >= 1000, `у звіті видно час очікування (pausedMs=${run.report.pausedMs})`);

  assert.equal(run.report.ask?.url, automatorBaseUrl(), 'агент знав, куди питати');
  assert.ok(String(run.report.ask?.helper || '').endsWith('ask.mjs'), 'агенту передано шлях до хелпера');
});
test('env питань вимикається налаштуванням ask_user_enabled=0', async () => {
  // це піймає: вимкнений перемикач, а агент усе одно має інструкцію та env
  ask.answerDelayMs = 200;
  store.setSetting('ask_user_enabled', '0');
  assert.equal(askUserEnabled(), false);
  const task = makeTask();
  try {
    const enq = runner.enqueue(task, 'manual');
    assert.equal(enq.queued, true);
    const run0 = await waitRunDone(task.id);
    assert.deepEqual(ask.seen.askEnv, {}, 'без env-підсвітки хелпер не працюватиме');
    const run = store.getRun(run0.id);
    assert.equal(run.report.ask, null, 'у звіті немає блоку питань');
  } finally {
    store.setSetting('ask_user_enabled', '1');
    ask.answerDelayMs = 1200;
  }
  assert.equal(askUserEnabled(), true);
});

test('блок-питання у фінальному звіті → чекає відповідь і потрапляє в наступний прогін', async () => {
  // це піймає: звіт закінчився питанням, а людина про нього не дізнається
  class BlockProvider {
    id = 'block';
    name = 'Block Agent';
    description = 'тестовий агент із блоком питання';
    lastPrompt = null;
    async run(ctx) {
      this.lastPrompt = ctx.prompt;
      return {
        status: 'success', exitCode: 0,
        finalMessage: 'Знайшов два варіанти.\n<<<QUESTION>>>Який варіант застосувати?\noptions: A | B\n<<<END_QUESTION>>>',
        stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null,
      };
    }
  }
  const block = new BlockProvider();
  providers.set('block', block);

  const task = makeTask({ provider: 'block' });
  runner.enqueue(task, 'manual');
  await waitRunDone(task.id);

  const pending = questions.listQuestions({ status: 'pending', taskId: task.id });
  assert.equal(pending.length, 1, 'після прогону має бути відкрите питання');
  assert.equal(pending[0].source, 'block');
  assert.match(pending[0].question, /Який варіант застосувати/);
  assert.deepEqual(pending[0].options, ['A', 'B']);

  const run = store.getRun(store.listRuns(task.id, { limit: 1 })[0].id);
  assert.equal(run.report.question?.text, 'Який варіант застосувати?', 'питання видно у звіт');
  // відповідь людини → наступний прогін бачить її в промпті, і більше не бачить повторно
  questions.answerQuestion(pending[0].id, 'A');
  assert.equal(questions.unconsumedAnswers(task.id).length, 1);

  runner.enqueue(task, 'manual');
  await waitRunDone(task.id);
  assert.match(block.lastPrompt, /Відповіді на твої попередні питання/, 'відповідь у промпті');
  assert.match(block.lastPrompt, /НЕ питай повторно про те, що вже затверджено/);
  assert.equal(questions.unconsumedAnswers(task.id).length, 0, 'відповідь спожита рівно один раз');

  // інструкція про хелпер і блок присутня у промпті
  assert.match(block.lastPrompt, /ask\.mjs/);
  assert.match(block.lastPrompt, /<<<END_QUESTION>>>/);
});

test('скасування прогону закриває його відкриті питання', async () => {
  // це піймає: скасований прогін назавжди тримає питання відкритим (і паузу)
  class SlowAskProvider {
    id = 'slowask';
    name = 'Slow Ask';
    description = 'тестовий агент, що довго думає після питання';
    async run(ctx) {
      questions.createQuestion({ runId: ctx.runId, taskId: ctx.task.id, question: 'Чекаю на відповідь', timeoutSec: 3600 });
      await settle(400);
      return { status: 'success', exitCode: 0, finalMessage: 'ok', stopReason: 'stop', usage: null, eventsCount: 1, errorMessage: null };
    }
  }
  providers.set('slowask', new SlowAskProvider());
  const task = makeTask({ provider: 'slowask' });
  runner.enqueue(task, 'manual');
  await settle(150);
  assert.equal(questions.listQuestions({ status: 'pending', taskId: task.id }).length, 1);
  runner.cancel(task.id);
  await waitRunDone(task.id);
  assert.equal(questions.listQuestions({ status: 'pending', taskId: task.id }).length, 0, 'питання закрито');
});
