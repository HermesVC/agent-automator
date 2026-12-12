// Багатомовність UI + експорт/імпорт.
// Очікування — з задуму feature, не з коду:
//  1) усі чотири словники мають ОДНАКОВИЙ набір ключів і одинакові змінні {x};
//  2) файли UI лишаються валідним ESM (великий механічний рефактор ламає саме синтаксис);
//  3) експорт — це конфігурація (без id, без стану черги, без звітів);
//  4) імпорт проходить ту саму валідацію, що й POST /api/tasks, і НЕ чіпає шляхи до бінаріїв.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-port-'));
process.env.AUTOMATOR_DATA = dataDir;
process.env.AUTOMATOR_CONSOLE = 'off';

const { initDb, closeDb } = await import('../src/db.js');
initDb();
process.on('exit', () => { try { closeDb(); } catch { /* уже закрита */ } });

const { createTask, listTasks, getSetting, setSetting } = await import('../src/store.js');
const { createApi } = await import('../src/api.js');
const express = (await import('express')).default;
const { TASK_SCHEMA, BACKUP_SCHEMA, safeFilename } = await import('../src/portable.js');
const { LANGS, dictKeys, localeTag, pickLang, setLang, tx } = await import('../public/i18n.js');
const { OUTPUT_KINDS } = await import('../public/output-view.js');

let server = null;
let base = '';
async function withApi(fn) {
  if (!server) {
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api', createApi());
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  return fn(base);
}
after(() => { if (server) return new Promise((r) => server.close(r)); });

async function apiSend(url, method, body) {
  return withApi(async (b) => {
    const res = await fetch(b + '/api' + url, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, json: await res.json() };
  });
}
const apiGet = (url) => apiSend(url, 'GET');
const apiPost = (url, body) => apiSend(url, 'POST', body);
const apiPut = (url, body) => apiSend(url, 'PUT', body);

function uniqueName(prefix) {
  return `${prefix}-${Math.random().toString(16).slice(2, 8)}`;
}

function makeApiTask(over = {}) {
  return {
    name: uniqueName('exp'),
    provider: 'shell',
    prompt: 'роби тільки read-only',
    workdirs: [dataDir],
    intervalMs: 3600000,
    timeoutSec: 900,
    thinkingLevel: 'medium',
    runMode: 'rpc',
    preScript: 'node gate.mjs',
    memory: 'стан: 3 ключі',
    askBeforeRun: true,
    ...over,
  };
}

// повноцінний портативний об'єкт задачі (snake_case, як у файлі експорту)
function portableTask(over = {}) {
  return {
    name: uniqueName('imp'), provider: 'shell', prompt: 'перший варіант', workdirs: [dataDir],
    interval_ms: 3600000, timeout_sec: 900, pi_args: '', shell_command: '', memory: '',
    session_log: '', session_log_enabled: false, session_log_max_tokens: null,
    ask_before_run: false, pre_script: '', post_script: '',
    thinking_level: 'low', run_mode: 'json', enabled: true,
    ...over,
  };
}

// ---------- 1. словники ----------

// це піймає «переклав три мови, а четверту забув» і «в англійській зник ключ»
test('i18n: усі словники мають той самий набір ключів, що й uk', () => {
  const uk = dictKeys('uk');
  assert.ok(uk.length > 100, `uk-словник підозріло малий: ${uk.length}`);
  const ukSet = new Set(uk);
  for (const { id } of LANGS) {
    const keys = dictKeys(id);
    const missing = uk.filter((k) => !keys.includes(k));
    const extra = keys.filter((k) => !ukSet.has(k));
    assert.deepEqual(missing, [], `${id}: бракує ключів ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `${id}: зайві ключі ${extra.join(', ')}`);
  }
});

// це піймає переклад із загубленою змінною: «показано {shown}» → «показано »
test('i18n: жоден ключ не лишився непекладеним і набір змінних {x} збігається з uk', () => {
  const varsOf = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');
  setLang('uk');
  const baseline = {};
  for (const key of dictKeys('uk')) baseline[key] = varsOf(tx(key));
  for (const { id } of LANGS) {
    setLang(id);
    for (const key of dictKeys('uk')) {
      const out = tx(key);
      assert.notEqual(out, key, `${id}: ключ ${key} не перекладений`);
      assert.ok(String(out).trim().length > 0, `${id}: порожнє значення ${key}`);
      assert.equal(varsOf(out), baseline[key], `${id}: ${key} — змінні ${baseline[key]} не збіглися`);
    }
  }
});

// це піймає поломку інтерполяції (змінна не підставилась → у UI «{shown}»)
test('i18n: tx підставляє змінні й локалізує час', () => {
  setLang('en');
  assert.equal(tx('out_shown', { state: 'run', id: 7, shown: 3, total: 9 }), 'run #7 · showing 3 of 9');
  assert.equal(localeTag(), 'en-GB');
  setLang('uk');
  assert.equal(tx('dur_min_s', { m: 2, s: 5 }), '2 х 5 с');
  assert.equal(localeTag(), 'uk-UA');
});

// це піймає переклад «в порожнечу»: невідома фраза повертається дослівно,
// тож текст з сервера (не ключ) лишається видимим
test('i18n: невідома фраза не зникає, невідома мова падає на uk', () => {
  setLang('pl');
  assert.equal(tx('сервер щось написав'), 'сервер щось написав');
  assert.equal(pickLang('de'), 'uk', 'невідома мова з сервера → uk');
  assert.equal(pickLang('ru'), 'ru');
  setLang('pl');
  assert.equal(localeTag(), 'pl-PL');
  setLang('nie-i-zovsim');
  assert.equal(localeTag(), 'uk-UA', 'невідома мова → uk');
});

// ---------- 2. UI-файли: синтаксис і ключі ----------

function checkSyntax(rel) {
  const src = fs.readFileSync(path.join(appDir, rel), 'utf8');
  const tmp = path.join(dataDir, path.basename(rel, '.js') + '.syntax.mjs');
  fs.writeFileSync(tmp, src);
  try {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  } catch (e) {
    assert.fail(`${rel}: синтаксис зламано — ${String(e.stderr || e.message).slice(0, 500)}`);
  }
}

// це піймає незакрите відкривання шаблону/дужку після масової заміни рядків на tx()
test('i18n: файли UI — валідний ESM', () => {
  for (const f of ['public/i18n.js', 'public/app.js', 'public/questions-ui.js', 'public/output-view.js']) {
    checkSyntax(f);
  }
});

// це піймає одруківку в ключі: tx('steer_pleaceholder') не падає, а показує сам ключ у UI
test('i18n: у UI немає посилань на неіснуючі ключі', () => {
  const known = new Set(dictKeys('uk'));
  const bad = [];
  for (const f of ['public/app.js', 'public/questions-ui.js']) {
    const src = fs.readFileSync(path.join(appDir, f), 'utf8');
    for (const m of src.matchAll(/tx\(\s*'([a-z0-9_]+)'/g)) {
      if (!known.has(m[1])) bad.push(`${f}: ${m[1]}`);
    }
  }
  assert.deepEqual(bad, [], `немає таких ключів у словнику:\n${bad.join('\n')}`);
  for (const k of OUTPUT_KINDS) {
    assert.ok(known.has(k.label), `OUTPUT_KINDS.label "${k.label}" не є ключем словника`);
  }
});

// ---------- 3. експорт ----------

// це піймає експорт, у якому загубились нові поля (thinking_level/run_mode) —
// саме так уже губились поля в INSERT
test('export: задача → файл із усіма конфігураційними полями і без локального стану', async () => {
  const created = await apiPost('/tasks', makeApiTask());
  assert.equal(created.status, 200);
  const id = created.json.task.id;
  const out = await apiGet(`/tasks/${id}/export`);
  assert.equal(out.status, 200);
  const cd = out.headers.get('content-disposition') || '';
  assert.match(cd, /^attachment; filename="task-\d+-/, 'браузер мусить зберігати файл, а не відкривати');
  assert.ok(cd.includes('.json"'), 'імʼя файла мусить лишатись .json');
  assert.ok(!/[^\x00-\xff]/.test(cd), 'заголовок мусить лишатись latin1-safe (інакше Node кине ERR_INVALID_CHAR)');
  assert.equal(out.json.schema, TASK_SCHEMA);
  const t = out.json.task;
  assert.equal(t.thinking_level, 'medium');
  assert.equal(t.run_mode, 'rpc');
  assert.equal(t.pre_script, 'node gate.mjs');
  assert.equal(t.memory, 'стан: 3 ключі');
  assert.equal(t.ask_before_run, true);
  assert.equal(t.enabled, true);
  // локальний стан конкретної бази не належить до файлу
  for (const gone of ['id', 'next_run_at', 'last_run_at', 'last_status', 'approval_pending']) {
    assert.ok(!(gone in t), `експорт не повинен нести ${gone}`);
  }
  assert.deepEqual(Object.keys(t).sort(), [
    'ask_before_run', 'enabled', 'interval_ms', 'memory', 'name', 'pi_args', 'post_script', 'pre_script',
    'prompt', 'provider', 'run_mode', 'session_log', 'session_log_enabled', 'session_log_max_tokens',
    'shell_command', 'thinking_level', 'timeout_sec', 'workdirs',
  ].sort());
});

// це піймає регресію F1: кирилиця в назві → ERR_INVALID_CHAR у заголовку → 500 замість файлу
test('export: задача з кирилицею в назві — 200 і latin1-safe заголовок (RFC 5987)', async () => {
  const name = `Перевірка — експорт ${Math.random().toString(16).slice(2, 6)}`;
  const created = await apiPost('/tasks', makeApiTask({ name }));
  assert.equal(created.status, 200);
  const out = await apiGet(`/tasks/${created.json.task.id}/export`);
  assert.equal(out.status, 200, 'кирилиця в назві не має давати 500');
  const cd = out.headers.get('content-disposition') || '';
  assert.ok(!/[^\x00-\xff]/.test(cd), 'заголовок latin1-safe');
  assert.ok(cd.includes("filename*=UTF-8''"), 'має бути RFC 5987 UTF-8 версія імені');
  assert.equal(out.json.task.name, name);
});

// це піймає порожній бекап і випадковий набір полів налаштувань
test('export: повний бекап = налаштування + усі задачі, шляхи до бінаріїв лише для довідки', async () => {
  await apiPost('/tasks', makeApiTask());
  const out = await apiGet('/export');
  assert.equal(out.status, 200);
  assert.match(out.headers.get('content-disposition') || '', /agent-automator-backup-\d{4}-\d{2}-\d{2}\.json/);
  assert.equal(out.json.schema, BACKUP_SCHEMA);
  assert.equal(out.json.app, 'agent-automator');
  assert.ok(out.json.tasks.length >= 1);
  assert.deepEqual(Object.keys(out.json.settings).sort(), [
    'askUserEnabled', 'binaries', 'defaultProvider', 'language', 'maxConcurrent', 'piCli', 'piNode',
    'retentionDays', 'sessionLogMaxTokens',
  ].sort());
});

// ---------- 4. імпорт ----------

// це піймає імпорт, що не проходить валідацію API: кривий файл «якось зайшов» ламає базу
test('import: merge додає, повторний імпорт пропускає, overwrite оновлює', async () => {
  const t = portableTask();
  const first = await apiPost('/import', { data: { schema: TASK_SCHEMA, task: t }, mode: 'merge', onConflict: 'skip' });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.created, [t.name]);
  assert.equal(first.json.errors.length, 0);

  const again = await apiPost('/import', { data: { schema: TASK_SCHEMA, task: t }, mode: 'merge', onConflict: 'skip' });
  assert.deepEqual(again.json.created, []);
  assert.equal(again.json.skipped[0]?.reason, 'duplicate_name', 'конфлікт за назвою має бути пояснений');

  const over = await apiPost('/import', {
    data: { schema: TASK_SCHEMA, task: { ...t, prompt: 'оновлений варіант', thinking_level: 'high' } },
    mode: 'merge', onConflict: 'overwrite',
  });
  assert.deepEqual(over.json.updated, [t.name]);
  const stored = listTasks().find((x) => x.name === t.name);
  assert.equal(stored.prompt, 'оновлений варіант');
  assert.equal(stored.thinking_level, 'high');
});

// це піймає випадковий «replace» без підтвердження — він мусить знищити задачі лише явно
test('import: replace без confirm → 400; з confirm знімає старі задачі', async () => {
  const old = makeApiTask({ name: uniqueName('old') });
  const c = await apiPost('/tasks', old);
  assert.equal(c.status, 200);
  const backup = { schema: BACKUP_SCHEMA, tasks: [portableTask({ name: uniqueName('fresh'), enabled: false, interval_ms: 60000, timeout_sec: 300 })] };

  const denied = await apiPost('/import', { data: backup, mode: 'replace' });
  assert.equal(denied.status, 400);
  assert.ok(listTasks().some((x) => x.name === old.name), 'без підтвердження задачі мусять лишитись');

  const done = await apiPost('/import', { data: backup, mode: 'replace', confirm: true });
  assert.equal(done.status, 200);
  assert.equal(listTasks().length, 1);
  assert.equal(listTasks()[0].name, backup.tasks[0].name);
  assert.equal(listTasks()[0].enabled, false, 'прапорець enabled теж переноситься');
});

// це піймає регресію F4: replace з невалідною задачею в файлі руйнував УСІ задачі і повертав 400
test('import: replace з невалідною задачею → 400, база НЕ руйнується', async () => {
  const keeper = makeApiTask({ name: uniqueName('keep') });
  const c = await apiPost('/tasks', keeper);
  assert.equal(c.status, 200);
  const okName = uniqueName('ok');
  const backup = {
    schema: BACKUP_SCHEMA,
    tasks: [portableTask({ name: okName }), { name: 'зламана', workdirs: [] }],
  };
  const res = await apiPost('/import', { data: backup, mode: 'replace', confirm: true });
  assert.equal(res.status, 400);
  assert.ok(res.json.errors.length >= 1, 'причина відкинення має бути');
  assert.ok(listTasks().some((x) => x.name === keeper.name), 'існуюча задача лишилась — деструктивний імпорт не відбувся');
  assert.ok(!listTasks().some((x) => x.name === okName), 'валідна задача з невалідного файлу теж не імпортується (атомарність)');
});

// це піймає перенесення шляхів до бінаріїв — на чужій машині з таким файлом усе ламається
test('import: переносимі налаштування застосовуються, шляхи до бінаріїв — ні', async () => {
  const binBefore = getSetting('cursor_bin', '');
  const cliBefore = getSetting('pi_cli', '');
  const res = await apiPost('/import', {
    mode: 'merge',
    data: {
      schema: BACKUP_SCHEMA,
      settings: {
        retentionDays: 33, maxConcurrent: 2, sessionLogMaxTokens: 9000, askUserEnabled: false,
        language: 'pl', binaries: { cursor: 'C:\\інше\\agent.cmd' }, piCli: 'C:\\інше\\cli.js', piNode: 'C:\\інше\\node.exe',
      },
      tasks: [portableTask({ name: uniqueName('set'), interval_ms: 60000, timeout_sec: 120 })],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.settings.applied.retentionDays, 33);
  assert.equal(res.json.settings.applied.language, 'pl');
  assert.ok(res.json.settings.skippedPaths.includes('binaries'));
  assert.equal(getSetting('retention_days'), '33');
  assert.equal(getSetting('cursor_bin', ''), binBefore, 'шлях до бінарія не мусив змінитись');
  assert.equal(getSetting('pi_cli', ''), cliBefore);
});

// це піймає «імпорт сміття повертає 200 і мовчки нічого не робить»
test('import: битий або чужий файл → 400 з текстом причини', async () => {
  const junk = await apiPost('/import', { data: { hello: 'world' } });
  assert.equal(junk.status, 400);
  assert.match(junk.json.errors[0].error, /schema|JSON/);

  const broken = await apiPost('/import', { data: { schema: TASK_SCHEMA, task: { name: 'без промпту', workdirs: [] } } });
  assert.equal(broken.status, 400);
  assert.match(broken.json.errors[0].error, /промпт|каталог/);
  assert.ok(!listTasks().some((x) => x.name === 'без промпту'), 'невалідна задача не створюється');
});

// ---------- 5. мова як налаштування сервера ----------

// це піймає «мова перемикається лише в одному браузері й губиться після перезавантаження»
test('settings: мова зберігається на сервері й потрапляє в /state', async () => {
  const ok = await apiPut('/settings', { language: 'ru' });
  assert.equal(ok.status, 200);
  const st = await apiGet('/state');
  assert.equal(st.json.language, 'ru');
  assert.deepEqual(st.json.languages, ['uk', 'ru', 'en', 'pl']);
  const bad = await apiPut('/settings', { language: 'de' });
  assert.equal(bad.status, 400, 'невідома мова не повинна записуватись');
  const st2 = await apiGet('/state');
  assert.equal(st2.json.language, 'ru');
  setSetting('ui_language', 'uk');
});

test('portable: safeFilename не ламається на кирилиці та заборонених символах', () => {
  assert.equal(safeFilename('Jira monitor — Needs Rework', 'task-4'), 'task-4-Jira-monitor-—-Needs-Rework.json');
  assert.match(safeFilename('а/б:в*г?"<>|', 'task'), /^task-\S+\.json$/);
  assert.equal(safeFilename('', 'task'), 'task-untitled.json');
});

// заглушка, щоб імпорти store використовувались (createTask — прямий шлях без API)
test('portable: імпорт проходить ту саму валідацію, що й API (кривий provider → помилка)', async () => {
  const before = listTasks().length;
  const res = await apiPost('/import', { data: { schema: TASK_SCHEMA, task: portableTask({ provider: 'no-such-agent' }) }, mode: 'merge' });
  assert.equal(res.status, 400);
  assert.match(res.json.errors[0].error, /Провайдер|провайдер/);
  assert.equal(listTasks().length, before);
  const direct = createTask({
    name: uniqueName('direct'), provider: 'shell', prompt: 'x', workdirs: [dataDir],
    interval_ms: 60000, timeout_sec: 120, enabled: false,
  });
  assert.ok(direct.id);
});
