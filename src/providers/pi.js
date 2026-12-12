// Провайдер: Pi Agent (pi-coding-agent CLI) у JSON-режимі.
// Запуск: node <pi-cli> --mode json --no-session -- <prompt>
// stdout — JSONL-події (детально логуємо кожну), stderr — діагностика.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { config } from '../config.js';
import { getSetting } from '../store.js';
import { killTree } from '../proc.js';
import { spillPrompt, removePromptFile } from '../prompt-file.js';
import { createDeadline } from '../deadline.js';

// Статус із подій, не з exit code. Порожній фінальний текст — теж помилка, не «успіх з приміткою».
export function resolvePiOutcome({ timedOut, spawnError, code, settled, lastStopReason, hasText, timeoutSec }) {
  if (timedOut) return { status: 'timeout', errorMessage: `Тайм-аут виконання (${timeoutSec} c)` };
  if (spawnError) return { status: 'error', errorMessage: `spawn error: ${spawnError.message}` };
  if (code !== 0) return { status: 'error', errorMessage: `pi завершився з кодом ${code}` };
  if (!settled) return { status: 'error', errorMessage: 'pi завершився з кодом 0, але подія agent_settled не отримана (потоковий розрив?)' };
  if (lastStopReason === 'error' || lastStopReason === 'aborted') {
    return { status: 'error', errorMessage: `Агент завершився зі stopReason=${lastStopReason}` };
  }
  if (!hasText) return { status: 'error', errorMessage: 'pi завершився без фінального тексту агента' };
  return { status: 'success', errorMessage: null };
}

function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s || ''))) out.push(m[1] ?? m[2]);
  return out;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n');
  }
  return '';
}

function trunc(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `… (+${s.length - n} символів)` : s;
}

export class PiAgentProvider {
  id = 'pi';
  name = 'Pi Agent (pi-coding-agent)';
  description = 'Запускає pi --mode json --no-session у робочому каталозі, читає JSONL-події, фінальний звіт — останнє assistant-повідомлення.';

  // mode: 'json' (one-shot, промпт у аргументах) | 'rpc' (живий процес, промпт і підказки — JSONL через stdin).
  // thinkingLevel: 'auto' → не втручаємось у дефолт агента; інакше — --thinking <level>.
  buildCommand(prompt, piArgs, promptFile, opts = {}) {
    const node = getSetting('pi_node', config.pi.node);
    const cli = getSetting('pi_cli', config.pi.cli);
    const mode = opts.mode === 'rpc' ? 'rpc' : 'json';
    const thinking = opts.thinkingLevel && opts.thinkingLevel !== 'auto' ? ['--thinking', String(opts.thinkingLevel)] : [];
    if (mode === 'rpc') {
      // у rpc промпт НЕ йде в аргументах — його надсилають командою {"type":"prompt"} через stdin.
      return { cmd: node, args: [cli, '--mode', 'rpc', '--no-session', ...splitArgs(piArgs), ...thinking] };
    }
    const tail = promptFile ? [`@${promptFile}`] : [prompt];
    return { cmd: node, args: [cli, '--mode', 'json', '--no-session', ...splitArgs(piArgs), ...thinking, '--', ...tail] };
  }

  async run(ctx) {
    const { prompt, cwd, timeoutMs, onLog, rawFile, task } = ctx;
    const rpcMode = task?.run_mode === 'rpc';
    const res = { status: 'success', exitCode: null, finalMessage: '', stopReason: null, usage: null, eventsCount: 0, pausedMs: null, errorMessage: null };
    const startedAt = Date.now();

    if (!fs.existsSync(cwd)) {
      res.status = 'error';
      res.errorMessage = `Робочий каталог не існує: ${cwd}`;
      onLog('error', res.errorMessage);
      return res;
    }

    // у rpc промпт летить командою через stdin — @файл не потрібен.
    const spilled = rpcMode ? { inline: prompt, file: null } : spillPrompt(prompt);
    const { cmd, args } = this.buildCommand(prompt, task?.pi_args || '', spilled.file, {
      mode: rpcMode ? 'rpc' : 'json',
      thinkingLevel: task?.thinking_level,
    });
    const env = { ...process.env, ...(ctx.env || {}), ...(ctx.askEnv || {}) };
    onLog('info', rpcMode
      ? `Запуск pi: node … --mode rpc (промпт і steer — JSONL через stdin, prompt ${prompt.length} символів, cwd=${cwd}, timeout=${Math.round(timeoutMs / 1000)}s)`
      : `Запуск pi: node … --mode json --no-session (prompt ${prompt.length} символів${spilled.file ? ', через @файл' : ''}, cwd=${cwd}, timeout=${Math.round(timeoutMs / 1000)}s)`);
    onLog('debug', `Повний рядок команди: ${JSON.stringify([cmd, ...args])}`);

    try {
      await new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, { cwd, stdio: [rpcMode ? 'pipe' : 'ignore', 'pipe', 'pipe'], env });
        ctx.onChild?.(child);
      } catch (e) {
        res.status = 'error';
        res.errorMessage = `Помилка spawn pi: ${e.message}`;
        onLog('error', res.errorMessage);
        resolve();
        return;
      }

      if (rpcMode) {
        // Живий rpc-прогон: промпт — командою; підказка людини — ін'єктором від автоматора.
        const sendCmd = (obj) => {
          try {
            if (child.stdin && child.stdin.writable) child.stdin.write(JSON.stringify(obj) + '\n');
            else throw new Error('stdin недоступний');
          } catch (e) {
            onLog('warn', `rpc stdin: ${e.message}`);
          }
        };
        sendCmd({ id: `run-${ctx.runId ?? Date.now()}`, type: 'prompt', message: prompt });
        ctx.attachSteer?.((text) => {
          const t = String(text ?? '').trim();
          if (!t || !child || child.exitCode !== null || child.killed) return false;
          try {
            if (!child.stdin || !child.stdin.writable) return false;
            child.stdin.write(JSON.stringify({ type: 'steer', message: t }) + '\n');
            return true;
          } catch {
            return false;
          }
        });
      }

      let settled = false;
      let timedOut = false;
      let spawnError = null;
      let killFallback = null;
      let lastAssistantText = '';
      let lastStopReason = null;
      let usage = null;
      let stdoutBuf = Buffer.alloc(0);

      const deadline = createDeadline({
        timeoutMs,
        checkMs: 5000,
        isPaused: ctx.isPaused || (() => false),
        onExpire: () => {
          timedOut = true;
          onLog('error', `Тайм-аут ${Math.round(timeoutMs / 1000)} c (без пауз на очікування відповіді) — вбиваємо процес pi`);
          killTree(child);
        },
      });

      let acc = { kind: null, text: '' };
      const noteDelta = (kind, piece) => {
        const chunk = String(piece || '');
        if (!chunk) return;
        if (acc.kind !== kind) acc = { kind, text: '' };
        acc.text += chunk;
        ctx.onPartial?.({ kind, text: acc.text });
      };
      const finishBlock = (kind, full) => {
        const text = typeof full === 'string' && full.length ? full : acc.text;
        acc = { kind: null, text: '' };
        ctx.onPartial?.(null);
        if (text) ctx.onOutput?.({ kind, text });
      };

      const handleEvent = (evt) => {
        res.eventsCount++;
        if (rawFile) {
          try { fs.appendFileSync(rawFile, JSON.stringify(evt) + '\n'); } catch { /* файл не критичний */ }
        }
        ctx.onEvent?.(evt);
        const t = evt.type;

        if (t === 'session') onLog('info', `Сесія ${evt.id} (формат v${evt.version}, cwd=${evt.cwd})`);
        else if (t === 'agent_start') onLog('info', 'agent_start — запуск агента');
        else if (t === 'agent_end') onLog('info', `agent_end (willRetry=${evt.willRetry ?? false})`);
        else if (t === 'agent_settled') {
          settled = true;
          onLog('info', 'agent_settled — агент завершив роботу');
          if (rpcMode && child.stdin && child.stdin.writable) {
            // Orderly shutdown: pi доб'є поточну роботу і сам вийде; страхування — вбивство через 5 с.
            try { child.stdin.end(); } catch { /* уже закритий */ }
            killFallback = setTimeout(() => { try { killTree(child); } catch { /* уже мертвий */ } }, 5000);
            killFallback.unref?.();
          }
        }
        else if (t === 'turn_start') onLog('info', 'Початок ходу (turn_start)');
        else if (t === 'turn_end') onLog('info', 'Кінець ходу (turn_end)');
        else if (t === 'message_start') {
          const role = evt.message?.role;
          if (role === 'assistant') onLog('info', 'Початок assistant-повідомлення');
          else onLog('debug', `message_start role=${role}`);
        } else if (t === 'message_end') {
          const m = evt.message || {};
          if (m.role === 'assistant') {
            const text = extractText(m.content);
            lastAssistantText = text;
            lastStopReason = m.stopReason ?? null;
            onLog('info', `Assistant-повідомлення завершено (stopReason=${lastStopReason}, ${text.length} символів)`);
          } else {
            onLog('debug', `message_end role=${m.role}`);
          }
        } else if (t === 'message_update') {
          const u = evt.usage;
          if (u && (u.totalTokens > 0 || u.output > 0)) usage = u;
          const sub = evt.assistantMessageEvent || {};
          if (sub.type === 'text_delta' || sub.type === 'thinking_delta') {
            noteDelta(sub.type === 'thinking_delta' ? 'thinking' : 'text', sub.delta ?? sub.content ?? sub.text ?? '');
          } else if (sub.type === 'text_end') {
            onLog('info', `Текст відповіді: ${trunc(sub.content, 1000)}`);
            finishBlock('text', sub.content);
          } else if (sub.type === 'thinking_end') {
            onLog('debug', `Thinking: ${trunc(sub.content, 500)}`);
            finishBlock('thinking', sub.content);
          } else if (sub.type === 'toolcall_end') {
            const args = trunc(JSON.stringify(sub.toolCall?.arguments ?? sub.toolCall?.args ?? {}), 4000);
            onLog('info', `Планує виклик інструмента: ${sub.toolCall?.name || '?'} args=${args}`);
            ctx.onOutput?.({ kind: 'tool', name: sub.toolCall?.name || '?', text: args });
          } else if (sub.type === 'error') onLog('error', `Потокова помилка: ${trunc(sub.reason, 300)} ${trunc(sub.error?.message ?? sub.error, 500)}`);
          else if (sub.type === 'done') onLog('debug', `Потік завершено (reason=${sub.reason})`);
          // text_delta/thinking_delta — не логуємо пошматками, повний текст приходить у text_end
        } else if (t === 'tool_execution_start') {
          onLog('info', `Інструмент: ${evt.toolName} ${trunc(JSON.stringify(evt.args ?? {}), 500)}`);
        } else if (t === 'tool_execution_update') {
          onLog('debug', `Інструмент ${evt.toolName}: частковий результат`);
        } else if (t === 'tool_execution_end') {
          const out = extractText(evt.result?.content) || JSON.stringify(evt.result ?? {});
          onLog('info', `Інструмент ${evt.toolName} → ${evt.isError ? 'Помилка' : 'OK'}: ${trunc(out, 1500)}`);
          ctx.onOutput?.({ kind: 'tool_result', name: evt.toolName || '?', text: trunc(out, 8000), error: !!evt.isError });
        } else if (t === 'compaction_start') onLog('warn', `Компакція контексту (reason=${evt.reason})`);
        else if (t === 'compaction_end') onLog('warn', `Компакція: ${evt.aborted ? 'перервано' : 'завершено'}${evt.errorMessage ? ' err=' + trunc(evt.errorMessage, 300) : ''}`);
        else if (t === 'auto_retry_start') onLog('warn', `Ретрай: спроба ${evt.attempt}/${evt.maxAttempts} (${trunc(evt.errorMessage, 200)})`);
        else if (t === 'auto_retry_end') onLog(evt.success ? 'info' : 'error', `Ретрай: ${evt.success ? 'успіх' : 'не вдалося'}${evt.finalError ? ' — ' + trunc(evt.finalError, 300) : ''}`);
        else if (t === 'queue_update') onLog('debug', `queue_update steering=${(evt.steering || []).length} followUp=${(evt.followUp || []).length}`);
        else if (t === 'response' && evt.command === 'steer') {
          if (evt.success) onLog('info', `Підказку прийнято агентом (disposition=${evt.data?.disposition ?? '?'})`);
          else onLog('error', `Підказку не прийнято: ${trunc(String(evt.error ?? ''), 200)}`);
        }
        else if (t === 'entry_appended') onLog('debug', 'entry_appended (розширення додало запис сесії)');
        else if (t === 'session_info_changed') onLog('debug', `Назва сесії: ${evt.name ?? '(очищено)'}`);
        else if (t === 'thinking_level_changed') onLog('debug', `thinking level → ${evt.level}`);
        else if (t === 'extension_error') onLog('error', `Помилка розширення ${evt.extensionPath || '?'}: ${trunc(evt.error, 500)}`);
        else onLog('debug', `Подія: ${trunc(JSON.stringify(evt), 1000)}`);
      };

      child.stdout.on('data', (chunk) => {
        stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
        let idx;
        // JSONL: розрив ТІЛЬКИ по LF (readline не підходить — унікодні разделители)
        while ((idx = stdoutBuf.indexOf(10)) !== -1) {
          const line = stdoutBuf.slice(0, idx).toString('utf8').replace(/\r$/, '');
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line.trim()) continue;
          let evt;
          try { evt = JSON.parse(line); }
          catch { onLog('warn', `Не-JSON рядок у stdout pi: ${trunc(line, 300)}`); continue; }
          handleEvent(evt);
        }
      });

      child.stderr.on('data', (chunk) => {
        for (const l of chunk.toString('utf8').split(/\r?\n/)) {
          if (l.trim()) onLog('warn', `pi stderr: ${trunc(l, 1000)}`);
        }
      });

      child.on('error', (e) => {
        spawnError = e;
        onLog('error', `Помилка процесу pi: ${e.message}`);
      });

      child.on('close', (code, signal) => {
        deadline.stop();
        if (killFallback) { clearTimeout(killFallback); killFallback = null; }
        if (stdoutBuf.length) {
          const line = stdoutBuf.toString('utf8');
          try { handleEvent(JSON.parse(line)); } catch { /* не JSON — ігноруємо */ }
        }
        res.exitCode = code;
        const outcome = resolvePiOutcome({
          timedOut,
          spawnError,
          code,
          settled,
          lastStopReason,
          hasText: !!lastAssistantText,
          timeoutSec: Math.round(timeoutMs / 1000),
        });
        res.status = outcome.status;
        res.errorMessage = outcome.errorMessage;
        res.finalMessage = lastAssistantText;
        res.stopReason = lastStopReason;
        res.usage = usage;
        res.pausedMs = deadline.pausedMs();
        onLog('info', `Процес pi завершився: code=${code} signal=${signal} status=${res.status} подій=${res.eventsCount} часу=${Math.round((Date.now() - startedAt) / 1000)}s пауза=${Math.round(deadline.pausedMs() / 1000)}s`);
        resolve();
      });
      });
    } finally {
      removePromptFile(spilled.file);
    }

    return res;
  }
}
