// Стандартний сценарій прибирання старих звітів/логів (3 місяці за замовчуванням).
// Використовується і сервером (перед кожним звітним записом), і вручну: npm run prune.
import { initDb, closeDb } from '../src/db.js';
import { prune } from '../src/prune.js';

initDb();
const s = prune({});
console.log(`Прибирання завершено: звіти=${s.runs}, логи=${s.logs}, файли=${s.files} (старіше ${s.days} днів, cutoff=${s.cutoff})`);
closeDb();
