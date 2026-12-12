// Дерево процесів агента. На Windows child.kill() не знімає онуків (cmd → powershell, node → gpu),
// тому зупинка йде через taskkill /T /F. Інакше після рестарту друга копія сідає на той самий GPU.
import { spawn } from 'node:child_process';

const children = new Map(); // taskId -> ChildProcess

export function trackChild(taskId, child) {
  if (!child) return;
  children.set(taskId, child);
  const drop = () => {
    if (children.get(taskId) === child) children.delete(taskId);
  };
  child.once?.('close', drop);
  child.once?.('error', drop);
}

export function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch { /* процесу вже немає */ }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* вже мертвий */ }
  setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 5000).unref?.();
}

export function killChild(taskId) {
  const child = children.get(taskId);
  if (!child) return false;
  killTree(child);
  return true;
}

export function killAllChildren() {
  for (const id of [...children.keys()]) killChild(id);
}
