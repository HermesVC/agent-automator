// Лог виводу моделі: завершені блоки дописуються в JSONL, читання — з байтового зсуву.
import fs from 'node:fs';
import path from 'node:path';

export function outputPath(dataDir, taskId, runId) {
  return path.join(dataDir, 'runs', String(taskId), `${runId}.output.jsonl`);
}

export function appendOutput(file, block) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(block) + '\n');
}

// Повертає цілі рядки. Незавершений хвіст лишається на наступний запит (next не зсувається за нього).
export function readOutput(file, afterByte = 0, maxBytes = 262144) {
  if (!file || !fs.existsSync(file)) return { blocks: [], next: 0, more: false };
  const size = fs.statSync(file).size;
  const start = Math.max(0, Math.min(Number(afterByte) || 0, size));
  const len = Math.min(maxBytes, size - start);
  if (len <= 0) return { blocks: [], next: start, more: false };
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  let end = buf.length;
  if (buf[buf.length - 1] !== 10) {
    end = buf.lastIndexOf(10);
    if (end < 0) return { blocks: [], next: start, more: size > start };
    end += 1;
  }
  const blocks = [];
  for (const line of buf.slice(0, end).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      blocks.push(JSON.parse(line));
    } catch {
      /* битий рядок не ламає стрічку */
    }
  }
  return { blocks, next: start + end, more: start + end < size };
}
