// Все сообщения в Telegram. Ошибки доставки логируются и не ломают логику.
// Оформление — HTML (parse_mode: 'HTML'), всё пользовательское экранируется esc().
import { api } from 'sdk';
import { ADMIN_IDS, BOT_USERNAME, OFFER_TIMEOUT_SEC, RECEIPT_TIMEOUT_MIN } from './config.js';
import { formatAmount, formatPhone } from './normalize.js';

let cachedUsername = BOT_USERNAME || null;
export async function botUsername() {
  if (cachedUsername) return cachedUsername;
  try {
    const me = await api.getMe();
    if (me && typeof me === 'object' && me.username) cachedUsername = me.username;
  } catch (e) { console.error('getMe failed', e?.message || e); }
  return cachedUsername;
}

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const b = (s) => `<b>${esc(s)}</b>`;
export const code = (s) => `<code>${esc(s)}</code>`;
export const kb = (rows) => ({ inline_keyboard: rows.filter((r) => r && r.length) });
export const btn = (text, data) => ({ text, callback_data: data });
export const urlBtn = (text, url) => ({ text, url });

const mask = (p) => `•••${p.slice(-4)}`;
const HTML = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
export const rub = (kop) => `${formatAmount(kop)} ₽`;
const phoneCopy = (p10) => code(`+7${p10}`);

/** Сумма в USDT по курсу (строка RUB за 1 USDT), для справки. */
export function usdt(kop, rate) {
  const r = Number(String(rate || '').replace(',', '.'));
  if (!(r > 0)) return null;
  return (kop / 100 / r).toFixed(2);
}

const hhmm = (unix) => {
  const d = new Date(unix * 1000);
  // Время показываем по Москве (UTC+3): большинство команд работают по нему
  const m = new Date(d.getTime() + 3 * 3600 * 1000);
  return `${String(m.getUTCHours()).padStart(2, '0')}:${String(m.getUTCMinutes()).padStart(2, '0')} МСК`;
};

async function safe(fn) {
  try { return await fn(); } catch (e) { console.error('telegram call failed', e?.description || e?.message || e); return null; }
}

// Раньше в личке висела постоянная клавиатура «☰ Меню / 🪪 Профиль». Теперь всё в кнопках
// под сообщениями, а любое сообщение в личку без своих кнопок заодно убирает старую клавиатуру
// (у пользователя её не видно, повторная отправка ничего не меняет).
const REMOVE_KEYBOARD = { remove_keyboard: true };

export async function send(chatId, text, extra = {}) {
  if (chatId > 0 && extra.reply_markup === undefined) extra = { ...extra, reply_markup: REMOVE_KEYBOARD };
  const m = await safe(() => api.sendMessage({ chat_id: chatId, text, ...extra }));
  return m?.message_id ?? null;
}

/** Сообщение с HTML-разметкой. */
export const html = (chatId, text, extra = {}) => send(chatId, text, { ...HTML, ...extra });

/** Заменить текст и кнопки сообщения (экраны меню). */
export async function edit(chatId, messageId, text, markup) {
  try {
    await api.editMessageText({ chat_id: chatId, message_id: messageId, text, ...HTML, reply_markup: markup || kb([]) });
    return true;
  } catch (e) {
    const d = String(e?.description || e?.message || '');
    if (d.includes('not modified')) return true;
    console.error('telegram edit failed', d);
    return false;
  }
}

export const toClient = (tgId, text) => html(tgId, text);
export const toChat = (chatId, text) => html(chatId, text);
export async function toAdmins(text, extra) { for (const a of ADMIN_IDS) await html(a, text, extra); }

// ---------- заявка в чате обменника ----------

export const payeeLine = (name, inn) => `${esc(name)}${inn ? ` · ИНН ${code(inn)}` : ''}`;

export function offerText(order, ex, bank = null, hasAccounts = true) {
  const u = usdt(order.amount, ex.rate);
  return [
    `🆕 ${b(`Новая заявка №${order.id}`)}`,
    '',
    `💰 Сумма: ${b(rub(order.amount))}`,
    bank ? `🏦 Клиент платит из: ${b(bank.name)}` : null,
    `📈 Курс: ${esc(ex.rate)} ₽/USDT${u ? ` · ≈ ${b(u + ' USDT')}` : ''}`,
    `⏳ Через ${Math.round(OFFER_TIMEOUT_SEC / 60)} мин уйдёт следующему обменнику`,
    '',
    hasAccounts ? '👇 Выберите счёт или введите реквизиты вручную:' : '👇 Введите реквизиты для приёма оплаты:',
  ].filter((x) => x !== null).join('\n');
}

export async function offer(order, ex, accounts, bank = null) {
  const rows = accounts.map((a) => [btn(`💳 ${a.bank_name} ${mask(a.phone10)} · ${short(a.payee_name)}`, `tk:${order.id}:${a.id}`)]);
  const name = await botUsername();
  const manualRow = [btn('✍️ Ввести реквизиты', `tkm:${order.id}`)];
  if (name) manualRow.push(urlBtn('📩 Ввести в личке', `https://t.me/${name}?start=req_${order.id}`));
  rows.push(manualRow);
  return html(ex.chat_id, offerText(order, ex, bank, accounts.length > 0), { reply_markup: kb(rows) });
}

const short = (s) => (String(s).length > 24 ? String(s).slice(0, 23) + '…' : String(s));

export async function closeOffer(offer, text) {
  if (!offer.message_id) return;
  await edit(offer.chat_id, offer.message_id, text);
}

export const passedText = (order, why) => `⏭ ${b(`Заявка №${order.id}`)} · ${esc(rub(order.amount))}\n${esc(why)}`;

export function takenText(order, acc, who) {
  const u = usdt(order.amount, order.rate);
  return [
    `✅ ${b(`Заявка №${order.id} взята`)}`,
    '',
    `💰 ${b(rub(order.amount))} · курс ${esc(order.rate)}${u ? ` · ≈ ${esc(u)} USDT` : ''}`,
    `💳 ${esc(acc.bank_name)}, ${esc(formatPhone(acc.phone10))}`,
    `🏢 ${payeeLine(acc.payee_name, acc.payee_inn)}`,
    who ? `👤 Взял: ${esc(who)}` : null,
    '',
    `⏳ Ждём чек от клиента (до ${RECEIPT_TIMEOUT_MIN} мин). Чек придёт сюда.`,
  ].filter((x) => x !== null).join('\n');
}

export function takenManualText(order, reqText, who) {
  const u = usdt(order.amount, order.rate);
  return [
    `✅ ${b(`Заявка №${order.id} взята`)}`,
    '',
    `💰 ${b(rub(order.amount))} · курс ${esc(order.rate)}${u ? ` · ≈ ${esc(u)} USDT` : ''}`,
    `💳 Реквизиты:\n${esc(reqText)}`,
    who ? `👤 Взял: ${esc(who)}` : null,
    '',
    `⏳ Ждём чек от клиента (до ${RECEIPT_TIMEOUT_MIN} мин). Чек придёт сюда.`,
  ].filter((x) => x !== null).join('\n');
}

export const promptManualRequisites = (chatId, orderId, tgId, who, replyToId = null) =>
  html(
    chatId,
    `✍️ <a href="tg://user?id=${Number(tgId)}">${esc(who || 'Сотрудник')}</a>, ответьте на это сообщение и пришлите реквизиты по ${b(`заявке №${orderId}`)} (карта, СБП, банк, получатель — любым текстом).`,
    {
      ...(replyToId ? { reply_parameters: { message_id: replyToId, allow_sending_without_reply: true } } : {}),
      reply_markup: { force_reply: true, selective: true },
    },
  );

// ---------- клиенту ----------

export const requisites = (tgId, order, acc) =>
  html(tgId, [
    `💳 ${b(`Заявка №${order.id} · ${formatAmount(order.amount).replace(/,00$/, '')} ₽`)}`,
    '',
    `${esc(acc.bank_name)}, СБП: ${phoneCopy(acc.phone10)}`,
    `Получатель: ${b(acc.payee_name)}`,
    '',
    `Платите, только если банк показывает этого получателя. Потом пришлите сюда чек (PDF или скрин) в течение ${RECEIPT_TIMEOUT_MIN} мин.`,
  ].join('\n'));

export const manualRequisites = (tgId, order, reqText) =>
  html(tgId, [
    `💳 ${b(`Заявка №${order.id} · ${formatAmount(order.amount).replace(/,00$/, '')} ₽`)}`,
    '',
    esc(reqText),
    '',
    `После оплаты пришлите сюда чек (PDF или скрин) в течение ${RECEIPT_TIMEOUT_MIN} мин.`,
  ].join('\n'));

// ---------- чек: ручная проверка командой ----------

/**
 * Подпись к чеку в чате обменника. d — детали заявки (orderDetails),
 * notes — предупреждения (повторный файл, подсказка разбора),
 * verdict — строка с итогом после нажатия кнопки.
 */
export function receiptCaption(d, notes = [], verdict = null) {
  const o = d.order;
  const reqLines = o.issued_text
    ? [`💳 Реквизиты:\n${esc(o.issued_text)}`]
    : [
        `💳 На счёт: ${esc(d.bankName)}, ${o.issued_phone10 ? esc(formatPhone(o.issued_phone10)) : '—'}`,
        `🏢 Получатель: ${payeeLine(d.payeeName, d.payeeInn)}`,
      ];
  return [
    `🧾 ${b(`Чек по заявке №${o.id}`)}`,
    '',
    `💰 Должно поступить: ${b(rub(o.amount))}`,
    ...reqLines,
    // Кто из клиентов прислал чек, видит только сотрудник сети (adminReview, карточка выплаты).
    `🕒 Реквизиты выданы в ${hhmm(o.issued_at)}`,
    ...(notes.length ? ['', ...notes.map(esc)] : []),
    '',
    verdict ?? '🔎 Проверьте поступление в своём банке и нажмите кнопку.',
  ].join('\n');
}

export const receiptButtons = (orderId) =>
  kb([[btn('✅ Деньги поступили', `cf:${orderId}:1`), btn('❌ Не поступили', `cf:${orderId}:0`)]]);

/** Отправить файл чека с подписью: PDF/изображение-документ или фото. */
export function sendReceipt(chatId, file, caption, markup) {
  const base = { chat_id: chatId, caption, ...HTML, reply_markup: markup };
  return safe(() => (file.kind === 'photo'
    ? api.sendPhoto({ ...base, photo: file.fileId })
    : api.sendDocument({ ...base, document: file.fileId })));
}

export const teamReceipt = (chatId, d, file, notes) =>
  sendReceipt(chatId, file, receiptCaption(d, notes), receiptButtons(d.order.id));

export const setCaption = (msg, caption, markup) =>
  safe(() => api.editMessageCaption({ chat_id: msg.chat.id, message_id: msg.message_id, caption, ...HTML, reply_markup: markup || kb([]) }));

export async function adminReview(d, file, reason) {
  const o = d.order;
  const markup = kb([[btn('✅ Принять', `rv:${o.id}:1`), btn('⛔ Отклонить', `rv:${o.id}:0`)]]);
  const reqLines = o.issued_text
    ? [`💳 Реквизиты:\n${esc(o.issued_text)}`]
    : [
        `💳 ${esc(d.bankName)}, ${o.issued_phone10 ? esc(formatPhone(o.issued_phone10)) : '—'}`,
        `🏢 ${payeeLine(d.payeeName, d.payeeInn)}`,
      ];
  const caption = [
    `🛑 ${b(`Заявка №${o.id} на проверке`)}`,
    '',
    `Причина: ${esc(reason)}`,
    `💰 ${b(rub(o.amount))} · обменник ${esc(d.exchangerName)}`,
    ...reqLines,
    `👤 Клиент: ${esc(d.clientName)}`,
  ].join('\n');
  for (const a of ADMIN_IDS) {
    if (file) await sendReceipt(a, file, caption, markup);
    else await html(a, caption, { reply_markup: markup });
  }
}

export const answer = (cb, text, alert = false) =>
  safe(() => api.answerCallbackQuery({ callback_query_id: cb.id, text, show_alert: alert }));

export const dropButtons = (msg) =>
  safe(() => api.editMessageReplyMarkup({ chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: kb([]) }));

/** «29.11.2026 20:53 МСК» */
export const dateTime = (unix) => {
  if (!unix) return '—';
  const m = new Date(unix * 1000 + 3 * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(m.getUTCDate())}.${p2(m.getUTCMonth() + 1)}.${m.getUTCFullYear()} ${p2(m.getUTCHours())}:${p2(m.getUTCMinutes())} МСК`;
};

export { hhmm };
