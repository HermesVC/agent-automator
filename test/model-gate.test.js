// model-gate (пре-скрипт для локальної моделі) — живі тести на мок-серверах (без GPU).
// Очікування — зі специфікації (README «Пре-/пост-скрипти», ARCHITECTURE §4.7):
//  ok → одразу exit 0; loading → чекає БЕЗ батика; сервера немає → бат від'єдлано + чекає;
//  бат вийшов достроково → fail; error → fail; тайм-аут → fail.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-'));
const gate = path.resolve('scripts/model-gate.mjs');

// Мок-бат: піднімає health-сервер і тримається живим (як бат з `pause`)
const mockBatAlive = path.join(tmp, 'mock-bat-alive.mjs');
const mockBatPidFile = path.join(tmp, 'mock-bat-alive.pid');
fs.writeFileSync(mockBatAlive, `
import http from 'node:http';
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(mockBatPidFile)}, String(process.pid));
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  if (req.url === '/health') { res.setHeader('content-type','application/json'); res.end(JSON.stringify({ status: 'ok' })); }
  else res.statusCode = 404, res.end('nf');
}).listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`);
// Мок-бат, що виходить одразу (не піднімає сервер)
const mockBatFail = path.join(tmp, 'mock-bat-fail.mjs');
fs.writeFileSync(mockBatFail, `process.exit(3);`);

function runGate(args, { timeoutMs = 25000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [gate, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(t); resolve({ code, signal, out }); });
  });
}

import { createServer } from 'node:http';

test('gate: health=ok → exit 0 одразу, бат не запускається', async () => {
  const srv = await new Promise((r) => {
    const s = createServer((req, res) => {
      if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status: 'ok' })); }
      else res.statusCode = 404, res.end('nf');
    });
    s.listen(19901, '127.0.0.1', () => r(s));
  });
  after(() => new Promise((r) => srv.close(r)));
  const before = Date.now();
  const r = await runGate(['--port', '19901', '--bat', 'definitely-not-run-xyz.bat', '--wait-sec', '10']);
  const secs = (Date.now() - before) / 1000;
  assert.equal(r.code, 0, `це піймає: модель уже активна, але gate не пройшов (out: ${r.out.slice(-300)})`);
  assert.ok(secs < 5, `це піймає: з ok gate має пройти одразу (йде ${secs.toFixed(1)} c)`);
});

test('gate: health=loading → чекає без батика, потім ok → exit 0', async () => {
  let n = 0;
  const srv = await new Promise((r) => {
    const s = createServer((req, res) => {
      if (req.url === '/health') {
        n++;
        const status = n < 3 ? 'loading' : 'ok';
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status }));
      } else res.statusCode = 404, res.end('nf');
    });
    s.listen(19902, '127.0.0.1', () => r(s));
  });
  after(() => new Promise((r) => srv.close(r)));
  const r = await runGate(['--port', '19902', '--bat', 'definitely-not-run-xyz.bat', '--wait-sec', '30']);
  assert.equal(r.code, 0, `це піймає: loading → ok, але gate збився (out: ${r.out.slice(-300)})`);
  assert.ok(n >= 3, 'це піймає: gate не дочекався готовності');
  assert.match(r.out, /loading/i, 'це піймає: loading-статус не видно в логах gate');
});

test('gate: сервера немає → запускає від’єдланий бат і чекає до ok', async () => {
  const batCmd = `${process.execPath} ${mockBatAlive} 19903`; // внутрішніх кавичок немає — tmp-шлях без пробілів
  const r = await runGate(['--port', '19903', '--bat', batCmd, '--wait-sec', '30']);
  assert.equal(r.code, 0, `це піймає: бат підніс сервер, але gate збився (out: ${r.out.slice(-300)})`);
  assert.match(r.out, /від'єдлано|від'єдна|запускаю бат/i, 'це піймає: запуск батика не заloggено');
  // сервер від'єдланого батика має лишатись живим після виходу gate
  const alive = await fetch(`http://127.0.0.1:19903/health`).then((x) => x.json()).catch(() => null);
  assert.equal(alive?.status, 'ok', 'це піймає: після виходу gate сервер батика мертвий');
  // прибрати мок-бат (від'єдланий процес)
  try {
    const pid = Number(fs.readFileSync(mockBatPidFile, 'utf8'));
    process.kill(pid, 'SIGTERM');
  } catch { /* вже мертвий */ }
});

test('gate: бат виходить достроково → fail (exit 1)', async () => {
  const batCmd = `${process.execPath} ${mockBatFail}`;
  const before = Date.now();
  const r = await runGate(['--port', '19904', '--bat', batCmd, '--wait-sec', '20']);
  const secs = (Date.now() - before) / 1000;
  assert.equal(r.code, 1, `це піймає: мертвий бат, але gate пройшов (out: ${r.out.slice(-300)})`);
  assert.match(r.out, /FAIL/, 'це піймає: fail без пояснення');
  assert.ok(secs < 15, `це піймає: gate не помітив достроковий вихід батика (йде ${secs.toFixed(1)} c)`);
});

test('gate: health=error → fail одразу', async () => {
  const srv = await new Promise((r) => {
    const s = createServer((req, res) => {
      if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status: 'error', message: 'модель пошкоджена' })); }
      else res.statusCode = 404, res.end('nf');
    });
    s.listen(19905, '127.0.0.1', () => r(s));
  });
  after(() => new Promise((r) => srv.close(r)));
  const r = await runGate(['--port', '19905', '--bat', 'definitely-not-run-xyz.bat', '--wait-sec', '10']);
  assert.equal(r.code, 1, 'це піймає: сервер з error-статусом, але gate пройшов');
  assert.match(r.out, /FAIL.*помилк/i, 'це піймає: fail не пояснює причину (error-статус сервера)');
});

test('gate: тайм-аут → fail (exit 1)', async () => {
  // порт без сервера, бат відсутній → gate чекає до deadline і збивається
  const before = Date.now();
  const r = await runGate(['--port', '19906', '--wait-sec', '5']);
  const secs = (Date.now() - before) / 1000;
  assert.equal(r.code, 1, 'це піймає: тайм-аут, але gate пройшов');
  assert.match(r.out, /тайм-аут/i, 'це піймає: тайм-аут не відображено в повідомленні');
  assert.ok(secs >= 4 && secs < 12, `це піймає: тайм-аут 5 c не дотримано (фактично ${secs.toFixed(1)} c)`);
});

after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
});
