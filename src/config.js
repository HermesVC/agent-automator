// Конфігурація застосунку: змінні оточення + дефолти.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');

function env(name, def) {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}

function defaultPiCli() {
  // pi встановлено глобально npm'ом: шукаємо dist/cli.js у node_modules поруч із node.exe
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js'),
    path.join(process.execPath, '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

// Дефолтний агент: локальний pi. Хмарні CLI (cursor/codex/claude) ставляться чи через
// AUTOMATOR_DEFAULT_PROVIDER, чи вибором у формі задачі.
const KNOWN_PROVIDERS = ['pi', 'cursor', 'codex', 'claude', 'shell'];

function discoverCursorBin() {
  // cursor-agent зазвичай НЕ в PATH: його ставлять у %LOCALAPPDATA%\cursor-agent\agent.cmd
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    local ? path.join(local, 'cursor-agent', 'agent.cmd') : '',
    local ? path.join(local, 'cursor-agent', 'agent.exe') : '',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'cursor-agent';
}

// Мови інтерфейсу — єдине джерело правди для бекенду (public/i18n.js тримає власний LANGS з перекладами).
export const UI_LANGUAGES = ['uk', 'ru', 'en', 'pl'];

export const config = {
  appDir,
  dataDir: path.resolve(env('AUTOMATOR_DATA', path.join(appDir, 'data'))),
  publicDir: path.join(appDir, 'public'),
  host: env('AUTOMATOR_HOST', '127.0.0.1'),
  port: Number(env('AUTOMATOR_PORT', 8899)),
  // Дефолтні шляхи для pi-провайдера (можна перевизначити в Налаштуваннях UI)
  pi: {
    node: env('AUTOMATOR_PI_NODE', process.execPath),
    cli: env('AUTOMATOR_PI_CLI', defaultPiCli()),
  },
  defaultProvider: KNOWN_PROVIDERS.includes(env('AUTOMATOR_DEFAULT_PROVIDER', 'pi')) ? env('AUTOMATOR_DEFAULT_PROVIDER', 'pi') : 'pi',
  // Дефолтні бінарії хмарних CLI; кожну можна перевизначити в Налаштуваннях UI
  // (settings-ключі cursor_bin / codex_bin / claude_bin).
  binaries: {
    cursor: env('AUTOMATOR_CURSOR_BIN', discoverCursorBin()),
    codex: env('AUTOMATOR_CODEX_BIN', 'codex'),
    claude: env('AUTOMATOR_CLAUDE_BIN', 'claude'),
  },
  // Чи додавати агенту інструкцію «як поставити питання людині» (scripts/ask.mjs).
  askUser: env('AUTOMATOR_ASK_USER', '1') !== '0',
  // Мова інтерфейсу за замовчуванням (серверне налаштування ui_language перекриває її).
  language: UI_LANGUAGES.includes(env('AUTOMATOR_LANGUAGE', 'uk')) ? env('AUTOMATOR_LANGUAGE', 'uk') : 'uk',
  providerOrder: KNOWN_PROVIDERS,
  // Глобальний дефолт ліміту лога сесії. Порожнє поле задачі означає саме це значення.
  sessionLogMaxTokens: (() => {
    const n = Number(env('AUTOMATOR_SESSION_LOG_TOKENS', 15000));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 15000;
  })(),
};
