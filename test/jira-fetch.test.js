// Пре-скрипт монітора: scripts/jira-fetch.mjs — нормалізація відповідей Jira API 3.
// Мережі в тестах немає: використовуємо --fixture з синтетичними відповідями форми реальної Jira
// (коментарі = ADF-дерево, підзадача = {key, fields:{status}}, development = рядок-конструкція).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(appDir, 'scripts', 'jira-fetch.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-jira-'));

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args]);
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.on('error', reject);
  });
}

const FIXTURE = {
  issues: [
    {
      key: 'PROJ-1001',
      id: '100001',
      fields: {
        summary: 'Task summary A',
        status: { name: 'Needs Rework', id: '10627' },
        issuetype: { name: 'Story' },
        priority: { name: 'Medium' },
        labels: ['perf'],
        updated: '2026-10-23T13:03:52.284+0100',
        created: '2025-06-01T10:00:00.000+0100',
        description: {
          type: 'doc', version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Троха тексту опису' }] }],
        },
        subtasks: [
          { key: 'PROJ-1002', fields: { summary: 'Fix unit tests', status: { name: 'Needs Rework', id: '10627' } } },
          { key: 'PROJ-1003', fields: { summary: 'Direct download', status: { name: 'Готово', id: '10003' } } },
        ],
        issuelinks: [
          { type: { name: 'Blocks' }, outwardIssue: { key: 'PROJ-1004', fields: { summary: 'Projects do not open', status: { name: 'Needs Rework' } } } },
        ],
        customfield_10000: '{pullrequest={dataType=pullrequest, state=OPEN, stateCount=1}, json={"cachedValue":{"errors":[],"summary":{"pullrequest":{"overall":{"count":1,"lastUpdated":"2026-09-23T08:25:35.225+0100","stateCount":1,"state":"OPEN","dataType":"pullrequest","open":true},"byInstanceType":{"bitbucket":{"count":1,"name":"Bitbucket Cloud"}}}}},"isStale":true}}',
        comment: {
          comments: [
            {
              author: { displayName: 'Alex Ivanov' }, created: '2026-09-17T12:23:46.337+0100',
              body: {
                type: 'doc', version: 1,
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'Please fix merge conflicts' }] },
                  { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'src/module/file.php' }] }] }] },
                ],
              },
            },
            {
              author: { displayName: 'Maria Petrova' }, created: '2026-10-23T12:04:32.354+0100',
              body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'URGENT' }] }] },
            },
          ],
        },
      },
    },
    {
      key: 'PROJ-1004',
      id: '100004',
      fields: {
        summary: 'Projects do not open (alt)',
        status: { name: 'Needs Rework', id: '10627' },
        updated: '2026-10-23T12:35:15.536+0100',
        customfield_10000: '{branch={count=1, dataType=branch}, json={"cachedValue":{"errors":[],"summary":{"branch":{"overall":{"count":1,"lastUpdated":"2026-10-08T08:49:22.000+0100","dataType":"branch"},"byInstanceType":{"bitbucket":{"count":1,"name":"Bitbucket Cloud"}}}}},"isStale":true}}',
      },
    },
  ],
};

function writeFixture(name, obj) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, JSON.stringify(obj));
  return p;
}

test('jira-fetch: ADF-коментарі, статуси підзадач, PR/branch з рядка-конструкції', async () => {
  // це піймає: «[object Object]» у звіті замість тексту коментаря і status=null у підзадач
  const fixture = writeFixture('raw.json', FIXTURE);
  const out = path.join(tmp, 'out', 'rework-latest.json');
  const res = await run(['--fixture', fixture, '--out', out, '--quiet']);
  assert.equal(res.code, 0, `stderr: ${res.err}`);
  assert.match(res.out, /JIRA_FETCH ok issues=2/);

  const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(doc.schema, 'jira-monitor/v1');
  assert.equal(doc.count, 2);
  assert.ok(doc.jql.includes('Needs Rework'), 'JQL записана у файл — агент бачить, що саме шукали');
  assert.ok(doc.fetchedAt, ' timestamp вибірки');

  const a = doc.issues[0];
  assert.equal(a.key, 'PROJ-1001');
  assert.equal(a.status, 'Needs Rework');
  assert.equal(a.statusId, '10627');
  assert.equal(a.description, 'Троха тексту опису', 'опис теж ADF — не обʼєкт');
  assert.deepEqual(a.subtasks.map((s) => [s.key, s.status]), [['PROJ-1002', 'Needs Rework'], ['PROJ-1003', 'Готово']]);
  assert.equal(a.links[0].key, 'PROJ-1004');
  assert.equal(a.links[0].status, 'Needs Rework');

  const bodies = a.comments.map((c) => c.body);
  assert.match(bodies[0], /Please fix merge conflicts/);
  assert.match(bodies[0], /src\/module\/file\.php/, 'текст із маророваного списку теж потрібен');
  assert.ok(!bodies.join('').includes('[object Object]'), 'ADF не повинен перетворюватись на обʼєкт');
  assert.equal(a.comments.at(-1).author, 'Maria Petrova');

  assert.deepEqual(a.development.pullrequest, { count: 1, state: 'OPEN', open: true, lastUpdated: '2026-09-23T08:25:35.225+0100' });
  assert.equal(a.development.instance, 'bitbucket');
  const b = doc.issues[1];
  assert.equal(b.development.pullrequest, null, 'тільки branch — PR не вигадуємо');
  assert.equal(b.development.branch.count, 1);
  assert.deepEqual(b.comments, [], 'немає коментарів — порожній масив, не undefined');
});

test('jira-fetch: довгий коментар обмежений, файл не раздувається', async () => {
  // це піймає: один мегакоментар з'їдає весь контекст агента
  const long = { issues: [{ key: 'PROJ-2001', fields: { summary: 's', status: { name: 'Needs Rework' }, comment: { comments: [{ author: { displayName: 'X' }, created: 't', body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'абв'.repeat(4000) }] }] } }] } } }] };
  const fixture = writeFixture('long.json', long);
  const out = path.join(tmp, 'long-out.json');
  const res = await run(['--fixture', fixture, '--out', out, '--quiet']);
  assert.equal(res.code, 0, res.err);
  const body = JSON.parse(fs.readFileSync(out, 'utf8')).issues[0].comments[0].body;
  assert.ok(body.length < 900, `довжина коментаря ${body.length} має бути обмежена`);
  assert.match(body, /\(\+\d+\)/, 'видно, скільки відтинули');
});

test('jira-fetch: порожня JQL і немає креденшалів = зрозуміла помилка, не тихий нуль', async () => {
  // це піймає: пре-скрипт «успішно» пише порожній файл, агент репортує idle, хоча Jira недоступна
  const bad = await run(['--jql', '  ']);
  assert.equal(bad.code, 2);
  assert.match(bad.err + bad.out, /Порожня JQL/);

  const noCreds = await run(['--env', path.join(tmp, 'немає.env'), '--out', path.join(tmp, 'x.json')]);
  assert.equal(noCreds.code, 2);
  assert.match(noCreds.err, /Не знайдено файл креденшалів/);
});

test('jira-fetch: сирець без JSON-частини не ламає нормалізацію', async () => {
  const fixture = writeFixture('weird.json', { issues: [{ key: 'PROJ-2002', fields: { summary: 's', status: { name: 'Needs Rework' }, customfield_10000: '{pullrequest={state=OPEN' } }] });
  const out = path.join(tmp, 'weird-out.json');
  const res = await run(['--fixture', fixture, '--out', out, '--quiet']);
  assert.equal(res.code, 0, res.err);
  const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(doc.issues[0].development.pullrequest, null);
  assert.match(doc.issues[0].development.raw, /pullrequest/);
});
