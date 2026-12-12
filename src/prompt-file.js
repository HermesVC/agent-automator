// Довгий промпт не вміщається в командну стрічку Windows (~32 КБ) і в блок оточення.
// Тоді текст лягає у файл, а процес отримує шлях.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export const PROMPT_ARG_BUDGET = 24000;

export function spillPrompt(prompt) {
  const text = String(prompt ?? '');
  if (text.length <= PROMPT_ARG_BUDGET) return { inline: text, file: null };
  const dir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `prompt-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
  fs.writeFileSync(file, text, 'utf8');
  return { inline: text, file };
}

export function removePromptFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* уже прибраний */ }
}
