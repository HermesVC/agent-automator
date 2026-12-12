// interval_ms → одиниця форми. Доби перевіряються раніше за години:
// 86400000 ділиться на 3600000 без остачі, інакше 1 день показувався б як 24 години.
export function pickInterval(ms) {
  const iv = Number(ms);
  if (!Number.isFinite(iv)) return { unit: 'хв', val: 60 };
  if (iv % 86400000 === 0 && iv >= 86400000) return { unit: 'дн', val: iv / 86400000 };
  if (iv % 3600000 === 0 && iv >= 3600000) return { unit: 'год', val: iv / 3600000 };
  if (iv % 60000 === 0 && iv >= 60000) return { unit: 'хв', val: iv / 60000 };
  return { unit: 'с', val: iv / 1000 };
}
