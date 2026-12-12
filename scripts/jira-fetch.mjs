#!/usr/bin/env node
// Пре-скрипт для планового монітора Jira: ТІЛЬКИ читає Jira і пише компактний JSON.
// Агент далі читає файл замість того, щоб гоняти MCP/REST сам (раніше на це йшла
// більшість ходу прогону). Нічого не пише в Jira — жодного POST/PUT/DELETE.
//
//   node "<автоматор>/scripts/jira-fetch.mjs"                       # дефолт: мої Needs Rework у відкритому спринті
//   node "<автоматор>/scripts/jira-fetch.mjs" --jql '...' --out tmp/jira.json
//   node "<автоматор>/scripts/jira-fetch.mjs" --fixture raw.json    # офлайн-нормалізація (тести)
//
// Креденшали: .jira.env (JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_CLOUD_ID).
// Пошук: AUTOMATOR_JIRA_ENV → ~/.pi/agent/skills/jira-task-context/.jira.env.
// Токен у вивід не потрапляє.
//
// Коди виходу: 0 = JSON записано, 1 = Jira недоступна/порожня помилка, 2 = misuse/немає креденшалів.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Дефолтний запит читається з локального файлу ПОЗА репо (data/jira-default-jql.txt) або з
// env AUTOMATOR_JIRA_DEFAULT_JQL — щоб account-id assignee не потрапляв у git.
function loadDefaultJql() {
  const fromEnv = String(process.env.AUTOMATOR_JIRA_DEFAULT_JQL || '').trim();
  if (fromEnv) return fromEnv;
  try { return fs.readFileSync(path.join(appDir, 'data', 'jira-default-jql.txt'), 'utf8').trim(); } catch { return ''; }
}
const DEFAULT_JQL = loadDefaultJql();
const SEARCH_FIELDS = 'summary,status,updated,created,issuetype,priority,labels,parent,subtasks,issuelinks,description,customfield_10000';
const DETAIL_FIELDS = 'comment,subtasks,issuelinks,customfield_10000';
const MAX_ISSUES = 15;
const COMMENT_KEEP = 5;
const COMMENT_CHARS = 700;
const DESCRIPTION_CHARS = 900;

function parseArgs(argv) {
  const a = { jql: DEFAULT_JQL, out: '', env: '', fixture: '', maxIssues: MAX_ISSUES, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--jql') a.jql = String(argv[++i] ?? '');
    else if (k === '--jql-file') {
      const f = String(argv[++i] ?? '');
      try { a.jql = fs.readFileSync(f, 'utf8').trim(); }
      catch (e) { console.error(`Не вдалося прочитати --jql-file ${f}: ${e.message}`); process.exit(2); }
    }
    else if (k === '--out') a.out = String(argv[++i] ?? '');
    else if (k === '--env') a.env = String(argv[++i] ?? '');
    else if (k === '--fixture') a.fixture = String(argv[++i] ?? '');
    else if (k === '--max-issues') a.maxIssues = Math.max(1, Number(argv[++i]) || MAX_ISSUES);
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

function envFileCandidates(explicit) {
  if (explicit) return [path.resolve(explicit)];
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return [
    process.env.AUTOMATOR_JIRA_ENV,
    path.join(home, '.pi', 'agent', 'skills', 'jira-task-context', '.jira.env'),
  ].filter(Boolean).map((p) => path.resolve(p));
}

function loadEnvFile(p) {
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

function adfText(node, max = 4000) {
  // Jira API 3 віддає текст коментаря ADF-деревом, не рядком.
  const out = [];
  const walk = (n, depth = 0) => {
    if (!n || typeof n !== 'object' || out.join('\n').length > max) return;
    if (n.type === 'text') { out.push(String(n.text ?? '')); return; }
    if (n.type === 'hardBreak') { out.push('\n'); return; }
    if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'listItem') {
      for (const c of n.content || []) walk(c, depth + 1);
      out.push('\n');
      return;
    }
    for (const c of n.content || []) walk(c, depth + 1);
  };
  walk(node);
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

function truncate(s, n) {
  const t = String(s ?? '').replace(/\r/g, '');
  return t.length > n ? t.slice(0, n) + `… (+${t.length - n})` : t;
}

// Пошук: новий endpoint /rest/api/3/search/jql (старий /search віддає 410 Gone).
async function searchAll(base, headers, jql, maxIssues) {
  const issues = [];
  let token = '';
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ jql, maxResults: '50', fields: SEARCH_FIELDS, expand: 'renderedFields' });
    if (token) qs.set('nextPageToken', token);
    const r = await fetch(`${base}/rest/api/3/search/jql?${qs}`, { headers, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`search/jql → HTTP ${r.status}: ${truncate(await r.text(), 300)}`);
    const body = await r.json();
    // Новий endpoint віддає {issues, nextPageToken, isLast}; старий формат — {data, ...}.
    const list = body.issues || body.data || body.values || [];
    issues.push(...list);
    if (body.isLast === false && body.nextPageToken) token = body.nextPageToken;
    else break;
    if (issues.length >= maxIssues) break;
  }
  return issues.slice(0, maxIssues);
}

async function issueDetail(base, headers, key) {
  const r = await fetch(`${base}/rest/api/3/issue/${encodeURIComponent(key)}?fields=${DETAIL_FIELDS}`, { headers, signal: AbortSignal.timeout(30000) });
  if (!r.ok) return { key, error: `HTTP ${r.status}` };
  return r.json();
}

function commentList(fields) {
  const arr = fields?.comment?.comments || [];
  return arr.slice(-COMMENT_KEEP).map((c) => ({
    author: c.author?.displayName || c.author?.name || '?',
    created: c.created,
    body: truncate(adfText(c.body), COMMENT_CHARS),
  }));
}

function subtasksOf(fields) {
  // У API 3 підзадача = {key, fields: {summary, status}} — статус саме в fields.
  return (fields?.subtasks || []).map((s) => ({
    key: s.key,
    status: s.fields?.status?.name ?? s.status?.name ?? null,
    statusId: s.fields?.status?.id ?? s.status?.id ?? null,
    summary: truncate(s.fields?.summary ?? s.summary ?? '', 200),
  }));
}

function linksOf(fields) {
  return (fields?.issuelinks || []).map((l) => {
    const out = l.inwardIssue ? l.inwardIssue : l.outwardIssue;
    return {
      type: l.type?.name || '?',
      key: out?.key || '?',
      status: out?.fields?.status?.name || null,
      summary: truncate(out?.fields?.summary ?? '', 200),
    };
  });
}

// У рядку-конструкції `{pullrequest={…}, json={…}}` виділяємо JSON-частину підрахунком дужок
// (регулярка тут ламається на вкладених `}}`).
function extractJsonAfter(s, marker) {
  const i = s.indexOf(marker);
  if (i === -1) return null;
  const start = s.indexOf('{', i);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = start; j < s.length; j++) {
    const ch = s[j];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, j + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

// development — кастомне поле борда: скільки PR/branch по задачі (Bitbucket Cloud).
function devOf(fields) {
  const raw = fields?.customfield_10000;
  if (!raw) return null;
  if (typeof raw === 'string') {
    const parsed = extractJsonAfter(raw, 'json=');
    const summary = parsed?.cachedValue?.summary || parsed?.summary || null;
    const pick = (k) => (summary?.[k]?.overall ? {
      count: summary[k].overall.count ?? null,
      state: summary[k].overall.state ?? null,
      open: summary[k].overall.open ?? null,
      lastUpdated: summary[k].overall.lastUpdated ?? null,
    } : null);
    return {
      pullrequest: pick('pullrequest'),
      branch: pick('branch'),
      commit: pick('commit'),
      instance: summary?.pullrequest?.byInstanceType?.bitbucket || summary?.branch?.byInstanceType?.bitbucket ? 'bitbucket' : null,
      raw: truncate(raw, 300),
    };
  }
  if (Array.isArray(raw)) return { items: raw.map((d) => devOf({ customfield_10000: d })).filter(Boolean) };
  if (typeof raw === 'object') {
    return { pullrequest: raw.pullrequest || null, branch: raw.branch || null, raw: truncate(JSON.stringify(raw), 300) };
  }
  return { raw: truncate(String(raw), 300) };
}

function normalize(rawList, { jql, site }) {
  const issues = rawList.map((it) => {
    const f = it.fields || {};
    return {
      key: it.key,
      id: it.id,
      summary: truncate(f.summary, 300),
      status: f.status?.name || null,
      statusId: f.status?.id || null,
      issuetype: f.issuetype?.name || null,
      priority: f.priority?.name || null,
      labels: f.labels || [],
      updated: f.updated || null,
      created: f.created || null,
      parent: f.parent?.key || null,
      description: truncate(typeof f.description === 'string' ? f.description : adfText(f.description), DESCRIPTION_CHARS),
      subtasks: subtasksOf(f),
      links: linksOf(f),
      development: devOf(f),
      comments: commentList(f),
    };
  });
  return {
    schema: 'jira-monitor/v1',
    fetchedAt: new Date().toISOString(),
    site,
    jql,
    count: issues.length,
    issues,
  };
}

function printSummary(doc) {
  console.log(`Jira ${doc.site}: ${doc.count} задач (JQL: ${doc.jql})`);
  for (const i of doc.issues) {
    const st = i.status ? `[${i.status}]` : '';
    console.log(`  ${i.key} ${st} ${i.updated || ''} — ${i.summary}`);
    for (const c of i.comments.slice(-2)) console.log(`      ${c.created} ${c.author}: ${c.body.split('\n')[0].slice(0, 120)}`);
    for (const s of i.subtasks) console.log(`      subtask ${s.key} [${s.status}] ${s.summary.slice(0, 100)}`);
    for (const l of i.links) console.log(`      link ${l.type} ${l.key} [${l.status}] ${l.summary.slice(0, 100)}`);
    if (i.development?.pullrequest?.count) console.log(`      PR: ${i.development.pullrequest.count} (${i.development.pullrequest.state})`);
    if (i.development?.branch?.count) console.log(`      branch: ${i.development.branch.count}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: jira-fetch.mjs [--jql "..."] [--jql-file <file>] [--out <file>] [--env <.jira.env>] [--fixture <raw.json>] [--max-issues N] [--quiet]');
    return 0;
  }
  if (!args.jql.trim()) {
    console.error('Порожня JQL — не треба викликати скрипт без запиту.');
    return 2;
  }

  let doc;
  if (args.fixture) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(args.fixture), 'utf8'));
    const list = Array.isArray(raw) ? raw : raw.data || raw.issues || [];
    doc = normalize(list, { jql: args.jql, site: 'fixture' });
  } else {
    const envPath = envFileCandidates(args.env).find((p) => fs.existsSync(p));
    if (!envPath) {
      console.error(`Не знайдено файл креденшалів Jira. Шукав: ${envFileCandidates(args.env).join(', ')}`);
      return 2;
    }
    const env = loadEnvFile(envPath);
    if (!env.JIRA_BASE_URL) {
      console.error(`У ${envPath} немає JIRA_BASE_URL — невідомо, який Jira-сайт читати.`);
      return 2;
    }
    const base = String(env.JIRA_BASE_URL).replace(/\/+$/, '');
    if (!env.JIRA_EMAIL || !env.JIRA_API_TOKEN) {
      console.error(`У ${envPath} немає JIRA_EMAIL/JIRA_API_TOKEN — монітор не може читати Jira.`);
      return 2;
    }
    const headers = {
      authorization: 'Basic ' + Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64'),
      accept: 'application/json',
      'content-type': 'application/json',
    };
    const raw = await searchAll(base, headers, args.jql, args.maxIssues);
    const withDetail = [];
    for (const it of raw) {
      // деталі (коментарі, підзадачі, PR) — окрема заявка на кожну задачу: агент економить ходи
      const d = await issueDetail(base, headers, it.key);
      if (d.error) withDetail.push({ key: it.key, fields: { ...it.fields, comment: { comments: [] } }, detailError: d.error });
      else withDetail.push({ key: it.key, id: it.id, fields: { ...it.fields, ...(d.fields || {}) } });
    }
    doc = normalize(withDetail, { jql: args.jql, site: base.replace(/^https?:\/\//, '') });
  }

  const dataDir = path.resolve(process.env.AUTOMATOR_DATA || path.join(appDir, 'data'));
  const outPath = path.resolve(args.out || path.join(dataDir, 'jira', 'rework-latest.json'));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(doc, null, 2));

  if (!args.quiet) printSummary(doc);
  console.log(`JIRA_FETCH ok issues=${doc.count} file=${outPath}`);
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  console.error(`jira-fetch: Jira недоступна — ${e.message}`);
  process.exitCode = 1;
});
