// Все сообщения в Telegram. Ошибки доставки логируются и не ломают логику.
import { api } from 'sdk';
import { ADMIN_IDS } from './config.js';
import { formatAmount, formatPhone } from './normalize.js';

const mask = (p) => `•••${p.slice(-4)}`;
const kb = (rows) => ({ inline_keyboard: rows });
const btn = (text, data) => ({ text, callback_data: data });

async function safe(fn) {
  try { return await fn(); } catch (e) { console.error('telegram call failed', e?.description || e?.message || e); return null; }
}

export async function send(chatId, text, extra = {}) {
  const m = await safe(() => api.sendMessage({ chat_id: chatId, text, ...extra }));
  return m?.message_id ?? null;
}

export const toClient = (tgId, text) => send(tgId, text);
export const toChat = (chatId, text) => send(chatId, text);
export async function toAdmins(text, extra) { for (const a of ADMIN_IDS) await send(a, text, extra); }

export function offer(order, ex, accounts) {
  const rows = accounts.map((a) => [btn(`Выдать: ${a.bank_name} ${mask(a.phone10)}`, `tk:${order.id}:${a.id}`)]);
  return send(ex.chat_id,
    `Новая заявка №${order.id}\nСумма: ${formatAmount(order.amount)} ₽\nКурс: ${ex.rate}\nВыберите счёт, чтобы взять заявку.`,
    { reply_markup: kb(rows) });
}

export async function closeOffer(offer, text) {
  if (!offer.message_id) return;
  await safe(() => api.editMessageText({ chat_id: offer.chat_id, message_id: offer.message_id, text }));
}

export const takenText = (order, acc) =>
  `Заявка №${order.id} на ${formatAmount(order.amount)} ₽ взята. Счёт: ${formatPhone(acc.phone10)}, ${acc.bank_name}.`;

export const requisites = (tgId, order, acc) =>
  send(tgId,
    `Реквизиты по заявке №${order.id}\nСумма: ${formatAmount(order.amount)} ₽\n` +
    `Телефон (СБП): ${formatPhone(acc.phone10)}\nБанк: ${acc.bank_name}\nПолучатель: ${acc.payee_name}\n\n` +
    'Проверьте имя получателя перед оплатой. После оплаты пришлите чек в PDF сюда.');

export async function adminReview(order, fileId, reason) {
  const markup = kb([[btn('Принять', `rv:${order.id}:1`), btn('Отклонить', `rv:${order.id}:0`)]]);
  const caption = `Заявка №${order.id} на ${formatAmount(order.amount)} ₽ на проверке.\nПричина: ${reason}`;
  for (const a of ADMIN_IDS) {
    if (fileId) await safe(() => api.sendDocument({ chat_id: a, document: fileId, caption, reply_markup: markup }));
    else await send(a, caption, { reply_markup: markup });
  }
}

export const teamConfirm = (chatId, order, fileId) =>
  safe(() => api.sendDocument({
    chat_id: chatId,
    document: fileId,
    caption: `Чек по заявке №${order.id} на ${formatAmount(order.amount)} ₽ сверен. Подтвердите поступление.`,
    reply_markup: kb([[btn('Деньги поступили', `cf:${order.id}:1`), btn('Не поступили', `cf:${order.id}:0`)]]),
  }));

export const answer = (cb, text, alert = false) =>
  safe(() => api.answerCallbackQuery({ callback_query_id: cb.id, text, show_alert: alert }));

export const dropButtons = (msg) =>
  safe(() => api.editMessageReplyMarkup({ chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: kb([]) }));
