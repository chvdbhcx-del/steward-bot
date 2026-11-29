// Бизнес-логика этапа 1 (ТЗ v2). Всё общение с Telegram — через ui.js.

import { q, insert, update, byId, audit, now } from './store.js';
import { S } from './status.js';
import { normName } from './normalize.js';
import { checkPdf, sha256hex } from './receipt.js';
import * as ui from './ui.js';
import { OFFER_TIMEOUT_SEC, RECEIPT_TIMEOUT_MIN, AMOUNT_TOLERANCE_KOP } from './config.js';

export class UserError extends Error {}

// ---------- справочники ----------

export async function findBank(raw) {
  const key = normName(raw);
  for (const b of await q.all('SELECT * FROM banks')) {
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
    "SELECT e.* FROM exchangers e JOIN team_members m ON m.exchanger_id = e.id WHERE m.tg_id = :t AND m.role = 'lead'",
    { ':t': tgId },
  );

// ---------- счета: механизм руководителя команды ----------

async function checkLead(payee, tgId) {
  if ((await memberRole(payee.exchanger_id, tgId)) !== 'lead') {
    throw new UserError('Править счета может только руководитель этой команды.');
  }
}

export async function addAccount(payee, p10, bank, actor, { byAdmin = false } = {}) {
  if (!byAdmin) await checkLead(payee, actor);
  if (!payee.active) throw new UserError('Получатель отключён сотрудником сети.');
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

export async function createOrder(client, amount) {
  const t = now();
  const id = await insert('orders', { client_id: client.id, amount, status: S.awaiting, status_times: JSON.stringify({ [S.awaiting]: t }), created_at: t });
  await audit(client.tg_id, 'order_created', 'order', id, { amount });
  const order = await byId('orders', id);
  await routeNext(order);
  return order;
}

const activeAccounts = (exchangerId, amount) =>
  q.all(
    `SELECT a.*, b.name AS bank_name, p.receipt_name AS payee_name
       FROM accounts a JOIN payees p ON p.id = a.payee_id JOIN banks b ON b.id = a.bank_id
      WHERE p.exchanger_id = :e AND p.active = 1 AND a.status = 'active'
        AND (a.max_amount IS NULL OR a.max_amount >= :amt)
      ORDER BY a.id`,
    { ':e': exchangerId, ':amt': amount },
  );

/** Отправить заявку следующему по приоритету обменнику, где её ещё не было. */
export async function routeNext(order) {
  const tried = new Set((await q.all('SELECT exchanger_id FROM offers WHERE order_id = :o', { ':o': order.id })).map((r) => r.exchanger_id));
  const exs = await q.all('SELECT * FROM exchangers WHERE active = 1 AND chat_id IS NOT NULL ORDER BY priority, id');
  for (const ex of exs) {
    if (tried.has(ex.id)) continue;
    const accs = await activeAccounts(ex.id, order.amount);
    if (!accs.length) continue;
    const offerId = await insert('offers', { order_id: order.id, exchanger_id: ex.id, chat_id: ex.chat_id, sent_at: now(), open: 1 });
    const messageId = await ui.offer(order, ex, accs);
    if (messageId) await update('offers', offerId, { message_id: messageId });
    await audit(null, 'order_offered', 'order', order.id, { exchanger_id: ex.id });
    return offerId;
  }
  await setStatus(order, S.noRequisites);
  await audit(null, 'order_no_requisites', 'order', order.id);
  const client = await byId('clients', order.client_id);
  await ui.toClient(client.tg_id, `Заявка №${order.id}: сейчас нет свободных реквизитов. Попробуйте позже.`);
  await ui.toAdmins(`Заявка №${order.id}: ни один обменник не выдал реквизиты.`);
  return null;
}

export const TAKE = { ok: 'ok', notMember: 'not_member', moved: 'moved', taken: 'taken', badAccount: 'bad_account' };

export async function takeOrder(orderId, accountId, tgId, chatId) {
  const offer = await q.get('SELECT * FROM offers WHERE order_id = :o AND chat_id = :c ORDER BY id DESC', { ':o': orderId, ':c': chatId });
  if (!offer) return TAKE.moved;
  if (!(await memberRole(offer.exchanger_id, tgId))) return TAKE.notMember;
  if (!offer.open) {
    const o = await byId('orders', orderId);
    return o.status === S.awaiting ? TAKE.moved : TAKE.taken;
  }
  const acc = await q.get(
    `SELECT a.*, b.name AS bank_name, p.receipt_name AS payee_name, p.exchanger_id
       FROM accounts a JOIN payees p ON p.id = a.payee_id JOIN banks b ON b.id = a.bank_id WHERE a.id = :a`,
    { ':a': accountId },
  );
  if (!acc || acc.exchanger_id !== offer.exchanger_id || acc.status !== 'active') return TAKE.badAccount;
  const ex = await byId('exchangers', offer.exchanger_id);
  const order0 = await byId('orders', orderId);
  const t = now();
  const times = JSON.parse(order0.status_times || '{}');
  times[S.issued] = t;
  // Атомарно: заявку получает только первый нажавший
  const res = await q.run(
    `UPDATE orders SET status = :s, exchanger_id = :e, account_id = :a, support_tg_id = :u, rate = :r,
            issued_phone10 = :ph, issued_bank_id = :b, issued_payee_id = :p, issued_at = :t, status_times = :st
      WHERE id = :o AND status = :aw`,
    { ':s': S.issued, ':e': ex.id, ':a': acc.id, ':u': tgId, ':r': ex.rate, ':ph': acc.phone10, ':b': acc.bank_id,
      ':p': acc.payee_id, ':t': t, ':st': JSON.stringify(times), ':o': orderId, ':aw': S.awaiting },
  );
  if (res.rowsAffected !== 1) return TAKE.taken;
  const order = await byId('orders', orderId);

  for (const o of await q.all('SELECT * FROM offers WHERE order_id = :o AND open = 1', { ':o': orderId })) {
    await update('offers', o.id, { open: 0 });
    if (o.id !== offer.id) await ui.closeOffer(o, `Заявка №${orderId}: взята.`);
  }
  await ui.closeOffer(offer, ui.takenText(order, acc));
  await audit(tgId, 'order_taken', 'order', orderId, { exchanger_id: ex.id, account_id: acc.id, rate: ex.rate });
  const client = await byId('clients', order.client_id);
  await ui.requisites(client.tg_id, order, acc);
  return TAKE.ok;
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
    const order = await byId('orders', offer.order_id);
    if (order.status !== S.awaiting) continue;
    await ui.closeOffer(offer, `Заявка №${order.id}: никто не взял вовремя, передана дальше.`);
    await audit(null, 'offer_timeout', 'order', order.id, { exchanger_id: offer.exchanger_id });
    await routeNext(order);
  }
  const overdue = await q.all('SELECT * FROM orders WHERE status = :s AND issued_at <= :t', { ':s': S.issued, ':t': t - RECEIPT_TIMEOUT_MIN * 60 });
  for (const order of overdue) {
    await setStatus(order, S.expired);
    await audit(null, 'order_expired', 'order', order.id);
    const client = await byId('clients', order.client_id);
    await ui.toClient(client.tg_id, `Заявка №${order.id} просрочена: чек не получен вовремя.`);
  }
}

// ---------- чеки ----------

export const latestOpenOrder = (client) =>
  q.get('SELECT * FROM orders WHERE client_id = :c AND status = :s ORDER BY id DESC', { ':c': client.id, ':s': S.issued });

export async function handleReceipt(order, fileId, bytes) {
  const digest = await sha256hex(bytes);
  const bank = await byId('banks', order.issued_bank_id);
  const payee = await byId('payees', order.issued_payee_id);
  const result = checkPdf(bytes, {
    amount: order.amount,
    phone10: order.issued_phone10,
    bankNames: bankNames(bank),
    payeeName: payee.receipt_name,
    toleranceKop: AMOUNT_TOLERANCE_KOP,
  });
  const { text, ...checks } = result;
  let dup = await q.get('SELECT order_id FROM receipts WHERE sha256 = :h', { ':h': digest });
  if (!dup && checks.sbpOperationId) dup = await q.get('SELECT order_id FROM receipts WHERE sbp_operation_id = :s', { ':s': checks.sbpOperationId });
  if (dup) { checks.ok = false; checks.problems.push(`чек уже присылали по заявке №${dup.order_id}`); }

  const rid = await insert('receipts', { order_id: order.id, file_id: fileId, sha256: digest, sbp_operation_id: checks.sbpOperationId, text, checks: JSON.stringify(checks), created_at: now() });
  await setStatus(order, S.receiptReceived);
  await audit(null, 'receipt_checked', 'order', order.id, { receipt_id: rid, checks });
  const client = await byId('clients', order.client_id);
  const ex = await byId('exchangers', order.exchanger_id);

  if (checks.ok) {
    await setStatus(order, S.receiptMatched);
    await ui.teamConfirm(ex.chat_id, order, fileId);
    await ui.toClient(client.tg_id, `Чек по заявке №${order.id} сверен. Ждём подтверждения поступления.`);
  } else {
    await setStatus(order, S.adminReview);
    if (checks.readable && !checks.payee) {
      const acc = await byId('accounts', order.account_id);
      if (acc?.status === 'active') {
        await update('accounts', acc.id, { status: 'suspended', updated_at: now() });
        await audit(null, 'account_suspended', 'account', acc.id, { order_id: order.id });
        await ui.toChat(ex.chat_id, `Счёт №${acc.id} приостановлен: в чеке другой получатель.`);
        await ui.toAdmins(`Счёт №${acc.id} обменника «${ex.name}» приостановлен: в чеке по заявке №${order.id} другой получатель.`);
      }
    }
    await ui.adminReview(order, fileId, checks.problems.join('; '));
    await ui.toClient(client.tg_id, `Чек по заявке №${order.id} передан сотруднику на проверку.`);
  }
  return checks;
}

const lastReceipt = (orderId) => q.get('SELECT * FROM receipts WHERE order_id = :o ORDER BY id DESC', { ':o': orderId });

export async function teamConfirm(order, tgId, received) {
  if (order.status !== S.receiptMatched) return 'Заявка уже не ждёт подтверждения.';
  if (!(await memberRole(order.exchanger_id, tgId))) return 'Вы не в команде этого обменника.';
  const client = await byId('clients', order.client_id);
  if (received) {
    await setStatus(order, S.accepted);
    await audit(tgId, 'payment_confirmed', 'order', order.id);
    await ui.toClient(client.tg_id, `Заявка №${order.id} принята: обменник подтвердил поступление.`);
  } else {
    await setStatus(order, S.adminReview);
    await audit(tgId, 'payment_not_received', 'order', order.id);
    const r = await lastReceipt(order.id);
    await ui.adminReview(order, r?.file_id, 'обменник сообщил, что деньги не поступили');
  }
  return null;
}

export async function adminDecide(order, adminId, accept) {
  if (order.status !== S.adminReview) return 'Заявка уже не на проверке.';
  const client = await byId('clients', order.client_id);
  const r = await lastReceipt(order.id);
  if (r) await update('receipts', r.id, { decision: accept ? 'accept' : 'reject', decided_by: adminId });
  if (accept) {
    await setStatus(order, S.accepted);
    const ex = await byId('exchangers', order.exchanger_id);
    await ui.toChat(ex.chat_id, `Сотрудник принял чек по заявке №${order.id}.`);
    await ui.toClient(client.tg_id, `Заявка №${order.id} принята.`);
  } else {
    await setStatus(order, S.rejected);
    await ui.toClient(client.tg_id, `Заявка №${order.id} отклонена сотрудником.`);
  }
  await audit(adminId, accept ? 'admin_accept' : 'admin_reject', 'order', order.id);
  return null;
}
