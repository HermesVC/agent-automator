// Провайдер: Cursor Agent CLI (`agent -p --output-format stream-json`).
// Аргументи перевірені по `agent --help` на машині розробника
// (C:\Users\<user>\AppData\Local\cursor-agent\agent.cmd — у PATH його зазвичай немає,
// тому шлях задається в Налаштуваннях (cursor_bin) або AUTOMATOR_CURSOR_BIN).
// MCP у cursor-agent налаштовується командою `agent mcp` (глобально), тому ask_user
// для cursor працює через шелл: `node <автоматор>/scripts/ask.mjs "…"`.
import { CliAgentProvider, splitArgs } from './cli-agent.js';

export function classifyCursor(evt) {
  if (!evt || typeof evt !== 'object') return null;
  const t = String(evt.type || '');
  if (t === 'assistant' || t === 'message') {
    const c = evt.message?.content ?? evt.content;
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b?.type === 'tool_use' || b?.type === 'tool-call') return { kind: 'tool', name: b.name || b.tool || '?', args: JSON.stringify(b.input ?? b.args ?? {}).slice(0, 1500) };
        if (b?.type === 'text' && b.text) return { kind: 'text', text: b.text };
      }
      return null;
    }
    if (typeof c === 'string' && c) return { kind: 'text', text: c };
    if (typeof evt.text === 'string' && evt.text) return { kind: 'text', text: evt.text };
    return null;
  }
  if (t === 'tool' || t === 'tool_call') return { kind: 'tool', name: evt.name || evt.tool || '?', args: JSON.stringify(evt.args ?? evt.input ?? {}).slice(0, 1500) };
  if (t === 'tool_result') return { kind: 'tool_result', name: evt.name || '?', text: String(evt.text ?? evt.content ?? ''), error: !!evt.is_error };
  if (t === 'result' || t === 'done' || t === 'response') {
    const text = typeof evt.result === 'string' ? evt.result : typeof evt.text === 'string' ? evt.text : '';
    return { kind: 'final', text, usage: evt.usage || null };
  }
  if (t === 'usage') return { kind: 'usage', usage: evt.usage || evt };
  return null;
}

// Рівень мислення → назва моделі cursor-agent: `--model gpt-5[effort=high]` (синтаксис з agent --help).
// Іншого керованого способу CLI не має, тому effort «запечений» у --model.
const CURSOR_EFFORT = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

export function cursorThinking(level) {
  return { effort: CURSOR_EFFORT[String(level ?? '').toLowerCase()] || null };
}

export function buildCursorArgs(promptText, cliArgs, opts = {}) {
  const list = typeof cliArgs === 'string' ? splitArgs(cliArgs) : [...(cliArgs || [])];
  const args = ['-p', '--output-format', 'stream-json', '--trust', ...list];
  const effort = opts?.thinking?.effort;
  if (effort) {
    const i = args.indexOf('--model');
    // вже параметризована назва (щось на кшталт [context=1m]) не чіпаємо — інакше вийшло б [effort=a][effort=b]
    if (i !== -1 && args[i + 1] !== undefined && !String(args[i + 1]).includes('[')) {
      args[i + 1] = `${args[i + 1]}[effort=${effort}]`;
    }
  }
  if (promptText) args.push('--', promptText);
  return args;
}

export const cursorProvider = new CliAgentProvider({
  id: 'cursor',
  name: 'Cursor Agent CLI (хмара Cursor)',
  description: 'agent -p --output-format stream-json --trust; промпт аргументом (довгий — через файл). Бінарій задається в Налаштуваннях (cursor_bin).',
  binarySetting: 'cursor_bin',
  defaultBinary: 'cursor-agent',
  buildArgs: buildCursorArgs,
  classify: classifyCursor,
  promptMode: 'arg',
  thinking: cursorThinking,
});
