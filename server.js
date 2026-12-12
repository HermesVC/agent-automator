// Точка входу Agent Automator: БД → налаштування → розкладчик → HTTP.
import express from 'express';
import fs from 'node:fs';
import { config } from './src/config.js';
import { initDb, closeDb } from './src/db.js';
import { logger, shouldLogHttp } from './src/log.js';
import { startScheduler, stopScheduler } from './src/scheduler.js';
import { createApi } from './src/api.js';
import { runner } from './src/runner.js';
import { getSetting, setSetting, markStaleRuns, allSettings } from './src/store.js';

const app = express();
app.use(express.json({ limit: '2mb' }));
// Мутації і рідкісні GET — у журнал. Полінг UI не пишемо, інакше debug забиває події агента.
app.use((req, res, next) => {
  if (shouldLogHttp(req.method, req.url)) logger.debug('api', `${req.method} ${req.url}`);
  next();
});

fs.mkdirSync(config.dataDir, { recursive: true });
initDb();

// стартові налаштування
const seed = {
  retention_days: '90',
  max_concurrent: '1',
  pi_node: config.pi.node,
  pi_cli: config.pi.cli,
  session_log_max_tokens: String(config.sessionLogMaxTokens),
};
for (const [k, v] of Object.entries(seed)) {
  if (getSetting(k) === null) setSetting(k, v);
}

markStaleRuns();
logger.info('app', `Agent Automator v0.1.0 стартує: data=${config.dataDir}, http=${config.host}:${config.port}`);
logger.info('app', `pi: node=${getSetting('pi_node')} cli=${getSetting('pi_cli')}`);
logger.info('app', `Налаштування: ${JSON.stringify(allSettings())}`);
runner.refreshSettings();

app.use('/api', createApi());
app.use(express.static(config.publicDir));
app.use((req, res) => res.status(404).json({ error: 'Не знайдено' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  logger.error('app', `HTTP помилка: ${err.stack || err.message}`);
  res.status(500).json({ error: err.message });
});

const server = app.listen(config.port, config.host, () => {
  logger.info('app', `HTTP-сервер працює: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  startScheduler();
});

function shutdown(sig) {
  logger.warn('app', `Сигнал ${sig} — зупинка`);
  stopScheduler();
  runner.shutdownAll();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => {
  logger.error('app', `uncaughtException: ${e.stack || e.message}`);
  shutdown('uncaughtException');
});
