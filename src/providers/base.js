// ============================================================
//  Контракт провайдера агента (AgentProvider)
// ============================================================
// Архітектура призначена для будь-яких агентів. Реалізація агента =
// об'єкт із полям `id`, `name`, `description` і async-методом `run(ctx)`.
//
//  ctx:
//    prompt:     string  — повний зібраний промпт (включно з пам'яттю та правилами звіту)
//    cwd:        string  — робочий каталог, в якому стартує агент
//    memory:     string  — пам'ять стану з попереднього запуску (може бути '')
//    timeoutMs:  number  — обмеження тривалості виконання
//    task:       object  — повний рядок задачі (pi_args, shell_command тощо)
//    onLog:      (level, message) => void — детальні логи для UI (попаде в table logs)
//    onEvent:    (event) => void — сирі події виконання (може бути no-op)
//    onChild:    (child) => void — дочірній процес, щоб оркестратор міг вбити дерево при зупинці/видаленні
//    rawFile:    string|null — шлях, куди писати сирі події (JSONL)
//    onOutput:   (block) => void — завершений блок виводу моделі для вкладки «Вивід» UI:
//               { kind: 'thinking'|'text'|'tool'|'tool_result', name?: string, text: string, error?: boolean }
//               (код-блоки з відповіді фенситься в kind='code' на боці UI, не провайдером)
//    onPartial:  (partial|null) => void — незавершений шматок генерації { kind, text } або null,
//               коли поточний блок завершено; оркестратор показує його вживу
//
//  onOutput/onPartial — опційні: якщо оркестратор не передає, провайдер мовчить про них.
//
//  run(ctx) повертає:
//    status:       'success' | 'error' | 'timeout'
//    exitCode:     number|null
//    finalMessage: string        — фінальна відповідь агента (текст звіту)
//    stopReason:   string|null
//    usage:        object|null   — токени/вартість, якщо агент це звітує
//    eventsCount:  number
//    errorMessage: string|null
//
// Новий агент = новий файл у src/providers/ + реєстрація в src/providers/index.js.
// ============================================================
