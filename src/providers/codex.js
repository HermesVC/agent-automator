// Провайдер: Codex CLI (OpenAI) у неінтерактивному режимі `codex exec`.
// УВАГА: на машині розробника codex НЕ встановлений, тому набір аргументів і формат подій
// узяті з документації CLI і перевірені тільки юніт-тестами (live-прогін = NOT RUN).
// Додаткові аргументи (-c key=value, --model, --sandbox) ставляться в полі задачі.
import { CliAgentProvider, splitArgs } from './cli-agent.js';

export function classifyCodex(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (evt.type === 'item.completed' || evt.type === 'item.created') {
    const item = evt.item || {};
    if (item.type === 'agent_message' && item.text) return { kind: 'final', text: item.text };
    if (item.type === 'reasoning') return { kind: 'thinking', text: item.text || item.summary || '' };
    if (item.type === 'command_execution') return { kind: 'tool', name: 'shell', args: String(item.command || '').slice(0, 1500) };
    if (item.type === 'error') return { kind: 'error', text: item.message || '' };
    return null;
  }
  if (evt.type === 'turn.completed') return { kind: 'usage', usage: evt.usage || null };
  if (typeof evt.msg === 'string' && (evt.type === 'agent_message' || evt.type === 'message')) return { kind: 'final', text: evt.msg };
  return null;
}

// Рівень мислення → протокол codex. Ефективності, яких у codex немає (max/xhigh), зводимо
// до сусідньої, а не вигадуємо нову — інакше CLI відкине весь запуск.
const CODEX_EFFORT = { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high', off: 'minimal' };

export function codexThinking(level) {
  const eff = CODEX_EFFORT[String(level ?? '').toLowerCase()];
  if (!eff) return { args: [], env: {} };
  return { args: ['-c', `model_reasoning_effort=${eff}`], env: {} };
}

export function buildCodexArgs(promptText, cliArgs, opts = {}) {
  const list = typeof cliArgs === 'string' ? splitArgs(cliArgs) : [...(cliArgs || [])];
  const args = ['exec', '--json', ...list, ...(opts?.thinking?.args || [])];
  if (promptText) args.push('--', promptText);
  else args.push('-');
  return args;
}

export const codexProvider = new CliAgentProvider({
  id: 'codex',
  name: 'Codex CLI (хмара OpenAI)',
  description: 'codex exec --json; промпт аргументом (довгий — через файл). Бінарій задається в Налаштуваннях (codex_bin).',
  binarySetting: 'codex_bin',
  defaultBinary: 'codex',
  buildArgs: buildCodexArgs,
  classify: classifyCodex,
  promptMode: 'arg',
  thinking: codexThinking,
});
