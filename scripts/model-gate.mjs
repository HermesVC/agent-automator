// model-gate: пре-скрипт для задач, що потребують локальної моделі (llama-server).
//
// Використання (як pre_script задачі):
//   node scripts/model-gate.mjs --port 9797 --bat "C:\path\to\model-launcher.bat" [--wait-sec 900]
//
// Логіка (вимога: модель активна → одразу; інакше — підняти і дочекатись; помилка → прогон не стартує):
//   GET http://127.0.0.1:<port>/health
//     status=ok        → exit 0 (модел запущена)
//     status=loading   → модель підіймається — тільки чекаємо (бат НЕ запускаємо)
//     status=error/5xx → fail (сервер є, але модель пошкоджена)
//     404/ECONNREFUSED → сервера немає → запускаємо бат ВІД'ЄДЛАНО (stdio ignore, detached, unref)
//                        — бат тримає llama-server на першому плані і закінчується `pause`,
//                        тому чекати його виходу НЕ можна; далі чекаємо health=ok.
//   Бат завершився достроково (код ≠ 0) до того, як сервер став ok → fail (бат не піднімає сервер).
//   Тайм-аут (default 900 c) → fail.
//
// Вихід: 0 = модель готова; 1 = не вдалося (пре-скрипт зупинить прогон).
// Без залежностей (node:http / node:child_process / node:process).
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1 || i + 1 >= process.argv.length) {
    if (dflt === undefined) {
      console.error(`model-gate: не вказано --${name}`);
      process.exit(1);
    }
    return dflt;
  }
  return process.argv[i + 1];
}

const port = Number(arg('port', 9797));
const bat = arg('bat', '');
const waitSec = Number(arg('wait-sec', 900));
const url = `http://127.0.0.1:${port}/health`;

function fail(message) {
  console.error(`[model-gate] FAIL: ${message}`);
  process.exit(1);
}

// Команда з аргументами → (виконувач, аргументи). Виконувач може містити пробіли
// (напр. C:\Program Files\nodejs\node.exe) — накопичуємо токени, доки не побачимо розширення .exe/.bat/.cmd.
function splitCmd(cmd) {
  const tokens = String(cmd).trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length - 1 && !/\.(exe|bat|cmd)$/i.test(tokens[i])) i++;
  return { exe: tokens.slice(0, i + 1).join(' '), args: tokens.slice(i + 1) };
}

// Одина запит health. Повертає {kind: 'ok'|'loading'|'error', detail} або {kind:'none'} якщо сервера немає.
function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode >= 500) return resolve({ kind: 'error', detail: `HTTP ${res.statusCode}: ${body.slice(0, 200)}` });
        if (res.statusCode !== 200) return resolve({ kind: 'none', detail: `HTTP ${res.statusCode}` });
        try {
          const j = JSON.parse(body);
          if (j.status === 'ok') return resolve({ kind: 'ok' });
          if (j.status === 'loading') return resolve({ kind: 'loading' });
          return resolve({ kind: 'error', detail: `status=${j.status ?? '?'}: ${body.slice(0, 200)}` });
        } catch {
          return resolve({ kind: 'none', detail: body.slice(0, 200) });
        }
      });
    });
    req.on('error', (e) => resolve({ kind: 'none', detail: e.code || e.message }));
    req.setTimeout(3000, () => { req.destroy(); resolve({ kind: 'none', detail: 'timeout 3s' }); });
  });
}

function log(...a) { console.log(new Date().toISOString(), '[model-gate]', ...a); }

const deadline = Date.now() + waitSec * 1000;
let batChild = null;
let batExit = null;

log(`Перевірка ${url} (очікування до ${waitSec} c)`);

while (true) {
  const h = await checkHealth();
  if (h.kind === 'ok') {
    log(`Модель готова (status=ok). Бат запускатись: ${batChild ? 'так' : 'ні'}.`);
    process.exit(0);
  }
  if (h.kind === 'error') fail(`llama-server відповідає з помилкою: ${h.detail}`);

  const leftMs = deadline - Date.now();
  if (leftMs <= 0) fail(`тайм-аут ${waitSec} c — модель не стала готовою (останнє: ${h.kind}${h.detail ? `: ${h.detail}` : ''})`);

  if (h.kind === 'loading') {
    log('Модель уже підіймається (status=loading) — чекаємо без батика.');
    await new Promise((r) => setTimeout(r, 5000));
    continue;
  }

  // kind === 'none' (сервера немає) — запускаємо бат від'єдлано один раз
  if (!batChild) {
    if (!bat) {
      log('llama-server не запущений, а --bat не вказано — просто чекаю…');
    } else {
      log(`llama-server не запущений (${h.detail}) — запускаю бат від'єдлано: ${bat}`);
      // CreateProcessW не запускає .bat напряму → обгортка .bat (chcp 65001 → кирилиця у шляху без проблем,
      // `call "<шлях>"` з повним шляхом у лапках) + `cmd /d /c wrapper.bat`. Кому `cmd /d /c "<команда>"`
      // НЕ передаємо: cmd ре-парсить рядок і роз'їдає шляхи з пробілами (питфол shell-провайдера).
      // Інші команди (тестові) — напряму через CreateProcessW (шлях з пробілами ок, парсингу немає).
      const isWin = process.platform === 'win32';
      let wrapper = null;
      let spawnArgs;
      const trimmed = String(bat).trim();
      if (isWin && /\.batx?$/i.test(trimmed)) {
        wrapper = path.join(os.tmpdir(), `mgate-${process.pid}-${Date.now()}.bat`);
        fs.writeFileSync(wrapper, '@echo off\r\nchcp 65001 >nul\r\ncall "' + trimmed + '"\r\n', 'utf8');
        spawnArgs = ['cmd.exe', ['/d', '/c', wrapper]];
      } else if (isWin) {
        const { exe, args } = splitCmd(trimmed);
        spawnArgs = [exe, args];
      } else {
        spawnArgs = ['/bin/sh', ['-c', trimmed]];
      }
      try {
        batChild = spawn(spawnArgs[0], spawnArgs[1], { detached: true, stdio: 'ignore', windowsHide: true });
        if (wrapper) { try { fs.unlinkSync(wrapper); } catch { /* уже прибраний */ } }
      batChild.on('exit', (code, signal) => {
        batExit = { code, signal, at: new Date().toISOString() };
        log(`Бат завершився: code=${code} signal=${signal}`);
      });
      batChild.unref();
      } catch (e) {
        fail(`не вдалось запустити бат: ${e.message}`);
      }
    }
  } else {
    // Бат уже запущений, але сервер так і не з'явився. Якщо бат вже вийшов — сенсу чекати немає.
    if (batExit) {
      fail(`бат завершився (code=${batExit.code} signal=${batExit.signal} у ${batExit.at}), але llama-server так і не запустився`);
    }
    log('Бат запущений, сервера ще немає — чекаю…');
  }
  await new Promise((r) => setTimeout(r, h.kind === 'none' ? 2000 : 5000));
}
