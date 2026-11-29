// Автоматическая сверка чека. Это первый фильтр, а не доказательство оплаты:
// текст PDF можно подделать. Окончательно оплату подтверждает обменник.

import { extractText } from './pdf.js';
import { squash } from './normalize.js';
import { sha256 } from './sha256.js';

/** Текст без пробелов (PDF-генераторы расставляют их непредсказуемо). */
function compact(text) {
  return String(text).toLowerCase().replace(/ё/g, 'е').replace(/[\s   ]+/g, '');
}

export function hasAmount(text, kop, toleranceKop = 0) {
  const c = compact(text);
  const re = /(?<![\d.,])(\d+)(?:[.,](\d{2}))?(?![\d])/g;
  for (let m; (m = re.exec(c));) {
    const v = Number(m[1]) * 100 + Number(m[2] || 0);
    if (Math.abs(v - kop) <= toleranceKop) return true;
  }
  return false;
}

export function hasPhone(text, p10) {
  const c = String(text).replace(/[\s ()\-–]+/g, '');
  return new RegExp(`(?<!\\d)(?:\\+7|8|7)?${p10}(?!\\d)`).test(c);
}

export function hasPhrase(text, phrase) {
  const p = squash(phrase);
  return p.length > 0 && squash(text).includes(p);
}

export function findSbpOperationId(text) {
  const c = String(text).replace(/\s+/g, '');
  const m = /([AB]\d{4}[0-9A-Z]{20,})/.exec(c);
  return m ? m[1] : null;
}

export async function sha256hex(bytes) {
  return sha256(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

/**
 * @param {string} text
 * @param {{amount:number, phone10:string, bankNames:string[], payeeName:string, toleranceKop?:number}} exp
 */
export function checkText(text, exp) {
  if (compact(text).length < 20) {
    return { readable: false, ok: false, problems: ['в PDF нет текстового слоя'], sbpOperationId: null };
  }
  const r = {
    readable: true,
    amount: hasAmount(text, exp.amount, exp.toleranceKop || 0),
    phone: hasPhone(text, exp.phone10),
    bank: exp.bankNames.some((b) => hasPhrase(text, b)),
    payee: hasPhrase(text, exp.payeeName),
    sbpOperationId: findSbpOperationId(text),
    problems: [],
  };
  if (!r.amount) r.problems.push('сумма не найдена');
  if (!r.phone) r.problems.push('телефон получателя не совпал');
  if (!r.bank) r.problems.push('банк получателя не найден');
  if (!r.payee) r.problems.push(`получатель «${exp.payeeName}» не найден`);
  r.ok = r.amount && r.phone && r.bank && r.payee;
  return r;
}

export function checkPdf(bytes, exp) {
  const text = extractText(bytes);
  return { text, ...checkText(text, exp) };
}
