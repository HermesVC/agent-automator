// Реєстр провайдерів агентів. Новий агент = новий файл + рядок тут.
// Порядок = порядок у списку провайдерів UI; дефолтний — config.defaultProvider (env).
import { config } from '../config.js';
import { PiAgentProvider } from './pi.js';
import { ShellAgentProvider } from './shell.js';
import { cursorProvider } from './cursor.js';
import { codexProvider } from './codex.js';
import { claudeProvider } from './claude.js';

const all = [
  new PiAgentProvider(),
  cursorProvider,
  codexProvider,
  claudeProvider,
  new ShellAgentProvider(),
];

// Рівні мислення, які приймає поле задачі thinking_level. 'auto' = не втручатись у дефолт агента.
// Невідомий рівень з файлу імпорту зводиться до 'auto' (див. portable.validateTask).
export const THINKING_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max'];

export const providers = new Map(all.map((p) => [p.id, p]));

export function listProviders() {
  const ordered = config.providerOrder.filter((id) => providers.has(id));
  const rest = all.map((p) => p.id).filter((id) => !ordered.includes(id));
  return [...ordered, ...rest].map((id) => {
    const p = providers.get(id);
    return { id: p.id, name: p.name, description: p.description, default: id === config.defaultProvider };
  });
}

export function getProvider(id) {
  return providers.get(id) || null;
}

export function defaultProviderId() {
  return providers.has(config.defaultProvider) ? config.defaultProvider : 'pi';
}
