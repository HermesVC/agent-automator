// Провайдер: Claude Code CLI (`claude -p --output-format stream-json`).
// Аргументи перевірені по `claude --help` на машині розробника (claude у ~/.local/bin).
// Промпт йде зі stdin — це єдиний спосіб без quoting-проблем cmd.exe для багаторядкового тексту.
import { CliAgentProvider } from './cli-agent.js';

function blocks(evt) {
  const c = evt?.message?.content;
  if (Array.isArray(c)) return c;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return [];
}

export function classifyClaude(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (evt.type === 'assistant') {
    for (const b of blocks(evt)) {
      if (b?.type === 'tool_use') return { kind: 'tool', name: b.name || '?', args: JSON.stringify(b.input ?? {}).slice(0, 1500) };
      if (b?.type === 'text' && b.text) return { kind: 'text', text: b.text };
    }
    return null;
  }
  if (evt.type === 'user') {
    for (const b of blocks(evt)) {
      if (b?.type === 'tool_result') {
        const text = typeof b.content === 'string' ? b.content
          : Array.isArray(b.content) ? b.content.filter((x) => x?.type === 'text').map((x) => x.text).join('\n') : '';
        return { kind: 'tool_result', name: 'tool', text, error: !!b.is_error };
      }
    }
    return null;
  }
  if (evt.type === 'result') {
    return {
      kind: 'final',
      text: typeof evt.result === 'string' ? evt.result : '',
      usage: evt.usage || evt.total_usage || null,
    };
  }
  if (evt.type === 'system' && evt.subtype === 'init') return { kind: 'info', text: `session init (model=${evt.model || '?'}, tools=${(evt.tools || []).length})` };
  return null;
}

// Рівень мислення → бюджет міркувань через середовище MAX_THINKING_TOKENS.
// Вигаданого прапорця claude не має — тому саме env, а не аргумент.
const CLAUDE_THINKING_TOKENS = { off: '0', low: '4096', medium: '8192', high: '16384', xhigh: '32768', max: '32768' };

export function claudeThinking(level) {
  const v = CLAUDE_THINKING_TOKENS[String(level ?? '').toLowerCase()];
  return { args: [], env: v === undefined ? {} : { MAX_THINKING_TOKENS: v } };
}

export function buildClaudeArgs(promptText, cliArgs, helpers = {}) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--permission-mode', 'acceptEdits',
    ...cliArgs,
  ];
  if (promptText) args.push('--', promptText);
  return args;
}

export const claudeProvider = new CliAgentProvider({
  id: 'claude',
  name: 'Claude Code CLI (хмара Anthropic)',
  description: 'claude -p --output-format stream-json; промпт зі stdin; права — acceptEdits (керується --permission-mode та --allowedTools у CLI-аргументах).',
  binarySetting: 'claude_bin',
  defaultBinary: 'claude',
  buildArgs: buildClaudeArgs,
  classify: classifyClaude,
  promptMode: 'stdin',
  thinking: claudeThinking,
});
