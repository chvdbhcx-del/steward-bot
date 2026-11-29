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

/**
 * Заявка клиента: сумма и банк, из которого он будет платить.
 * «15000\nСбер», «15 000 ₽ Сбер», «15000». bank — текст банка или null.
 */
export function parseRequest(raw) {
  const t = String(raw ?? '').trim();
  const lines = t.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const amount = parseAmount(lines[0]);
    return amount === null ? null : { amount, bank: lines.slice(1).join(' ') };
  }
  const whole = parseAmount(t);
  if (whole !== null) return { amount: whole, bank: null };
  const m = /^([\d\s  .,]+(?:₽|руб\.?|р\.?|rub)?)\s+(\D.*)$/i.exec(t);
  if (!m) return null;
  const amount = parseAmount(m[1]);
  return amount === null ? null : { amount, bank: m[2].trim() };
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

// ---------- получатели: только юрлица и ИП ----------

const INN_W10 = [2, 4, 10, 3, 5, 9, 4, 6, 8];
const INN_W11 = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const INN_W12 = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const ctrl = (d, w) => (w.reduce((s, k, i) => s + k * d[i], 0) % 11) % 10;

/** Проверка контрольных цифр ИНН (10 цифр — юрлицо, 12 — ИП). */
export function innValid(inn) {
  if (!/^\d{10}$|^\d{12}$/.test(inn || '')) return false;
  const d = [...inn].map(Number);
  if (d.length === 10) return ctrl(d, INN_W10) === d[9];
  return ctrl(d, INN_W11) === d[10] && ctrl(d, INN_W12) === d[11];
}

const LEGAL_FORMS = /^(ооо|ао|пао|нао|зао|оао|общество с ограниченной ответственностью|акционерное общество|публичное акционерное общество)(\s|«|"|$)/i;
const SOLE_TRADER = /^(ип|индивидуальный предприниматель)(\s|$)/i;

/** Форма получателя по имени: 'ЮЛ', 'ИП' или null (физлицо или непонятно). */
export function legalForm(name) {
  const n = String(name || '').trim().replace(/ё/gi, 'е');
  if (LEGAL_FORMS.test(n)) return 'ЮЛ';
  if (SOLE_TRADER.test(n)) return 'ИП';
  return null;
}

/**
 * Получатель денег — только юрлицо (ООО, АО…) с ИНН из 10 цифр
 * или ИП с ИНН из 12 цифр. Физлица не принимаются.
 * Возвращает 'ЮЛ' | 'ИП' или текст ошибки в поле error.
 */
export function payeeKind(name, inn) {
  const form = legalForm(name);
  const i = String(inn || '').replace(/\s/g, '');
  if (!form) return { error: 'Получателем может быть только юрлицо или ИП. Имя должно начинаться с формы: ООО, АО, ПАО или ИП.' };
  if (!innValid(i)) return { error: 'ИНН неверный: нужно 10 цифр для юрлица или 12 для ИП, с верными контрольными цифрами.' };
  if (form === 'ЮЛ') return i.length === 10 ? { kind: 'ЮЛ', inn: i } : { error: 'У юрлица ИНН из 10 цифр.' };
  return i.length === 12 ? { kind: 'ИП', inn: i } : { error: 'У ИП ИНН из 12 цифр.' };
}
