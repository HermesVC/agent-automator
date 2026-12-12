// SQLite-шар (вбудований node:sqlite, без нативних залежностей).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

let db = null;

export function initDb() {
  fs.mkdirSync(path.join(config.dataDir, 'runs'), { recursive: true });
  db = new DatabaseSync(path.join(config.dataDir, 'automator.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'pi',
      prompt TEXT NOT NULL DEFAULT '',
      workdirs TEXT NOT NULL DEFAULT '[]',
      interval_ms INTEGER NOT NULL DEFAULT 3600000,
      timeout_sec INTEGER NOT NULL DEFAULT 3600,
      pi_args TEXT NOT NULL DEFAULT '',
      shell_command TEXT NOT NULL DEFAULT '',
      memory TEXT NOT NULL DEFAULT '',
      session_log_enabled INTEGER NOT NULL DEFAULT 0,
      session_log TEXT NOT NULL DEFAULT '',
      session_log_max_tokens INTEGER,
      ask_before_run INTEGER NOT NULL DEFAULT 0,
      approval_pending INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'running',
      triggered_by TEXT NOT NULL DEFAULT 'schedule',
      started_at TEXT,
      finished_at TEXT,
      duration_ms INTEGER,
      exit_code INTEGER,
      stop_reason TEXT,
      final_message TEXT,
      summary TEXT,
      error_message TEXT,
      usage TEXT,
      events_count INTEGER,
      raw_log_path TEXT,
      report_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, id);

    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      task_id INTEGER,
      run_id INTEGER,
      level TEXT NOT NULL DEFAULT 'info',
      source TEXT NOT NULL DEFAULT 'app',
      message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_logs_task ON logs(task_id, id);
    CREATE INDEX IF NOT EXISTS idx_logs_run ON logs(run_id);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER,
      task_id INTEGER,
      provider TEXT NOT NULL DEFAULT '',
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      answer TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'tool',
      created_at TEXT NOT NULL,
      answered_at TEXT,
      expires_at TEXT,
      consumed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status, id);
    CREATE INDEX IF NOT EXISTS idx_questions_run ON questions(run_id, id);
    CREATE INDEX IF NOT EXISTS idx_questions_task ON questions(task_id, id);

    CREATE TABLE IF NOT EXISTS steer (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      task_id INTEGER,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      mode TEXT NOT NULL DEFAULT 'queue',
      created_at TEXT NOT NULL,
      delivered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_steer_run ON steer(run_id, status);
  `);
  ensureTaskColumns(db);
  return db;
}

function ensureTaskColumns(db) {
  const have = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  if (!have.has('session_log_enabled')) db.exec('ALTER TABLE tasks ADD COLUMN session_log_enabled INTEGER NOT NULL DEFAULT 0');
  if (!have.has('session_log')) db.exec("ALTER TABLE tasks ADD COLUMN session_log TEXT NOT NULL DEFAULT ''");
  if (!have.has('session_log_max_tokens')) db.exec('ALTER TABLE tasks ADD COLUMN session_log_max_tokens INTEGER');
  if (!have.has('ask_before_run')) db.exec('ALTER TABLE tasks ADD COLUMN ask_before_run INTEGER NOT NULL DEFAULT 0');
  if (!have.has('approval_pending')) db.exec('ALTER TABLE tasks ADD COLUMN approval_pending INTEGER NOT NULL DEFAULT 0');
  if (!have.has('pre_script')) db.exec("ALTER TABLE tasks ADD COLUMN pre_script TEXT NOT NULL DEFAULT ''");
  if (!have.has('post_script')) db.exec("ALTER TABLE tasks ADD COLUMN post_script TEXT NOT NULL DEFAULT ''");
  if (!have.has('thinking_level')) db.exec("ALTER TABLE tasks ADD COLUMN thinking_level TEXT NOT NULL DEFAULT 'auto'");
  if (!have.has('run_mode')) db.exec("ALTER TABLE tasks ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'json'");
}

export function getDb() {
  if (!db) throw new Error('БД не ініціалізована');
  return db;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

// Зручність для тестів/скриптів: setSetting живе у store.js, але іноді зручніше імпортувати його разом з initDb.
export { setSetting } from './store.js';
