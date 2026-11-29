// Нормализация телефонов, сумм и названий. Деньги хранятся в копейках (целые числа).

/** Последние 10 цифр мобильного номера РФ: +7 / 8 / скобки / пробелы не важны. */
export function phone10(raw) {
  let d = String(raw).replace(/\D/g, '');
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) d = d.slice(1);
  return d.length === 10 && d[0] === '9' ? d : null;
}

export function formatPhone(p) {
  return `+7 ${p.slice(0, 3)} ${p.slice(3, 6)}-${p.slice(6, 8)}-${p.slice(8, 10)}`;
}

/** «1 000,00», «1000.00», «1000 ₽», «1500р» → копейки (100000). */
export function parseAmount(raw) {
  let s = String(raw).toLowerCase().replace(/[\s   ]+/g, '');
  s = s.replace(/(₽|руб\.?|р\.?|rub)$/, '');
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const kop = Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0'));
  return kop > 0 && Number.isSafeInteger(kop) ? kop : null;
}

export function formatAmount(kop) {
  const r = Math.floor(kop / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${r},${String(kop % 100).padStart(2, '0')}`;
}

/** Для сравнения: нижний регистр, ё→е, без пробелов и знаков препинания. */
export function squash(s) {
  return String(s).toLowerCase().replace(/ё/g, 'е').replace(/[\s   «»"'`.,:;()\-–—]+/g, '');
}

export function normName(s) {
  return String(s).toLowerCase().replace(/ё/g, 'е').replace(/[«»"'`.,]/g, ' ').replace(/\s+/g, ' ').trim();
}
