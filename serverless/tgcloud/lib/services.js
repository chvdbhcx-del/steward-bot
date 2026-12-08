// Бизнес-логика этапа 1 (ТЗ v2). Всё общение с Telegram — через ui.js.

import { q, insert, update, byId, audit, now } from './store.js';
import { S } from './status.js';
import { normName, formatPhone, payeeKind } from './normalize.js';
import { checkPdf, hasAmount, findSbpOperationId, sha256hex } from './receipt.js';
import { extractText } from './pdf.js';
import * as ui from './ui.js';
import { allBanks } from './banks.js';
import { OFFER_TIMEOUT_SEC, RECEIPT_TIMEOUT_MIN, AMOUNT_TOLERANCE_KOP, RECEIPT_AUTO_HINT, INVITE_TTL_HOURS, PENDING_ROLE_TTL_HOURS, isAdmin } from './config.js';

export class UserError extends Error {}

// ---------- справочники ----------

export async function findBank(raw) {
  const key = normName(raw);
  for (const b of await allBanks()) {
    const names = [b.name, ...JSON.parse(b.synonyms || '[]')];
    if (names.some((n) => normName(n) === key)) return b;
  }
  return null;
}

export const bankNames = (b) => [b.name, ...JSON.parse(b.synonyms || '[]')];

export async function setRate(ex, rate, actor) {
  await update('exchangers', ex.id, { rate });
  await insert('rate_history', { exchanger_id: ex.id, rate, changed_by: actor, changed_at: now() });
  await audit(actor, 'rate_changed', 'exchanger', ex.id, { old: ex.rate, new: rate });
}

export async function memberRole(exchangerId, tgId) {
  const m = await q.get('SELECT role FROM team_members WHERE exchanger_id = :e AND tg_id = :t', { ':e': exchangerId, ':t': tgId });
  return m?.role ?? null;
}

export const leadExchangers = (tgId) =>
  q.all(
    'SELECT e.* FROM exchangers e JOIN team_members m ON m.exchanger_id = e.id WHERE m.tg_id = :t AND e.deleted_at IS NULL',
    { ':t': tgId },
  );

// ---------- счета: механизм руководителя команды ----------

async function checkLead(payee, tgId) {
  if (isAdmin(tgId)) return;
  if (!(await memberRole(payee.exchanger_id, tgId))) {
    throw new UserError('Править счета может только сотрудник этой команды.');
  }
}

export async function addAccount(payee, p10, bank, actor, { byAdmin = false } = {}) {
  if (!byAdmin) await checkLead(payee, actor);
  if (!payee.active) throw new UserError('Получатель отключён. Включить его может сотрудник сети.');
  const id = await insert('accounts', { payee_id: payee.id, phone10: p10, bank_id: bank.id, status: 'active', updated_at: now() });
  await audit(actor, 'account_added', 'account', id, { payee_id: payee.id, phone: p10, bank: bank.name });
  return id;
}

export async function editAccount(acc, p10, bank, actor) {
  await checkLead(await byId('payees', acc.payee_id), actor);
  if (acc.status === 'suspended') throw new UserError('Счёт приостановлен. Возобновить его может только сотрудник сети.');
  await update('accounts', acc.id, { phone10: p10, bank_id: bank.id, updated_at: now() });
  await audit(actor, 'account_edited', 'account', acc.id, { old: { phone: acc.phone10, bank_id: acc.bank_id }, new: { phone: p10, bank_id: bank.id } });
}

/** Приостановить счёт или снять приостановку — только сотрудник сети. */
export async function setAccountSuspended(acc, suspended, actor) {
  if (!isAdmin(actor)) throw new UserError('Только для сотрудника сети.');
  await update('accounts', acc.id, { status: suspended ? 'suspended' : 'active', updated_at: now() });
  await audit(actor, suspended ? 'account_suspended' : 'account_resumed', 'account', acc.id);
}

/** Включает получателя сотрудник сети. Выключить может и команда обменника. */
export async function setPayeeActive(payee, active, actor) {
  if (active ? !isAdmin(actor) : !(await canManage(actor, payee.exchanger_id))) {
    throw new UserError(active ? 'Включить получателя может сотрудник сети.' : 'Только для сотрудника этой команды.');
  }
  await update('payees', payee.id, { active: active ? 1 : 0 });
  await audit(actor, active ? 'payee_on' : 'payee_off', 'payee', payee.id);
  if (!active && !isAdmin(actor)) await ui.toAdmins(`⛔ Команда отключила получателя ${ui.b(payee.receipt_name)} (${ui.esc(await personName(actor))}).`);
}

export async function setAccountEnabled(acc, enabled, actor) {
  await checkLead(await byId('payees', acc.payee_id), actor);
  if (acc.status === 'suspended') throw new UserError('Счёт приостановлен. Возобновить его может только сотрудник сети.');
  await update('accounts', acc.id, { status: enabled ? 'active' : 'disabled', updated_at: now() });
  await audit(actor, enabled ? 'account_enabled' : 'account_disabled', 'account', acc.id);
}

// ---------- заявки ----------

async function setStatus(order, status, extra = {}) {
  const times = JSON.parse(order.status_times || '{}');
  times[status] = now();
  await update('orders', order.id, { status, status_times: JSON.stringify(times), ...extra });
  Object.assign(order, { status, status_times: JSON.stringify(times), ...extra });
}

export async function createOrder(client, amount, bankId = null) {
  const t = now();
  const id = await insert('orders', { client_id: client.id, amount, status: S.awaiting, status_times: JSON.stringify({ [S.awaiting]: t }), created_at: t });
  if (bankId) await insert('order_banks', { order_id: id, bank_id: bankId });
  await audit(client.tg_id, 'order_created', 'order', id, { amount, bank_id: bankId });
  const order = await byId('orders', id);
  await routeNext(order);
  return order;
}

// Выдаются только счета получателей, которые проходят проверку ЮЛ/ИП
// (на случай записей, заведённых до появления этой проверки).
const activeAccounts = async (exchangerId, amount, bankId = null) =>
  (await q.all(
    `SELECT a.*, b.name AS bank_name, p.receipt_name AS payee_name, p.inn AS payee_inn
       FROM accounts a JOIN payees p ON p.id = a.payee_id JOIN banks b ON b.id = a.bank_id
      WHERE p.exchanger_id = :e AND p.active = 1 AND a.status = 'active'
        AND (a.max_amount IS NULL OR a.max_amount >= :amt)
        AND (:bk IS NULL OR a.bank_id = :bk)
      ORDER BY a.id`,
    { ':e': exchangerId, ':amt': amount, ':bk': bankId },
  )).filter((a) => !payeeKind(a.payee_name, a.payee_inn).error);

/** Банк клиента по заявке или null (старые заявки без банка). */
export async function orderBank(orderId) {
  const r = await q.get('SELECT bank_id FROM order_banks WHERE order_id = :o', { ':o': orderId });
  return r ? byId('banks', r.bank_id) : null;
}

/** Банки, в которые сейчас можно платить: если есть хотя бы один активный обменник с чатом — все банки справочника. */
export async function availableBanks() {
  const ex = await q.get('SELECT 1 FROM exchangers WHERE active = 1 AND chat_id IS NOT NULL LIMIT 1');
  return ex ? allBanks() : [];
}

/** Отправить заявку следующему по приоритету обменнику, где её ещё не было. */
export async function routeNext(order) {
  const tried = new Set((await q.all('SELECT exchanger_id FROM offers WHERE order_id = :o', { ':o': order.id })).map((r) => r.exchanger_id));
  const exs = await q.all('SELECT * FROM exchangers WHERE active = 1 AND chat_id IS NOT NULL ORDER BY priority, id');
  const bank = await orderBank(order.id);
  for (const ex of exs) {
    if (tried.has(ex.id)) continue;
    const accs = await activeAccounts(ex.id, order.amount, bank?.id ?? null);
    const offerId = await insert('offers', { order_id: order.id, exchanger_id: ex.id, chat_id: ex.chat_id, sent_at: now(), open: 1 });
    const messageId = await ui.offer(order, ex, accs, bank);
    if (messageId) await update('offers', offerId, { message_id: messageId });
    await audit(null, 'order_offered', 'order', order.id, { exchanger_id: ex.id });
    return offerId;
  }
  await setStatus(order, S.noRequisites);
  await audit(null, 'order_no_requisites', 'order', order.id);
  const client = await byId('clients', order.client_id);
  const inBank = bank ? ` в банке ${ui.b(bank.name)}` : '';
  await ui.toClient(client.tg_id, `😔 ${ui.b(`Заявка №${order.id}`)}: сейчас нет свободных реквизитов${inBank}. Попробуйте чуть позже${bank ? ' или укажите другой банк' : ''}.`);
  await ui.toAdmins(`⚠️ ${ui.b(`Заявка №${order.id}`)} на ${ui.esc(ui.rub(order.amount))}${inBank}: ни один обменник не выдал реквизиты.`);
  return null;
}

export const TAKE = { ok: 'ok', notMember: 'not_member', moved: 'moved', taken: 'taken', badAccount: 'bad_account' };
export const TAKE_TEXT = {
  ok: 'Заявка ваша, реквизиты отправлены клиенту.',
  not_member: 'Вы не в команде этого обменника.',
  moved: 'Заявка уже передана другому обменнику.',
  taken: 'Заявку уже взяли.',
  bad_account: 'Этот счёт сейчас недоступен.',
};
export const MAX_MANUAL_REQUISITES_LEN = 500;

async function checkOfferForMember(orderId, chatId, tgId) {
  const offer = await q.get('SELECT * FROM offers WHERE order_id = :o AND chat_id = :c ORDER BY id DESC', { ':o': orderId, ':c': chatId });
  if (!offer) return { err: TAKE.moved };
  if (!(await memberRole(offer.exchanger_id, tgId))) return { err: TAKE.notMember };
  if (!offer.open) {
    const o = await byId('orders', orderId);
    return { err: o?.status === S.awaiting ? TAKE.moved : TAKE.taken };
  }
  return { offer };
}

async function commitTake(offer, tgId, fields, { offerText, sendClient, auditData }) {
  const orderId = offer.order_id;
  const ex = await byId('exchangers', offer.exchanger_id);
  const order0 = await byId('orders', orderId);
  const t = now();
  const times = JSON.parse(order0.status_times || '{}');
  times[S.issued] = t;
  // Атомарно: заявку получает только первый нажавший / ответивший
  const res = await q.run(
    `UPDATE orders SET status = :s, exchanger_id = :e, account_id = :a, support_tg_id = :u, rate = :r,
            issued_phone10 = :ph, issued_bank_id = :b, issued_payee_id = :p, issued_text = :it,
            issued_at = :t, status_times = :st
      WHERE id = :o AND status = :aw`,
    {
      ':s': S.issued, ':e': ex.id, ':a': fields.accountId ?? null, ':u': tgId, ':r': ex.rate,
      ':ph': fields.phone10 ?? null, ':b': fields.bankId ?? null, ':p': fields.payeeId ?? null,
      ':it': fields.issuedText ?? null, ':t': t, ':st': JSON.stringify(times), ':o': orderId, ':aw': S.awaiting,
    },
  );
  if (res.rowsAffected !== 1) return TAKE.taken;
  const order = await byId('orders', orderId);

  for (const o of await q.all('SELECT * FROM offers WHERE order_id = :o AND open = 1', { ':o': orderId })) {
    await update('offers', o.id, { open: 0 });
    if (o.id !== offer.id) await ui.closeOffer(o, ui.passedText(order, 'Заявку взял другой обменник.'));
  }
  await q.run('UPDATE req_prompts SET open = 0 WHERE order_id = :o AND open = 1', { ':o': orderId });
  await ui.closeOffer(offer, offerText(order));
  await audit(tgId, 'order_taken', 'order', orderId, { exchanger_id: ex.id, rate: ex.rate, ...auditData });
  const client = await byId('clients', order.client_id);
  await sendClient(client, order);
  return TAKE.ok;
}

export async function takeOrder(orderId, accountId, tgId, chatId, who = null) {
  const chk = await checkOfferForMember(orderId, chatId, tgId);
  if (chk.err) return chk.err;
  const { offer } = chk;
  const acc = await q.get(
    `SELECT a.*, b.name AS bank_name, p.receipt_name AS payee_name, p.inn AS payee_inn, p.exchanger_id
       FROM accounts a JOIN payees p ON p.id = a.payee_id JOIN banks b ON b.id = a.bank_id WHERE a.id = :a`,
    { ':a': accountId },
  );
  if (!acc || acc.exchanger_id !== offer.exchanger_id || acc.status !== 'active') return TAKE.badAccount;
  const want = await orderBank(orderId);
  if (want && acc.bank_id !== want.id) return TAKE.badAccount;
  return commitTake(
    offer,
    tgId,
    { accountId: acc.id, phone10: acc.phone10, bankId: acc.bank_id, payeeId: acc.payee_id },
    {
      offerText: (order) => ui.takenText(order, acc, who),
      sendClient: (client, order) => ui.requisites(client.tg_id, order, acc),
      auditData: { account_id: acc.id },
    },
  );
}

/** Выдать клиенту произвольные реквизиты, введённые командой вручную. */
export async function takeOrderManual(orderId, rawText, tgId, chatId, who = null) {
  const reqText = String(rawText ?? '').trim();
  if (!reqText || reqText.length > MAX_MANUAL_REQUISITES_LEN) return TAKE.badAccount;
  const chk = await checkOfferForMember(orderId, chatId, tgId);
  if (chk.err) return chk.err;
  return commitTake(
    chk.offer,
    tgId,
    { issuedText: reqText },
    {
      offerText: (order) => ui.takenManualText(order, reqText, who),
      sendClient: (client, order) => ui.manualRequisites(client.tg_id, order, reqText),
      auditData: { manual: true },
    },
  );
}

/** Кнопка «Ввести реквизиты» в чате команды: просит ответить на сообщение бота. */
export async function promptManualRequisites(orderId, tgId, chatId, who = null) {
  const chk = await checkOfferForMember(orderId, chatId, tgId);
  if (chk.err) return { text: TAKE_TEXT[chk.err], alert: true };
  const { offer } = chk;
  const msgId = await ui.promptManualRequisites(chatId, orderId, tgId, who, offer.message_id);
  if (msgId) {
    await insert('req_prompts', {
      chat_id: chatId,
      message_id: msgId,
      order_id: orderId,
      exchanger_id: offer.exchanger_id,
      tg_id: tgId,
      open: 1,
      created_at: now(),
    });
  }
  return { text: 'Ответьте на сообщение бота в чате и пришлите реквизиты.', alert: false };
}

/** Обработка ответа (Reply) сотрудника команды на запрос ввода реквизитов в чате. */
export async function handleGroupRequisitesReply(msg, ex) {
  const replyId = msg.reply_to_message?.message_id;
  if (!replyId) return false;
  const prompt = await q.get(
    'SELECT * FROM req_prompts WHERE chat_id = :c AND message_id = :m ORDER BY id DESC',
    { ':c': msg.chat.id, ':m': replyId },
  );
  if (!prompt) return false;

  const replyOpts = { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } };
  if (!(await memberRole(ex.id, msg.from.id))) {
    await ui.html(msg.chat.id, `⛔ ${TAKE_TEXT.not_member}`, replyOpts);
    return true;
  }
  if (!prompt.open) {
    const o = await byId('orders', prompt.order_id);
    const reason = o?.status === S.awaiting ? TAKE_TEXT.moved : TAKE_TEXT.taken;
    await ui.html(msg.chat.id, `⚠️ ${reason}`, replyOpts);
    return true;
  }

  const text = String(msg.text || '').trim();
  if (!text) {
    await ui.html(msg.chat.id, '⚠️ Пришлите реквизиты текстом в ответ на сообщение бота.', replyOpts);
    return true;
  }
  if (text.length > MAX_MANUAL_REQUISITES_LEN) {
    await ui.html(msg.chat.id, `⚠️ Реквизиты слишком длинные (максимум ${MAX_MANUAL_REQUISITES_LEN} символов). Пришлите короче.`, replyOpts);
    return true;
  }

  const who = displayName(msg.from);
  const r = await takeOrderManual(prompt.order_id, text, msg.from.id, msg.chat.id, who);
  if (r === TAKE.ok) {
    await ui.edit(msg.chat.id, prompt.message_id, `✅ Реквизиты по ${ui.b(`заявке №${prompt.order_id}`)} отправлены клиенту (${ui.esc(who)}).`);
  } else {
    await q.run('UPDATE req_prompts SET open = 0 WHERE id = :id', { ':id': prompt.id });
    await ui.html(msg.chat.id, `⚠️ ${TAKE_TEXT[r] || 'Не удалось выдать реквизиты.'}`, replyOpts);
  }
  return true;
}

/**
 * Таймеры. В Telegram Serverless нет фоновых задач, поэтому tick() вызывается
 * в начале обработки каждого входящего обновления.
 */
export async function tick(t = now()) {
  const stale = await q.all('SELECT * FROM offers WHERE open = 1 AND sent_at <= :t', { ':t': t - OFFER_TIMEOUT_SEC });
  for (const offer of stale) {
    // Закрываем атомарно, чтобы два параллельных обновления не передали заявку дважды
    const r = await q.run('UPDATE offers SET open = 0 WHERE id = :id AND open = 1', { ':id': offer.id });
    if (r.rowsAffected !== 1) continue;
    await q.run('UPDATE req_prompts SET open = 0 WHERE order_id = :o AND exchanger_id = :e AND open = 1', { ':o': offer.order_id, ':e': offer.exchanger_id });
    const order = await byId('orders', offer.order_id);
    if (order.status !== S.awaiting) continue;
    await ui.closeOffer(offer, ui.passedText(order, 'Никто не взял вовремя, заявка передана дальше.'));
    await audit(null, 'offer_timeout', 'order', order.id, { exchanger_id: offer.exchanger_id });
    await routeNext(order);
  }
  const overdue = await q.all('SELECT * FROM orders WHERE status = :s AND issued_at <= :t', { ':s': S.issued, ':t': t - RECEIPT_TIMEOUT_MIN * 60 });
  for (const order of overdue) {
    await setStatus(order, S.expired);
    await audit(null, 'order_expired', 'order', order.id);
    const client = await byId('clients', order.client_id);
    await ui.toClient(client.tg_id, `⌛ ${ui.b(`Заявка №${order.id}`)} просрочена: чек не пришёл за ${RECEIPT_TIMEOUT_MIN} мин. Если вы уже оплатили, напишите сюда — сотрудник разберётся.`);
    const ex = await byId('exchangers', order.exchanger_id);
    if (ex?.chat_id) await ui.toChat(ex.chat_id, `⌛ ${ui.b(`Заявка №${order.id}`)} на ${ui.esc(ui.rub(order.amount))} просрочена: клиент не прислал чек.`);
  }
}

// ---------- чеки: ручная проверка командой обменника ----------

export const latestOpenOrder = (client) =>
  q.get('SELECT * FROM orders WHERE client_id = :c AND status = :s ORDER BY id DESC', { ':c': client.id, ':s': S.issued });

/** Всё, что нужно показать по заявке: банк, получатель, клиент, обменник. */
export async function orderDetails(order) {
  const bank = order.issued_bank_id ? await byId('banks', order.issued_bank_id) : null;
  const payee = order.issued_payee_id ? await byId('payees', order.issued_payee_id) : null;
  const client = await byId('clients', order.client_id);
  const ex = order.exchanger_id ? await byId('exchangers', order.exchanger_id) : null;
  return {
    order,
    bank,
    bankName: bank?.name ?? '—',
    payeeName: payee?.receipt_name ?? '—',
    payeeInn: payee?.inn ?? null,
    client,
    clientName: client ? `${client.name} (ID ${client.tg_id})` : '—',
    exchanger: ex,
    exchangerName: ex?.name ?? '—',
  };
}

/** Подсказка автоматического разбора PDF (по умолчанию выключена). */
function autoHint(bytes, d) {
  if (d.order.issued_text) {
    const text = extractText(bytes);
    if (!text || text.trim().length < 20) {
      return { text: '', checks: { readable: false, ok: false, problems: ['в PDF нет текстового слоя'], sbpOperationId: null }, note: '🤖 Подсказка: в PDF нет текста, разбор невозможен.' };
    }
    const amountOk = hasAmount(text, d.order.amount, AMOUNT_TOLERANCE_KOP);
    const sbpOperationId = findSbpOperationId(text);
    return {
      text,
      checks: { readable: true, ok: amountOk, amount: amountOk, sbpOperationId, problems: amountOk ? [] : ['сумма не найдена'] },
      note: amountOk ? '🤖 Подсказка: сумма в PDF найдена.' : '🤖 Подсказка: сумма не найдена.',
    };
  }
  const r = checkPdf(bytes, {
    amount: d.order.amount,
    phone10: d.order.issued_phone10,
    bankNames: d.bank ? bankNames(d.bank) : [],
    payeeName: d.payeeName,
    toleranceKop: AMOUNT_TOLERANCE_KOP,
  });
  const { text, ...checks } = r;
  const note = !checks.readable
    ? '🤖 Подсказка: в PDF нет текста, разбор невозможен.'
    : checks.ok
      ? '🤖 Подсказка: сумма, телефон, банк и получатель в PDF найдены.'
      : `🤖 Подсказка: ${checks.problems.join('; ')}.`;
  return { text, checks, note };
}

/**
 * Клиент прислал чек (PDF, картинку-документ или фото). Бот только пересылает
 * его команде обменника с данными заявки. Поступление денег проверяет команда
 * в своём банке и жмёт кнопку.
 * file: { fileId, kind: 'document' | 'photo', uniqueId?, isPdf? }
 */
export async function handleReceipt(order, file, bytes) {
  const digest = bytes ? await sha256hex(bytes) : `uid:${file.uniqueId || file.fileId}`;
  const d = await orderDetails(order);
  const notes = [];
  const checks = { kind: file.kind, manual: true };

  let dup = await q.get('SELECT order_id FROM receipts WHERE sha256 = :h', { ':h': digest });
  let text = '';
  let sbp = null;
  if (RECEIPT_AUTO_HINT && bytes && file.isPdf) {
    const h = autoHint(bytes, d);
    text = h.text;
    sbp = h.checks.sbpOperationId || null;
    checks.hint = h.checks;
    notes.push(h.note);
    if (!dup && sbp) dup = await q.get('SELECT order_id FROM receipts WHERE sbp_operation_id = :s', { ':s': sbp });
  }
  if (dup) {
    checks.duplicateOf = dup.order_id;
    notes.unshift(`⚠️ Этот чек уже присылали по заявке №${dup.order_id}.`);
  }

  const rid = await insert('receipts', { order_id: order.id, file_id: file.fileId, sha256: digest, sbp_operation_id: sbp, text, checks: JSON.stringify(checks), created_at: now() });
  await setStatus(order, S.receiptReceived);
  await audit(null, 'receipt_received', 'order', order.id, { receipt_id: rid, checks });

  await ui.teamReceipt(d.exchanger.chat_id, d, file, notes);
  if (dup) await ui.toAdmins(`⚠️ По заявке №${order.id} прислали чек, который уже был по заявке №${dup.order_id}. Решение за командой «${ui.esc(d.exchangerName)}».`);
  await ui.toClient(d.client.tg_id, '📨 Чек получен. Ждём, когда обменник подтвердит оплату.');
  return checks;
}

export const lastReceipt = (orderId) => q.get('SELECT * FROM receipts WHERE order_id = :o ORDER BY id DESC', { ':o': orderId });

export function receiptFile(r) {
  if (!r) return null;
  const c = JSON.parse(r.checks || '{}');
  return { fileId: r.file_id, kind: c.kind === 'photo' ? 'photo' : 'document' };
}

const WAITING_TEAM = [S.receiptReceived, S.receiptMatched];

/** Команда нажала «Деньги поступили» (received=true) или «Не поступили». */
export async function teamConfirm(order, tgId, received) {
  if (!WAITING_TEAM.includes(order.status)) return 'Заявка уже не ждёт подтверждения.';
  if (!(await memberRole(order.exchanger_id, tgId))) return 'Вы не в команде этого обменника.';
  const client = await byId('clients', order.client_id);
  const r = await lastReceipt(order.id);
  if (r) await update('receipts', r.id, { decision: received ? 'team_received' : 'team_not_received', decided_by: tgId });
  if (received) {
    await setStatus(order, S.accepted);
    await audit(tgId, 'payment_confirmed', 'order', order.id);
    await ui.toClient(client.tg_id, await acceptedText(order, client));
    await payoutDue(order);
  } else {
    await setStatus(order, S.adminReview);
    await audit(tgId, 'payment_not_received', 'order', order.id);
    const d = await orderDetails(order);
    await ui.adminReview(d, receiptFile(r), 'команда обменника не видит поступления');
    await ui.toClient(client.tg_id, '🔎 Обменник пока не видит оплату. Сотрудник сети проверит и напишет вам.');
  }
  return null;
}

export async function adminDecide(order, adminId, accept) {
  if (order.status !== S.adminReview) return 'Заявка уже не на проверке.';
  const client = await byId('clients', order.client_id);
  const r = await lastReceipt(order.id);
  if (r) await update('receipts', r.id, { decision: accept ? 'accept' : 'reject', decided_by: adminId });
  const ex = await byId('exchangers', order.exchanger_id);
  if (accept) {
    await setStatus(order, S.accepted);
    if (ex?.chat_id) await ui.toChat(ex.chat_id, `✅ Сотрудник сети принял чек по ${ui.b(`заявке №${order.id}`)}.`);
    await ui.toClient(client.tg_id, await acceptedText(order, client));
    await payoutDue(order);
  } else {
    await setStatus(order, S.rejected);
    if (ex?.chat_id) await ui.toChat(ex.chat_id, `⛔ Сотрудник сети отклонил ${ui.b(`заявку №${order.id}`)}.`);
    await ui.toClient(client.tg_id, `⛔ ${ui.b(`Заявка №${order.id} отклонена`)} сотрудником сети.`);
  }
  await audit(adminId, accept ? 'admin_accept' : 'admin_reject', 'order', order.id);
  return null;
}

// ---------- люди и команды ----------

export const displayName = (from) =>
  [from.first_name, from.last_name].filter(Boolean).join(' ') || (from.username ? '@' + from.username : String(from.id));

/** Запомнить имя пользователя Telegram для списков. */
export async function rememberPerson(from) {
  if (!from?.id || from.is_bot) return;
  await q.run(
    `INSERT INTO people (tg_id, name, username, seen_at) VALUES (:t, :n, :u, :s)
     ON CONFLICT(tg_id) DO UPDATE SET name = excluded.name, username = excluded.username, seen_at = excluded.seen_at`,
    { ':t': from.id, ':n': displayName(from), ':u': from.username || null, ':s': now() },
  );
}

export async function personName(tgId) {
  const p = await q.get('SELECT * FROM people WHERE tg_id = :t', { ':t': tgId });
  if (!p) return `ID ${tgId}`;
  return p.username ? `${p.name} (@${p.username})` : p.name;
}

/**
 * В команде одна роль — «сотрудник команды»: принимает заявки, проверяет чеки,
 * меняет курс и счета, приглашает и удаляет коллег. Старые значения
 * lead/support в базе означают то же самое.
 */
export const MEMBER = 'member';
export const ROLE = { member: 'сотрудник команды', lead: 'сотрудник команды', support: 'сотрудник команды' };

export const teamOf = (exchangerId) =>
  q.all("SELECT * FROM team_members WHERE exchanger_id = :e ORDER BY id", { ':e': exchangerId });

export const memberExchangers = (tgId) =>
  q.all('SELECT e.*, m.role AS my_role FROM exchangers e JOIN team_members m ON m.exchanger_id = e.id WHERE m.tg_id = :t AND e.deleted_at IS NULL ORDER BY e.priority, e.id', { ':t': tgId });

/** Сотрудник сети — всё; руководитель команды — свой обменник. */
export async function canManage(tgId, exchangerId) {
  return isAdmin(tgId) || !!(await memberRole(exchangerId, tgId));
}

export async function setMember(exchangerId, tgId, role, actor) {
  await q.run('DELETE FROM team_members WHERE exchanger_id = :e AND tg_id = :t', { ':e': exchangerId, ':t': tgId });
  await insert('team_members', { exchanger_id: exchangerId, tg_id: tgId, role });
  // Участник команды не может быть клиентом
  await q.run('UPDATE clients SET active = 0 WHERE tg_id = :t', { ':t': tgId });
  await audit(actor, 'member_set', 'exchanger', exchangerId, { tg_id: tgId, role });
}

export async function removeMember(member, actor) {
  if (!isAdmin(actor)) {
    if (!(await memberRole(member.exchanger_id, actor))) throw new UserError('Удалять сотрудников может только сотрудник этой команды.');
    if (member.tg_id === actor) throw new UserError('Себя удалить нельзя. Попросите коллегу или сотрудника сети.');
  }
  await q.run('DELETE FROM team_members WHERE id = :id', { ':id': member.id });
  await audit(actor, 'member_removed', 'exchanger', member.exchanger_id, { tg_id: member.tg_id, role: member.role });
}

function randomCode() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((x) => alphabet[x % alphabet.length]).join('');
}

/** Одноразовое приглашение. Руководитель приглашает саппортов, сотрудник сети — всех. */
export async function createInvite(exchangerId, role = MEMBER, actor) {
  role = MEMBER;
  if (!isAdmin(actor) && !(await memberRole(exchangerId, actor))) throw new UserError('Приглашать может только сотрудник этой команды.');
  const t = now();
  const code = randomCode();
  await insert('invites', { code, exchanger_id: exchangerId, role, created_by: actor, created_at: t, expires_at: t + INVITE_TTL_HOURS * 3600 });
  await audit(actor, 'invite_created', 'exchanger', exchangerId, { role });
  return code;
}

/** Принять приглашение. Возвращает { ex, role } или бросает UserError. */
export async function acceptInvite(code, from) {
  const inv = await q.get('SELECT * FROM invites WHERE code = :c', { ':c': String(code || '').trim().toLowerCase() });
  if (!inv) throw new UserError('Приглашение не найдено. Попросите новую ссылку.');
  if (inv.used_by) throw new UserError('Это приглашение уже использовано. Попросите новую ссылку.');
  if (inv.expires_at < now()) throw new UserError('Срок приглашения истёк. Попросите новую ссылку.');
  const ex = await byId('exchangers', inv.exchanger_id);
  if (!ex || ex.deleted_at) throw new UserError('Обменник больше не существует.');
  const busy = await q.get(
    `SELECT o.id FROM orders o JOIN clients c ON c.id = o.client_id
      WHERE c.tg_id = :t AND o.status IN (:a, :b, :c)`,
    { ':t': from.id, ':a': S.awaiting, ':b': S.issued, ':c': S.receiptReceived },
  );
  if (busy) throw new UserError(`Сначала завершите свою заявку №${busy.id}.`);
  const r = await q.run('UPDATE invites SET used_by = :u, used_at = :t WHERE id = :id AND used_by IS NULL', { ':u': from.id, ':t': now(), ':id': inv.id });
  if (r.rowsAffected !== 1) throw new UserError('Это приглашение уже использовано.');
  await rememberPerson(from);
  await setMember(ex.id, from.id, inv.role, from.id);
  await audit(from.id, 'invite_accepted', 'exchanger', ex.id, { role: inv.role, invited_by: inv.created_by });
  const who = ui.esc(await personName(from.id));
  const text = `👋 ${ui.b(who)} теперь в команде «${ui.esc(ex.name)}» (${ROLE[inv.role]}).`;
  if (ex.chat_id) await ui.toChat(ex.chat_id, text);
  await ui.toAdmins(text);
  if (inv.created_by && !isAdmin(inv.created_by)) await ui.html(inv.created_by, text);
  return { ex, role: inv.role };
}

// ---------- роль по Telegram ID или @username ----------

/** «@Ivan_Petrov», «ivan_petrov», «t.me/ivan_petrov» → «ivan_petrov»; иначе null. */
export function normUsername(raw) {
  const s = String(raw || '').trim().replace(/^(https?:\/\/)?t\.me\//i, '');
  const m = /^@?([a-z][a-z0-9_]{3,31})$/i.exec(s);
  return m ? m[1].toLowerCase() : null;
}

async function checkGrant(exchangerId, actor) {
  if (isAdmin(actor)) return;
  if (!(await memberRole(exchangerId, actor))) throw new UserError('Добавлять сотрудников может только сотрудник этой команды.');
}

async function announceMember(ex, tgId, role, actor) {
  const text = `👋 ${ui.b(await personName(tgId))} теперь в команде «${ui.esc(ex.name)}» (${ROLE[role]}).`;
  if (ex.chat_id) await ui.toChat(ex.chat_id, text);
  await ui.toAdmins(text);
  if (actor && !isAdmin(actor) && actor !== tgId) await ui.html(actor, text);
}

/**
 * Выдать роль по Telegram ID или @username.
 * Если человек с таким username уже писал боту, роль выдаётся сразу.
 * Иначе роль ждёт PENDING_ROLE_TTL_HOURS и включается, когда он напишет боту.
 * Возвращает { status: 'added', tgId } или { status: 'pending', username }.
 */
export async function grantRole(exchangerId, who, role = MEMBER, actor) {
  role = MEMBER;
  await checkGrant(exchangerId, actor);
  const ex = await byId('exchangers', exchangerId);
  if (!ex || ex.deleted_at) throw new UserError('Обменник не найден.');
  const raw = String(who || '').trim();
  let tgId = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  let username = null;
  if (!tgId) {
    username = normUsername(raw);
    if (!username) throw new UserError('Нужен @username (от 5 символов: буквы, цифры, _) или числовой Telegram ID.');
    const p = await q.get('SELECT tg_id FROM people WHERE LOWER(username) = :u ORDER BY seen_at DESC', { ':u': username });
    tgId = p?.tg_id ?? null;
  }
  if (tgId) {
    await setMember(ex.id, tgId, role, actor);
    await announceMember(ex, tgId, role, actor);
    return { status: 'added', tgId };
  }
  const t = now();
  await q.run('DELETE FROM pending_roles WHERE username = :u AND exchanger_id = :e AND used_by IS NULL', { ':u': username, ':e': ex.id });
  await insert('pending_roles', { username, exchanger_id: ex.id, role, created_by: actor, created_at: t, expires_at: t + PENDING_ROLE_TTL_HOURS * 3600 });
  await audit(actor, 'role_pending', 'exchanger', ex.id, { username, role });
  return { status: 'pending', username };
}

export const pendingOf = (exchangerId) =>
  q.all('SELECT * FROM pending_roles WHERE exchanger_id = :e AND used_by IS NULL AND expires_at >= :t ORDER BY id', { ':e': exchangerId, ':t': now() });

export async function cancelPending(p, actor) {
  await checkGrant(p.exchanger_id, actor);
  await q.run('DELETE FROM pending_roles WHERE id = :id AND used_by IS NULL', { ':id': p.id });
  await audit(actor, 'role_pending_cancelled', 'exchanger', p.exchanger_id, { username: p.username });
}

/** Включить роли, ждущие этот @username. Возвращает список { ex, role }. */
export async function activatePendingRoles(from) {
  const u = normUsername(from?.username);
  if (!u) return [];
  const rows = await q.all('SELECT * FROM pending_roles WHERE username = :u AND used_by IS NULL AND expires_at >= :t ORDER BY id', { ':u': u, ':t': now() });
  if (!rows.length) return [];
  const busy = await q.get(
    `SELECT o.id FROM orders o JOIN clients c ON c.id = o.client_id
      WHERE c.tg_id = :t AND o.status IN (:a, :b, :c)`,
    { ':t': from.id, ':a': S.awaiting, ':b': S.issued, ':c': S.receiptReceived },
  );
  if (busy) return []; // включим после завершения его заявки
  const done = [];
  for (const p of rows) {
    const r = await q.run('UPDATE pending_roles SET used_by = :u, used_at = :t WHERE id = :id AND used_by IS NULL', { ':u': from.id, ':t': now(), ':id': p.id });
    if (r.rowsAffected !== 1) continue;
    const ex = await byId('exchangers', p.exchanger_id);
    if (!ex) continue;
    await setMember(ex.id, from.id, p.role, p.created_by);
    await audit(from.id, 'role_activated', 'exchanger', ex.id, { username: u, role: p.role });
    await announceMember(ex, from.id, p.role, p.created_by);
    done.push({ ex, role: p.role });
  }
  return done;
}

// ---------- обменники, получатели, банки ----------

export async function addExchanger(name, rate, actor) {
  const max = await q.get('SELECT MAX(priority) AS p FROM exchangers');
  const priority = (max?.p ?? 0) + 1;
  const id = await insert('exchangers', { name, priority, rate, active: 1, created_at: now() });
  await insert('rate_history', { exchanger_id: id, rate, changed_by: actor, changed_at: now() });
  await audit(actor, 'exchanger_added', 'exchanger', id, { name });
  return id;
}

// Незавершённые заявки обменника: пока они есть, удалить его нельзя.
const OPEN_ORDER_STATUSES = [S.issued, S.receiptReceived, S.receiptMatched, S.adminReview];

/** Что мешает удалить обменник: заявки в работе и заявки, предложенные ему прямо сейчас. */
export async function exchangerBlockers(exchangerId) {
  const orders = await q.all(
    `SELECT id FROM orders WHERE exchanger_id = :e AND status IN (${OPEN_ORDER_STATUSES.map((_, i) => `:s${i}`).join(', ')}) ORDER BY id`,
    { ':e': exchangerId, ...Object.fromEntries(OPEN_ORDER_STATUSES.map((st, i) => [`:s${i}`, st])) },
  );
  const offers = await q.all('SELECT order_id FROM offers WHERE exchanger_id = :e AND open = 1 ORDER BY order_id', { ':e': exchangerId });
  return { orders: orders.map((r) => r.id), offers: offers.map((r) => r.order_id) };
}

/**
 * Удалить обменник (только сотрудник сети). История не стирается: заявки,
 * чеки, счета и журнал остаются. Обменник выключается и скрывается, чат
 * команды отвязывается (его можно привязать к другому обменнику), получатели
 * и счета выключаются, команда и неиспользованные приглашения убираются.
 */
export async function deleteExchanger(ex, actor) {
  if (!isAdmin(actor)) throw new UserError('Удалить обменник может только сотрудник сети.');
  if (ex.deleted_at) throw new UserError('Обменник уже удалён.');
  const bl = await exchangerBlockers(ex.id);
  if (bl.orders.length) throw new UserError(`У обменника незавершённые заявки: №${bl.orders.join(', №')}. Сначала завершите их.`);
  if (bl.offers.length) throw new UserError(`Обменнику сейчас предложена заявка №${bl.offers.join(', №')}. Подождите, пока её возьмут или она уйдёт дальше.`);
  const team = await teamOf(ex.id);
  const t = now();
  await q.run('UPDATE exchangers SET active = 0, chat_id = NULL, deleted_at = :t WHERE id = :id', { ':t': t, ':id': ex.id });
  await q.run('UPDATE payees SET active = 0 WHERE exchanger_id = :e', { ':e': ex.id });
  await q.run("UPDATE accounts SET status = 'disabled', updated_at = :t WHERE payee_id IN (SELECT id FROM payees WHERE exchanger_id = :e) AND status = 'active'", { ':t': t, ':e': ex.id });
  await q.run('DELETE FROM team_members WHERE exchanger_id = :e', { ':e': ex.id });
  await q.run('DELETE FROM invites WHERE exchanger_id = :e AND used_by IS NULL', { ':e': ex.id });
  await q.run('DELETE FROM pending_roles WHERE exchanger_id = :e AND used_by IS NULL', { ':e': ex.id });
  await q.run('DELETE FROM panels WHERE exchanger_id = :e', { ':e': ex.id });
  await q.run('UPDATE req_prompts SET open = 0 WHERE exchanger_id = :e', { ':e': ex.id });
  await audit(actor, 'exchanger_deleted', 'exchanger', ex.id, { name: ex.name, chat_id: ex.chat_id, team: team.map((m) => m.tg_id) });
  if (ex.chat_id) await ui.toChat(ex.chat_id, `🗑 Обменник «${ui.esc(ex.name)}» удалён сотрудником сети. Заявки в этот чат больше не приходят.`);
  for (const m of team) if (!isAdmin(m.tg_id)) await ui.html(m.tg_id, `🗑 Обменник «${ui.esc(ex.name)}» удалён сотрудником сети. Вы больше не в его команде.`);
}

/**
 * Вернуть удалённый обменник. Он остаётся выключенным, без чата и команды;
 * получатели и счета тоже выключены — их включают заново (получателя — сеть,
 * с той же проверкой ЮЛ/ИП).
 */
export async function restoreExchanger(ex, actor) {
  if (!isAdmin(actor)) throw new UserError('Восстановить обменник может только сотрудник сети.');
  if (!ex.deleted_at) return;
  await q.run('UPDATE exchangers SET deleted_at = NULL, active = 0 WHERE id = :id', { ':id': ex.id });
  await audit(actor, 'exchanger_restored', 'exchanger', ex.id, { name: ex.name });
}

/** Курс меняет сотрудник сети или руководитель команды. */
export async function changeRate(ex, rate, actor) {
  if (!(await canManage(actor, ex.id))) throw new UserError('Менять курс может руководитель команды.');
  await setRate(ex, rate, actor);
  if (!isAdmin(actor)) await ui.toAdmins(`📈 Курс «${ui.esc(ex.name)}»: ${ui.esc(ex.rate)} → ${ui.b(rate)} (${ui.esc(await personName(actor))}).`);
}

/**
 * Получателя (ООО/АО/ПАО или ИП с верным ИНН) заводит сотрудник команды
 * обменника или сотрудник сети. Он сразу начинает принимать оплату;
 * сотрудник сети получает уведомление и может отключить его одной кнопкой.
 */
export async function addPayee(exchangerId, name, inn, actor) {
  const ex = await byId('exchangers', exchangerId);
  if (!ex || ex.deleted_at) throw new UserError('Обменник не найден.');
  if (!(await canManage(actor, ex.id))) throw new UserError('Получателя заводит сотрудник команды этого обменника.');
  const k = payeeKind(name, inn);
  if (k.error) throw new UserError(k.error);
  const dup = await q.get('SELECT id FROM payees WHERE exchanger_id = :e AND inn = :i', { ':e': ex.id, ':i': k.inn });
  if (dup) throw new UserError(`Получатель с ИНН ${k.inn} у этого обменника уже есть (№${dup.id}).`);
  const id = await insert('payees', { exchanger_id: ex.id, receipt_name: name.trim(), inn: k.inn, active: 1 });
  await audit(actor, 'payee_added', 'payee', id, { name, inn: k.inn, kind: k.kind });
  if (!isAdmin(actor)) {
    await ui.toAdmins([
      `🏢 ${ui.b(`Команда «${ex.name}» завела получателя`)}`,
      '',
      `Имя в чеке: ${ui.b(name.trim())}`,
      `ИНН: ${ui.code(k.inn)} · ${k.kind === 'ИП' ? 'ИП' : 'юрлицо'}`,
      `Завёл: ${ui.esc(await personName(actor))}`,
      '',
      'Счета, которые команда ему добавит, сразу выдаются клиентам. Если это не юрлицо или ИП самого обменника, отключите его.',
    ].join('\n'), { reply_markup: ui.kb([[ui.btn('⛔ Отключить получателя', `a:pyon:${id}`)]]) });
  }
  return id;
}

export const accountWithNames = (id) =>
  q.get(
    `SELECT a.*, b.name AS bank_name, p.receipt_name AS payee_name, p.inn AS payee_inn, p.exchanger_id
       FROM accounts a JOIN payees p ON p.id = a.payee_id JOIN banks b ON b.id = a.bank_id WHERE a.id = :a`,
    { ':a': id },
  );

export const ACC_STATUS = { active: '🟢 выдаётся', disabled: '⚪️ выключен', suspended: '🔴 приостановлен сетью' };
export const accLabel = (a) => `${a.bank_name} ${formatPhone(a.phone10)}`;

// ---------- выплаты USDT ----------

/** Сумма USDT к выплате по курсу заявки, строкой «157.07». */
export const usdtDue = (order) => ui.usdt(order.amount, order.rate);

export const payoutOf = (orderId) => q.get('SELECT * FROM payouts WHERE order_id = :o', { ':o': orderId });

/** Принятые заявки клиента, по которым USDT ещё не выплачены. */
export const unpaidOrders = (clientId) =>
  q.all(
    `SELECT o.* FROM orders o LEFT JOIN payouts p ON p.order_id = o.id
      WHERE o.status = :s AND p.id IS NULL ${clientId ? 'AND o.client_id = :c' : ''} ORDER BY o.id`,
    clientId ? { ':s': S.accepted, ':c': clientId } : { ':s': S.accepted },
  );

export async function payoutText(order) {
  const d = await orderDetails(order);
  const uname = (await q.get('SELECT username FROM people WHERE tg_id = :t', { ':t': d.client.tg_id }))?.username;
  const project = await projectOf(d.client);
  return [
    `💸 ${ui.b(`К выплате · заявка №${order.id}`)}`,
    '',
    `💰 Получено: ${ui.b(ui.rub(order.amount))} · курс ${ui.esc(order.rate)}`,
    `🪙 К выплате: ${ui.b(`${usdtDue(order) ?? '—'} USDT`)}`,
    `👤 Клиент: ${ui.esc(d.client.name)}${uname ? ` · @${ui.esc(uname)}` : ''} · ID ${ui.code(d.client.tg_id)}`,
    `🏪 Обменник: ${ui.esc(d.exchangerName)}`,
    project ? `📁 Проект: ${ui.b(project.name)}${project.active ? '' : ' (отключён)'}` : '⚠️ Проект клиента не выбран. Выберите его в профиле клиента.',
    '',
    'Когда USDT отправлены клиенту, подтвердите выплату — клиенту придёт уведомление.',
  ].join('\n');
}

export const payoutButtons = (order) =>
  ui.kb([
    [ui.btn(`✅ Выплачено ${usdtDue(order) ?? ''} USDT`, `po:${order.id}`)],
    [ui.btn('✏️ Другая сумма или хеш', `i:po:${order.id}`)],
    [ui.btn('🪪 Профиль клиента', `m:pfo:${order.id}`)],
  ]);

/** Заявка принята — сотруднику сети приходит карточка выплаты. */
export async function payoutDue(order) {
  const fresh = await byId('orders', order.id);
  const text = await payoutText(fresh);
  await ui.toAdmins(text, { reply_markup: payoutButtons(fresh) });
}

const USDT_RE = /^\d+([.,]\d{1,6})?$/;

/**
 * Сотрудник сети подтверждает выплату USDT по заявке.
 * usdt — строка суммы (по умолчанию по курсу заявки), tx — хеш, если есть.
 */
export async function confirmPayout(order, actor, usdt = null, tx = null) {
  if (!isAdmin(actor)) throw new UserError('Подтверждает выплату сотрудник сети.');
  if (order.status !== S.accepted) throw new UserError('Заявка не принята: выплачивать по ней рано.');
  if (await payoutOf(order.id)) throw new UserError('Выплата по этой заявке уже подтверждена.');
  const amount = String(usdt ?? usdtDue(order) ?? '').replace(',', '.');
  if (!USDT_RE.test(amount) || !(Number(amount) > 0)) throw new UserError('Сумма USDT указана неверно. Пример: 157.07');
  const hash = tx ? String(tx).trim().slice(0, 120) : null;
  const client = await byId('clients', order.client_id);
  const project = await projectOf(client);
  try {
    await insert('payouts', { order_id: order.id, client_id: order.client_id, usdt: amount, tx: hash, project: project?.name ?? null, confirmed_by: actor, confirmed_at: now() });
  } catch (e) {
    throw new UserError('Выплата по этой заявке уже подтверждена.');
  }
  await audit(actor, 'payout_confirmed', 'order', order.id, { usdt: amount, tx: hash, project: project?.name ?? null });
  await ui.toClient(client.tg_id, [
    `💸 ${ui.b(`Отправлено ${amount} USDT`)}${project ? ` · проект ${ui.b(project.name)}` : ''}`,
    `Заявка №${order.id}${hash ? ` · хеш ${ui.code(hash)}` : ''}`,
  ].join('\n'));
  const ex = order.exchanger_id ? await byId('exchangers', order.exchanger_id) : null;
  if (ex?.chat_id) await ui.toChat(ex.chat_id, `💸 Выплата по ${ui.b(`заявке №${order.id}`)} подтверждена: ${ui.esc(amount)} USDT.`);
  return { usdt: amount, tx: hash };
}

/** Картинка ли это (скриншот/фото): фото или документ image/*. PDF и прочее — нет. */
export const isImageFile = (file) => !!file && !file.bad && (file.kind === 'photo' || (file.kind === 'document' && !file.isPdf));

export const payoutProofCaption = (p) => `🧾 ${ui.b(`Подтверждение выплаты · заявка №${p.order_id}`)}\n${ui.esc(p.usdt)} USDT${p.tx ? ` · хеш ${ui.code(p.tx)}` : ''}`;

/**
 * Сотрудник сети прикладывает к подтверждённой выплате скриншот или фото
 * (фото или картинка файлом). Повторная отправка заменяет прежний.
 * Скриншот уходит клиенту. В чат обменника не пересылается: на нём обычно
 * виден кошелёк клиента, а данные клиента обменнику не показываем.
 */
export async function attachPayoutProof(order, actor, file) {
  if (!isAdmin(actor)) throw new UserError('Прикладывает скриншот сотрудник сети.');
  const p = await payoutOf(order.id);
  if (!p) throw new UserError('Сначала подтвердите выплату, потом приложите скриншот.');
  if (!isImageFile(file)) throw new UserError('Нужна картинка: скриншот или фото (можно файлом PNG/JPG).');
  const replaced = !!p.proof_file_id;
  await q.run('UPDATE payouts SET proof_file_id = :f, proof_kind = :k, proof_by = :b, proof_at = :t WHERE id = :id', {
    ':f': file.fileId, ':k': file.kind, ':b': actor, ':t': now(), ':id': p.id,
  });
  await audit(actor, replaced ? 'payout_proof_replaced' : 'payout_proof_added', 'order', order.id, { kind: file.kind });
  const client = await byId('clients', order.client_id);
  await ui.sendReceipt(client.tg_id, file, payoutProofCaption(p));
  return { replaced };
}

/** Прислать сохранённый скриншот выплаты в чат (сотруднику сети). */
export async function sendPayoutProof(chatId, orderId) {
  const p = await payoutOf(orderId);
  if (!p?.proof_file_id) throw new UserError('К этой выплате скриншот не приложен.');
  await ui.sendReceipt(chatId, { fileId: p.proof_file_id, kind: p.proof_kind }, payoutProofCaption(p));
}

/** Кнопки под подтверждённой выплатой: приложить/заменить и показать скриншот. */
export const proofButtons = (p) => [
  ...(p.proof_file_id ? [[ui.btn('🖼 Скриншот выплаты', `pps:${p.order_id}`)]] : []),
  [ui.btn(p.proof_file_id ? '📎 Заменить скриншот' : '📎 Приложить скриншот', `i:pp:${p.order_id}`)],
];

/** Сколько USDT клиент получил всего (сумма подтверждённых выплат). */
export async function usdtReceived(clientId) {
  const rows = await q.all('SELECT usdt FROM payouts WHERE client_id = :c', { ':c': clientId });
  return rows.reduce((x, r) => x + Number(r.usdt), 0);
}

// ---------- проект клиента ----------
// Вместо кошелька USDT каждый клиент перед началом работы выбирает проект.
// Проект показывается в карточке выплаты и сохраняется в выплате.
// Перечень ведёт сотрудник сети: добавить, переименовать, отключить, удалить.
// Сменить проект у клиента может только сотрудник сети.

/** Начальный перечень. Записывается один раз, дальше перечень ведёт сеть. */
export const DEFAULT_PROJECTS = ['DEP MIDL', 'DEP BLK', 'MIDL', 'BLK'];
export const PROJECT_NAME_MAX = 32;

let projectsReady = false;

/**
 * Заполнить начальный перечень проектов, если его ещё не заполняли.
 * Признак — запись projects_seeded в журнале: если сеть удалит все проекты,
 * начальный список не вернётся сам.
 */
export async function ensureProjects() {
  if (projectsReady) return;
  const seeded = await q.get("SELECT id FROM audit_log WHERE action = 'projects_seeded'");
  if (!seeded) {
    const have = await q.get('SELECT COUNT(*) AS n FROM projects');
    if (!have.n) {
      // ON CONFLICT: два параллельных обновления не упадут на уникальном имени
      for (const [i, name] of DEFAULT_PROJECTS.entries()) {
        await q.run('INSERT INTO projects (name, active, sort, created_at) VALUES (:n, 1, :s, :t) ON CONFLICT(name) DO NOTHING', { ':n': name, ':s': i + 1, ':t': now() });
      }
    }
    await audit(null, 'projects_seeded', 'project', null, { names: have.n ? [] : DEFAULT_PROJECTS });
  }
  projectsReady = true;
}

/** Сбросить флаг (для тестов, где база пересоздаётся). */
export const resetProjectsCache = () => { projectsReady = false; };

export async function allProjects() {
  await ensureProjects();
  return q.all('SELECT * FROM projects ORDER BY sort, id');
}
export const activeProjects = async () => (await allProjects()).filter((p) => p.active);

/** Проект клиента или null (не выбран или удалён). */
export async function projectOf(client) {
  if (!client?.project_id) return null;
  return byId('projects', client.project_id);
}

/** Клиенту нужно выбрать проект: не выбран, удалён или отключён сетью. */
export async function needsProject(client) {
  const p = await projectOf(client);
  return !p || !p.active;
}

function projectName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new UserError('Название проекта пустое.');
  if (name.length > PROJECT_NAME_MAX) throw new UserError(`Название длиннее ${PROJECT_NAME_MAX} символов.`);
  return name;
}

async function assertUniqueProject(name, exceptId = null) {
  const rows = await q.all('SELECT id, name FROM projects');
  const dup = rows.find((r) => r.id !== exceptId && normName(r.name) === normName(name));
  if (dup) throw new UserError(`Проект «${dup.name}» уже есть.`);
}

export async function addProject(raw, actor) {
  if (!isAdmin(actor)) throw new UserError('Проекты ведёт сотрудник сети.');
  await ensureProjects();
  const name = projectName(raw);
  await assertUniqueProject(name);
  const last = await q.get('SELECT COALESCE(MAX(sort), 0) AS m FROM projects');
  const id = await insert('projects', { name, active: 1, sort: last.m + 1, created_at: now() });
  await audit(actor, 'project_added', 'project', id, { name });
  return id;
}

export async function renameProject(project, raw, actor) {
  if (!isAdmin(actor)) throw new UserError('Проекты ведёт сотрудник сети.');
  const name = projectName(raw);
  await assertUniqueProject(name, project.id);
  await q.run('UPDATE projects SET name = :n WHERE id = :id', { ':n': name, ':id': project.id });
  await audit(actor, 'project_renamed', 'project', project.id, { old: project.name, new: name });
  return name;
}

/** Отключённый проект нельзя выбрать; его клиентов бот попросит выбрать другой перед новой заявкой. */
export async function setProjectActive(project, active, actor) {
  if (!isAdmin(actor)) throw new UserError('Проекты ведёт сотрудник сети.');
  await q.run('UPDATE projects SET active = :a WHERE id = :id', { ':a': active ? 1 : 0, ':id': project.id });
  await audit(actor, active ? 'project_on' : 'project_off', 'project', project.id, { name: project.name });
}

export const projectClients = async (projectId) => (await q.get('SELECT COUNT(*) AS n FROM clients WHERE project_id = :p', { ':p': projectId })).n;

/** Удалить можно только проект без клиентов; иначе — отключить. Прошлые выплаты хранят название. */
export async function deleteProject(project, actor) {
  if (!isAdmin(actor)) throw new UserError('Проекты ведёт сотрудник сети.');
  const n = await projectClients(project.id);
  if (n) throw new UserError(`В проекте ${n} клиент(ов). Сначала переведите их в другой проект или отключите проект.`);
  await q.run('DELETE FROM projects WHERE id = :id', { ':id': project.id });
  await audit(actor, 'project_deleted', 'project', project.id, { name: project.name });
}

/**
 * Проект клиента. Клиент выбирает сам, только когда проекта нет или он
 * отключён; сменить выбранный может только сотрудник сети.
 */
export async function setClientProject(client, projectId, actor) {
  const p = await byId('projects', projectId);
  if (!p || !p.active) throw new UserError('Этот проект недоступен. Выберите другой.');
  const byStaff = isAdmin(actor);
  if (!byStaff) {
    if (actor !== client.tg_id) throw new UserError('Нет доступа.');
    if (!(await needsProject(client))) throw new UserError('Проект уже выбран. Сменить его может сотрудник сети.');
  }
  const old = await projectOf(client);
  if (old?.id === p.id) return p;
  await q.run('UPDATE clients SET project_id = :p WHERE id = :id', { ':p': p.id, ':id': client.id });
  await audit(actor, old ? 'client_project_changed' : 'client_project_set', 'client', client.id, { old: old?.name ?? null, new: p.name });
  if (byStaff) await ui.toClient(client.tg_id, `📁 Сотрудник сети сменил ваш проект: ${ui.b(p.name)}.`);
  return p;
}

/** Клиенту: оплата подтверждена. */
export async function acceptedText(order, client) {
  const p = await projectOf(client);
  const u = usdtDue(order);
  const sum = u ? ` ${ui.b(`≈${u} USDT`)}` : ' USDT';
  return `✅ Оплата подтверждена. Отправим${sum}${p ? ` · проект ${ui.b(p.name)}` : ''}.`;
}
