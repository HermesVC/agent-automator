// Таймер прогону, який можна «заморозити».
// Звичайний setTimeout з'їдає бюджет задачі, поки агент стоїть і чекає відповіді
// людини (питання → очікування у браузері). Тому бюджет нараховується тільки той час,
// коли агент реально працює.
//
// createDeadline({ timeoutMs, isPaused, onExpire, checkMs, now })
//   isPaused(): boolean — чи зараз прогін на паузі (чекає відповіді);
//   onExpire(): void — викликається РІВНО раз, коли робочий час перевищив timeoutMs.
export function createDeadline({ timeoutMs, isPaused = () => false, onExpire, checkMs = 5000, now = Date.now }) {
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  let elapsed = 0;      // робочий час (без пауз) — саме він лічить тайм-аут
  let paused = 0;       // скільки прогін стояв на паузі (для звітів)
  let last = now();
  let fired = false;
  let stopped = false;

  const step = () => {
    if (stopped || fired) return;
    const t = now();
    const delta = Math.max(0, t - last);
    last = t;
    let pausedNow = false;
    try {
      pausedNow = !!isPaused();
    } catch { /* провайдери не повинні падати через гейт */ }
    if (pausedNow) {
      paused += delta;
      return;
    }
    elapsed += delta;
    if (elapsed >= budget) {
      fired = true;
      stop();
      onExpire();
    }
  };

  let interval = setInterval(step, Math.max(200, Number(checkMs) || 5000));
  function stop() {
    stopped = true;
    if (interval) clearInterval(interval);
    interval = null;
  }

  return {
    stop,
    // Значення актуальні на момент читання, а не на момент останнього tick.
    elapsedMs: () => { step(); return elapsed; },
    pausedMs: () => { step(); return paused; },
    fired: () => { step(); return fired; },
  };
}
