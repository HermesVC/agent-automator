# Agent Automator — архитектура и дата-флоу

> **Цель доки**: дать другому агенту (или человеку) полный контекст проекта,
> чтобы он смотрел на него теми же глазами, что и автор. Здесь: как данные
> текут, как устроено, и **почему приняты именно эти решения** — включая
> ограничения среды (Windows, локальная модель на одном GPU, Node 22).
>
> **Дока обновляется периодически.** Перед работой сверь версию с кодом.

## Версии доки

| Версия | Дата | Что изменилось |
|---|---|---|
| v1 | 2026-10-01 | Первый срез: дата-флоу, архитектура, схема БД, rationale решений, питфолы |
| v2 | 2026-10-01 | Жизненный цикл запуска: задача в очереди уже считается занятой (повторный enqueue отклоняется); остановка сервера и удаление задачи убивают дерево процесса (на Windows `taskkill /T /F`), отменённый run не пишет отчёт. Prune выполняется перед записью и успешного, и ошибочного отчёта. `PUT /settings` сначала валидирует все поля и пишет только если ошибок нет. UI не перерисовывает карточку задачи каждые 3 с (скролл логов сохраняется); интервал в сутках больше не показывается как часы; фильтр логов по run и первая выборка — последние N строк, а не самые старые. Успешный polling GET `/api/state`, `/api/logs`, `/api/tasks/:id/reports`, `/api/healthz` не пишется в `logs`. Пустой финальный текст pi — статус `error`. В `/api/state` поле `activeTaskIds` (id задач в работе или в очереди) вместо `activeRunIds`. |
| v3 | 2026-10-01 | Опциональный лог сессии (чекбокс «Лог між запусками» на задаче). Если включён, в промпт добавляются текущий размер и сами записи. Лимит по умолчанию 15000 токенов: оценка без токенайзера (латиница ~4 символа/токен, остальное ~2). Глобальный дефолт — настройка `session_log_max_tokens` / `AUTOMATOR_SESSION_LOG_TOKENS`; у задачи своё поле, пустое значит «брать глобальное». После запуска запись дописывается в конец (блок `<<<LOG>>>` или весь финальный текст). При переполнении начало срезается. Длинный промпт pi уходит аргументом `@файл`, shell кладёт его в `AUTOMATOR_PROMPT_FILE`: иначе упирается лимит командной строки и окружения Windows. |
| v4 | 2026-10-03 | (1) **Підтвердження запуску**: `ask_before_run` на задачі — коли строк настає, розкладчик ставить `approval_pending=1` і `next_run_at=NULL` (таймер на паузі); UI: «Підтвердити» (`POST /tasks/:id/approve`) або «Відкласти» (`POST /tasks/:id/postpone` — інтервал піде заново від моменту відповіді). Ручний запуск ігнорує паузу. Після рестарту сервера задача, яка має питати, НЕ стартує сама — ставиться на підтвердження. (2) **Зупинка прогону**: `POST /tasks/:id/stop` — вбиває дерево (`taskkill /T /F`), run отримує `status='cancelled'` (без `report_json`, лог сесії не чіпається, файл виводу зберігається); інтервал після зупинки — повний. (3) **Вкладка «Вивід»**: блоки моделі (thinking/text/tool/tool_result) → `data/runs/<taskId>/<runId>.output.jsonl`; `GET /api/runs/:runId/output?after=<байти>` — пейджинг по байтовому зсуву, цілі рядки, незавершений хвіст лишається на наступний запит; `partial` — вживий шматок генерації. (4) **Інтервал від завершення**: `next_run_at` ставиться в `finally` (`runner.scheduleFromFinish`) = кінець прогону + `interval_ms` (включно з помилкою і зупинкою), а не в момент enqueue. (5) **Closed issue keys**: при лозі сесії в промпт додаються ключі з рішеннями (done/ignored/blocked/merge-conflict) з успішних запусків. (6) Повний стек тестів: `npm test` (`node --test`, `test/*.test.js`). |
| v5 | 2026-10-03 | **Пре-/пост-скрипти запуску** (`tasks.pre_script`, `tasks.post_script`; API: `preScript`/`postScript`, ліміт 4000 символів; поля у формі задачі). Виконує `src/scripts.js` (`runCommand`) — ті самі механіки, що й shell-провайдер (tmp `.bat` + `chcp 65001`, env `AUTOMATOR_WORKDIR`, дитя відстежується → stop/delete вбиває скрипт). **Семантика**: пре-скрипт НЕ пройшов (не-0 код) → run `error`, агент НЕ стартує; пре-скрипт тайм-аут → run `timeout`; пост-скрипт НЕ пройшов → результат агента зберігається, збій записаний у звіт і логи. Бюджет тайм-ауту скрипта = `timeout_sec` задачі (окремо від бюджету агента). Звіт v1 нарощується (не breaking): `preScript`/`postScript` = `{status, exitCode, durationMs, errorMessage}` (null, якщо скрипта немає). Застосунок: `scripts/model-gate.mjs` як пре-скрипт — перевіряє/запускає локальну модель перед прогоном (див. §4.7). |

---

## 1. Контекст задачи

Пользователю нужен цикл, который **раз в час** будит агента (pi agent), тот
смотрит ревю пользователя в Джире и отчитывается. В перспективе — другие
периодические задачи. Требования:

- архитектура позволяет использовать **любых агентов**; реализован пока только pi;
- веб-интерфейс + «память» (приложение помнит состояние между запусками);
- отчёт о каждом выполнении, хранится в приложении **3 месяца**;
- старьё удаляется **скриптом перед сохранением нового отчёта**;
- логи **очень подробные**, тоже 3 месяца;
- стек — на выбор разработчика; приложение — в гите, путь
  `E:\Software\OpenServer\domains\automations` (приложение в подпапке
  `agent-automator`, т.к. корень занят другими проектами пользователя).

**Критичное ограничение среды** (уточнено пользователем 2026-10-01):
модель, которую использует pi, **крутится локально на одном ПК — один GPU,
без параллелизма**. Каждый запуск агента начинает **свежий prefill (5–10 минут)**.
Отсюда: тайм-ауты по умолчанию 1 час (в UI предлагают 60–240 мин),
`maxConcurrent=1`, и ни в коем случае не растить контекст сессии.

## 2. Стек и почему

| Выбор | Альтернатива | Почему так |
|---|---|---|
| Node.js 22 (ESM) | Python, PHP | pi — Node-приложение (его CLI и SDK — в node_modules); пользователь живёт в Node-среде (nvm 22.17); один runtime и для оркестрации, и для агента |
| встроенный `node:sqlite` (DatabaseSync) | better-sqlite3, Prisma, JSON-файлы | **Ноль нативных зависимостей** — `npm install` без компиляции; Express — единственный пакет. JSON-файлы не дали бы индексные запросы по логам (тысячи строк на задачу в час) |
| Express 4 | node:http вручную | чистый JS, микросхема, маршруты читаются; hand-роутинг не оправдан |
| Vanilla JS UI, без бандлера | React+Vite, SvelteKit | личный tool, один файл страницы, polling 3 c; сборочный шаг и node_modules фронтенда — чистая overhead без выгоды |
| pi **через CLI в JSON-режиме**, не SDK и не RPC | SDK (in-process), RPC | CLI **наследует пользовательский конфиг pi** (модели, ключи, экстензии, `~/.pi`) без всякой интеграции; процессная изоляция — падение/вешание агента не роняет оркестратор; JSONL-стрим даёт готовые структурированные события для «очень подробных логов». RPC — для двунаправленного управления долгоживущей сессией, тут односторонний one-shot |
| `--no-session` на каждом запуске | продолжение сессии | **Локальная модель: prefill 5–10 мин.** Сессия-история росла бы с каждым часом → prefill становился всё длиннее. Состояние между запусками несёт **память задачи** (явный короткий текст), а не история диалога |
| 127.0.0.1, без auth | публичный бинд + токен | local-only инструмент; при желании `AUTOMATOR_HOST=0.0.0.0` (но тогда думать про auth) |

## 3. Архитектура

```
                    ┌────────────────────────── UI (public/) ─────────────────────────┐
                    │ polling: /api/state (3s) · /api/tasks/:id/reports · /api/logs (2.5s) │
                    └──────────────┬─────────────────────────────────────┬───────────┘
                                   │ HTTP (JSON)                          │
                    ┌──────────────▼─────────────┐            ┌──────────▼──────────┐
                    │  src/api.js (Express)       │            │  src/store.js       │
                    │  валидация, маршруты        │──────────▶│  CRUD tasks/runs/   │
                    └──────────────┬─────────────┘            │  logs/settings      │
                                   │ enqueue(task,'manual')    └──────────┬──────────┘
                    ┌──────────────▼─────────────┐                      │
   каждые 5 c ────▶ │  src/scheduler.js (tick)   │                      │
                    │  next_run_at<=now → очередь│                      │
                    └──────────────┬─────────────┘                      │
                                   │ enqueue(task,'schedule')            │
                    ┌──────────────▼─────────────┐                      │
                    │  src/runner.js              │                      │
                    │  черга (maxConcurrent=1)    │◀─────────────────────┤
                    │  сборка промпта + память    │                      │
                    └──────────────┬─────────────┘                      │
                                   │ provider.run(ctx)                   │
              ┌────────────────────┼─────────────────────┐               │
     ┌────────▼────────┐   ┌───────▼───────┐   ┌─────────▼────────┐      │
     │ providers/pi.js │   │ providers/    │   │ (будущие агенты)  │      │
     │ spawn: node cli │   │ shell.js (.bat│   │                  │      │
     │ --mode json     │   │ / sh -c)      │   │                  │      │
     └────────┬────────┘   └───────┬───────┘   └──────────────────┘      │
              │ JSONL события      │ stdout/stderr                        │
              ▼                    ▼                                      │
     ┌────────────────────────────────────────┐                           │
     │ логи: table logs (UI) + raw .jsonl     │───────────────────────────┤
     │ отчёт report_json → table runs         │───────────────────────────┤
     │ prune (90 дн) — ПЕРЕД записью отчёта   │───────────────────────────┘
     └────────────────────────────────────────┘
```

Компоненты:

| Файл | Ответственность | Ключевые инварианты |
|---|---|---|
| `server.js` | bootstrap: `initDb()` → сид настроек → `markStaleRuns()` → HTTP → `startScheduler()` | при старте все `running`-runs помечаются `error` (процессы агентов мертвы после рестарта) |
| `src/scheduler.js` | tick 5 c; `next_run_at <= now` → `runner.enqueue`; почасовой `prune()` (страховка) | активная/в очереди — **пропуск**; `ask_before_run` — вместо очереди: `approval_pending=1`, `next_run_at=NULL`; после рестарта (нет `next_run_at`, есть `last_run_at`) — догонный запуск, но `ask_before_run`-задача идёт на подтверждение |
| `src/runner.js` | очередь, `maxConcurrent`, сборка промпта, извлечение памяти, отчёт, **`prune()` перед `finalizeRun`**; `cancel()` — остановка; `scheduleFromFinish()`; пре-/пост-скрипты | одна задача не может иметь два активных run; память берётся из **последнего** блока `<<<MEMORY>>>`; остановленный run — `cancelled` без `report_json`; `next_run_at` ставится в `finally` (конец + интервал); пре-скрипт не прошёл — агент не стартует, пост-скрипт не прошёл — результат агента сохраняется |
| `src/scripts.js` | `runCommand()`: пре-/пост-скрипт (tmp `.bat` + `chcp 65001` на Windows), тайм-аут, env `AUTOMATOR_WORKDIR` | те же Windows-питфолы, что у shell-провайдера (§4.3); дитя отследжено — stop/delete убивает скрипт |
| `src/providers/*` | запуск агента, превращение его вывода в `{status, finalMessage, usage, …}` | контракт — `base.js`; провайдер **не знает** про БД — только `onLog`/`rawFile` |
| `src/store.js` | все SQL | `deleteTask` удаляет logs+runs+каталог сырых файлов **явно** (FK cascade покрывает только runs) |
| `src/prune.js` | retention | единственный путь удаления старых данных |
| `src/log.js` | каждый лог → `table logs` + консоль | уровни: debug/info/warn/error; `source` — компонент |
| `src/api.js` | REST | весь ввод валидируется (`validateTask`); workdir-проверка — только warn (запуск всё равно можно планировать) |
| `public/app.js` | UI | полное ре-рендер каждые 3 c (состояние в `S`), логи — инкрементально по `after_id` |

## 4. Дата-флоу

### 4.1. Жизненный цикл запуска (главный флоу)

```
scheduler.tick()                     (или UI: POST /api/tasks/:id/run → 'manual';
  │                                   POST /api/tasks/:id/approve → 'approved')
  │  next_run_at <= now && !active
  │  ask_before_run && due → approval_pending=1, next_run_at=NULL (пауза, не очередь)
  ▼
runner.enqueue(task, trigger)
  │  active.has(task.id) → reject 'already_running' (UI: 409)
  ▼ pump(): while (active < maxConcurrent && queue)
  ▼
runner.execute(task, trigger)
  │ 1. createRun(task_id, trigger)          → runs.status='running' (id=runId)
  │    touchTask(next_run_at=NULL, approval_pending=0)
  │ 2. rawFile = data/runs/<taskId>/<runId>.jsonl
  │    modelFile = data/runs/<taskId>/<runId>.output.jsonl (блоки виводу)
  │ 2.5. пре-скрипт (якщо є): runCommand; НЕ пройшов → error/timeout, агент не стартує
  │ 3. fullPrompt = task.prompt
  │                     + «Контекст автоматизованого запуску» (cwd, доп. каталоги)
  │                     + «Пам'ять» (task.memory)
  │                     + «Правила завершення» (блок <<<MEMORY>>>)
  │                     + (опційно) «Closed issue keys» + «Лог сесії»
  │    — полный промпт логируется (debug-уровень detail в БД, info в UI)
  │ 4. provider.run({prompt, cwd, memory, timeoutMs, task, onLog, onChild,
  │                  rawFile, onOutput, onPartial})
  ▼
[provider] — см. 4.2 (pi) / 4.3 (shell)
  │  возвращает {status, exitCode, finalMessage, stopReason, usage, eventsCount, errorMessage}
  │  onOutput(block) → appendOutput(modelFile) — завершённый блок виводу
  │  onPartial({kind,text}|null) → живой фрагмент для вкладки «Вивід»
  ▼
runner: отменено (cancel/shutdown)? → finishCancelled:
  │  runs.status='cancelled' без report_json, лог сесії не меняется
  ▼
runner: извлекает память (последний блок <<<MEMORY>>>…<<<END_MEMORY>>> в finalMessage)
  │  блок есть и отличается → memoryAfter, память задачи обновится
  ▼
  (пост-скрипт — після агента, ДО звіту; збій пост-скрипта результат агента не міняє)
  ▼
збирає report (agent-automator-report/v1) — см. §6 (+ preScript/postScript)
  ▼
prune({})  ← ВИМОГА ПОЛЬЗОВАТЕЛЯ: старьё (90 дн) режется СКРИПТОМ
              ПЕРЕД сохранением нового отчёта (не после, не асинхронно)
  ▼
finalizeRun(runId, {status, …, report_json}) + touchTask(last_run_at, last_status, memory)
  ▼ finally: scheduleFromFinish → next_run_at = конец + interval_ms
             (полная пауза после любого завершения, включая ошибку и остановку)
```

### 4.2. Провайдер `pi` (подробно)

```
spawn(node.exe, [cli.js, --mode, json, --no-session, …split(task.pi_args), --, fullPrompt],
      {cwd: workdirs[0], stdio: ignore/pipe/pipe})
  │  node выбирается напрямую (НЕ pi.cmd) → никаких cmd-кавычек; argv уходит verbatim
  ▼
stdout — строгий JSONL (разделитель ТОЛЬКО LF, \r опционально;
       node:readline НЕ подходит — он делит и по U+2028/U+2029)
  │  каждый parse-ованный event:
  │    → appendFileSync(rawFile)      (сырьё для форензики)
  │    → onLog(level, humanLine)      (table logs → UI)
  ▼  маппинг событий (pi.js handleEvent):
    session / agent_start / turn_* / message_* → info
    message_end(assistant) → запоминаем finalMessage + stopReason
    message_update(text_end/thinking_end/toolcall_end/error) → info/debug/error
    tool_execution_start/end → info (args и результат, trunc)
    compaction_*/auto_retry_*/extension_error → warn/error
    stderr → warn
  ▼
close(code, signal):
    статус:
      timeout (наш SIGTERM) → 'timeout'
      spawnError / code≠0 / нет agent_settled → 'error'
      stopReason ∈ {error, aborted} → 'error'
      иначе → 'success'
  ПОЧЕМУ так: в JSON-режиме exit 0 НЕ означает успех (доки pi: «failed response
  appears in the event stream but does not itself produce a nonzero exit») —
  успех считаем по событиям, а не по коду.
```

### 4.3. Провайдер `shell`

Шаблон-команда с `{prompt}`/`{memory}`/`{workdir}`; дополнительно env
`AUTOMATOR_PROMPT` / `AUTOMATOR_MEMORY` / `AUTOMATOR_WORKDIR` (багаторядковый
промпт в env — без quoting-проблем).
- **Linux**: `sh -c <command>` (argv идёт верbatim, эскейпинга не нужно).
- **Windows**: команда пишется в `data/tmp/cmd-<ts>-<pid>.bat`
  (`@echo off` + `chcp 65001 >nul` + команда) и запускается
  `cmd.exe /d /c <bat>`. Причиной — см. питфол №2. Bat удаляется после run.

### 4.4. Память (state flow)

```
run N:   prompt += memory(task)  →  agent finalMessage
run N:   regex /<<<MEMORY>>>\s*[\s\S]*?\s*<<<END_MEMORY>>/g → последний блок
         → task.memory = блок (если не пустой и изменился)
run N+1: новая memory уже в промпте
```

Протокол осознанно **текстовый и явный** (а не «агент сам пишет файл»):
детерминированно извлекается оркестратором, редактируется вручную из UI,
виден в отчёте (`memoryBefore`/`memoryAfter`). Для Джирового цикла — «последний
проверенный timestamp/ID ревю».

### 4.5. Логи (двухуровневое хранение)

| Где | Что | Зачем |
|---|---|---|
| `table logs` (БД) | структурированные строки: ts, task_id, run_id, level, source, message | UI: фильтр по задаче/run/уровню, polling `after_id`, retention |
| `data/runs/<taskId>/<runId>.jsonl` | сырые JSONL-события pi (или строки stdout shell) | форензика без UI, «очень подробно» в буквальном смысле |
| консоль | дубль (можно выключить `AUTOMATOR_CONSOLE=off`) | диагностика самого оркестратора |

UI-флоу логов: при открытии вкладки — последние 200 строк; далее polling
`GET /api/logs?task_id=&after_id=<lastId>` каждые 2.5 c, до 3000 строк в DOM
(старое отбрасывается, в БД остаётся всё).

### 4.6. Пре-/пост-скрипти (v5)

`runCommand` (`src/scripts.js`): tmp `.bat` + `chcp 65001` + `cmd /d /c` (Windows) або
`sh -c`; env: `AUTOMATOR_WORKDIR` + `process.env`; stdout/stderr → логи (`onLog`);
тайм-аут → `killTree`; дитя передається в `onChild` → `trackChild` (stop/delete вбиває).
Повертає `{status: success|error|timeout, exitCode, durationMs, output, errorMessage}`.
У `runner.execute`: пре-скрипт — після `createRun`, перед агентом (не пройшов →
`saveReport` з `error`/`timeout`, повернення через `finally`); пост-скрипт — після
`provider.run`, до звіту (не пройшов → лише `logger.error`, статус агента не міняється).

### 4.7. Model-gate (`scripts/model-gate.mjs`)

Пре-скрипт для задач, що потребують локальної моделі (напр. pi → llama-server):
`node scripts/model-gate.mjs --port 9797 --bat "C:\\...\\start.bat" [--wait-sec 900]`.
Логіка: `GET /health` — `status=ok` → exit 0 (секунди); `loading` → очікує (без батика);
`error`/5xx → fail; 404/ECONNREFUSED → запускає бат **від'єдлано** (bat тримає
llama-server на першому плані й закінчується `pause` — чекати його виходу не можна)
і очікує `ok`. Бат вийшов достроково (не запустив сервер) → fail раніше; тайм-аут → fail.
Вихід ≠ 0 → пре-скрипт зупиняє прогон (семантика v5).

### 4.8. Retention (prune)

```
triggers:
  1) runner.execute — ПРЯМО ПЕРЕД finalizeRun (требование)
  2) scheduler — каждый час (страховка на случай, если отчётов долго не было)
  3) вручную: npm run prune · POST /api/prune · кнопка в UI
действия (src/prune.js, cutoff = now − retention_days):
  DELETE FROM runs  WHERE COALESCE(finished_at, started_at) < cutoff
  DELETE FROM logs  WHERE ts < cutoff
  delete files: data/runs/**/* c mtime < cutoff (+ пустые каталоги)
```

## 5. Схема БД (SQLite, WAL, foreign_keys=ON)

```
tasks
  id PK, name, provider, prompt,
  workdirs (JSON array; [0]=cwd), interval_ms, timeout_sec,
  pi_args (доп. CLI-флаги pi), shell_command (шаблон shell-провайдера),
  memory (текст), session_log_enabled, session_log, session_log_max_tokens,
  ask_before_run (0/1), approval_pending (0/1; таймер на паузе),
  pre_script, post_script (команди; порожнє = вимкнено),
  enabled, next_run_at (NULL во время прогона/ожидания — интервал от конца),
  last_run_at, last_status, created_at, updated_at

runs  ← КАЖДЫЙ run = ОДИН ОТЧЁТ (нет отдельной таблицы reports)
  id PK, task_id FK→tasks (CASCADE), status (running|success|error|timeout|cancelled),
  triggered_by (schedule|manual|approved), started_at, finished_at, duration_ms,
  exit_code, stop_reason, final_message, summary (300 симв.),
  error_message, usage (JSON), events_count, raw_log_path,
  report_json (полный agent-automator-report/v1)

logs
  id PK, ts, task_id (NULL=глобальный), run_id, level, source, message

settings  (key PK, value)
  retention_days=90 · max_concurrent=1 · pi_node · pi_cli
```

## 6. Формат отчёта — `agent-automator-report/v1`

```json
{
  "schema": "agent-automator-report/v1",
  "runId": 5, "taskId": 2, "taskName": "…", "provider": "pi",
  "triggeredBy": "schedule", "status": "success",
  "startedAt": "ISO", "finishedAt": "ISO", "durationMs": 46593,
  "cwd": "…", "prompt": "…полный промпт…",
  "exitCode": 0, "stopReason": "stop",
  "summary": "…300 симв…", "finalMessage": "…полный текст…",
  "errorMessage": null,
  "usage": {"totalTokens": 13377, "cost": {"total": 0}},
  "memoryBefore": "…", "memoryAfter": "…",
  "eventsCount": 254, "rawLogPath": "data/runs/2/5.jsonl",
  "agent": "Pi Agent (pi-coding-agent)",
  "preScript": null, "postScript": null
}
```

v5: `preScript`/`postScript` = `{"status": "success|error|timeout", "exitCode": 0,
"durationMs": 123, "errorMessage": null}` или `null`, если скрипта нет.
Пре-скрипт не прошёл → `status` run = `error`/`timeout`, `finalMessage` null, `postScript` null.
```

## 7. API

```
GET  /api/state                         задачи+статусы+провайдеры (UI)
GET  /api/providers
POST /api/tasks                         {name, provider, prompt, workdirs[], intervalMs, timeoutSec, piArgs, shellCommand, preScript, postScript, memory, enabled, askBeforeRun, sessionLogEnabled, sessionLogMaxTokens, sessionLog}
GET  /api/tasks/:id        PUT /api/tasks/:id
DELETE /api/tasks/:id                   (каскадно: runs + logs + raw-файлы)
POST /api/tasks/:id/enable              {enabled}
POST /api/tasks/:id/run                 409, если уже active
POST /api/tasks/:id/stop                409, если не active; убивает дерево, run → cancelled
POST /api/tasks/:id/approve             409, если не approval_pending (или уже active)
POST /api/tasks/:id/postpone            409, если не approval_pending; интервал от «сейчас»
GET  /api/tasks/:id/reports?limit&offset
GET  /api/runs/:runId                   полный отчёт (report + final_message)
GET  /api/runs/:runId/output?after=N    блоки виводу с байтового смещения (+partial, running)
GET  /api/logs?task_id&run_id&level&after_id&limit
GET  /api/settings    PUT /api/settings {retentionDays, maxConcurrent, piNode, piCli, sessionLogMaxTokens}
POST /api/prune
GET  /api/healthz
```

## 8. Почему именно эти решения (сводка rationales)

1. **CLI pi, а не SDK/RPC** — наследуется весь пользовательский `~/.pi`
   (модели, ключи, экстензии) без интеграции; процессная изоляция; JSONL-события
   = готовые «очень подробные логи». SDK втиснул бы агент в процесс оркестратора
   (краш агента = краш сервера), RPC потребовал бы долгоживущего процесса на задачу.
2. **`--no-session` + память-текст** — локальный prefill 5–10 мин: история сессии
   делала бы каждый следующий запуск длиннее, а состояние в явном блоке памяти
   компактно и управляемо.
3. **Статус из событий, не из exit code** — в JSON-режиме pi exit 0 даже при
   error/aborted-ответе; успех = `agent_settled` + `stopReason` не в {error, aborted}.
4. **`prune` до записи отчёта** — прямое требование; как бонус БД не растёт
   бесконечно даже при остановленном UI.
5. **Одна таблица `runs` = отчёты и статусы** — один запуск один отчёт; отдельная
   таблица reports дублировала бы данные и требовала sync.
6. **`maxConcurrent=1` + тайм-аут 3600с** — один локальный GPU: параллельные
   запуски не ускоряют, а конфликтуют; prefill+генерация локальной модели
   вписываются только в часовой тайм-аут.
7. **Пропуск, а не догон** (scheduler) — догонные запуски «пачкой» на локальной
   модели = очередь на GPU и мусорные отчёты; пропуск виден в логах и UI.
8. **node:sqlite + Express** — минимум зависимости для личного инструмента;
   нативные модули (better-sqlite3) добавили бы шаги сборки без реальной пользы.
9. **Бат-файл для shell на Windows** — см. питфол №2; единый механизм для
   произвольных команд, а не эскейпинг-адаптеры.
10. **UI без бандлера, polling** — объём данных крошечный (десятки задач,
    логи 200 строк за раз); WebSockets-каналы не окупают сложность.

## 9. Питфолы (выученные на практике)

1. **node:sqlite `.run()`** — аргументы строго по порядку плейсхолдеров;
   `lastInsertRowid` оборачивать в `Number()`.
2. **cmd.exe `/d /c` теряет кавычки**: если в строке команды между кавычками
   есть спецсимволы (`(`, `)` — хватает `[Text.Encoding]`), cmd применяет
   «старое поведение» и срезает первую/последнюю кавычку → args следующего
   процесса ломаются. Обход: tmp-`.bat`. (Подтверждено тестом спавна.)
3. **PowerShell 5.1 в pipe пишет CP866** — для UTF-8-вывода: `[Console]::OutputEncoding=[Text.Encoding]::UTF8`
   (и/или `chcp 65001` в бате).
4. **curl в git-bash с кириллицей в `-d` = mojibake** — тестировать API через
   `--data-binary @file.json` (UTF-8). UI-флоу этим не страдает (fetch+JSON).
5. **JSONL пи делится ТОЛЬКО по LF** — `node:readline` запрещён (режет по U+2028/2029).
6. **Экспериментальные warnings node:sqlite** — норма на Node 22, игнорировать.
7. **pi может «зависнуть» на провайдере** (second turn без событий) — тайм-аут
   единственный защитник; `status=timeout`, всё задокументировано в логах.

## 10. Как расширять

**Новый агент**: файл `src/providers/<id>.js` (объект c `id/name/description/run(ctx)`,
контракт в `base.js`) + строка в реестре `providers/index.js`. В UI появится
автоматически (список приходит из `/api/state`).

**Изменения в контракте провайдера** — править `base.js` и всех провайдеров разом.

**Новые поля отчёта** — добавлять в `report` (runner.js) и в UI-рендер;
схема помечена версией `agent-automator-report/v1` — breaking-изменения = `v2`.

**Тесты** — `npm test` (`node --test --test-concurrency=1`, файлы `test/*.test.js`).
Закрыто: очередь/отмена, инвариант prune, лог сессии, подтверждение запусков,
расписатель (включая догон после рестарта), API-валидация, вывод модели
(фенсы, пейджинг по байтам), killTree. UI-логика — только чистые модули
(`interval.js`, `output-view.js` — без DOM).
