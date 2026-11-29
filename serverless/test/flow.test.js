import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshWorld, calls, files, fixture, db, sent } from './helpers.js';
import * as sv from '../tgcloud/lib/services.js';
import { onMessage, onCallback } from '../tgcloud/lib/bot.js';
import { S } from '../tgcloud/lib/status.js';
import { ADMIN_IDS, OFFER_TIMEOUT_SEC } from '../tgcloud/lib/config.js';

let w;
beforeEach(async () => { w = await freshWorld(); ADMIN_IDS.length = 0; ADMIN_IDS.push(1); });

const order = (id) => db.get('SELECT * FROM orders WHERE id = :id', { ':id': id });
const client = () => db.get('SELECT * FROM clients WHERE id = :id', { ':id': w.client });
const msg = (from, text, chat = { id: from, type: 'private' }, extra = {}) => ({ message_id: 1, from: { id: from, is_bot: false }, chat, text, ...extra });
const cb = (from, data, chatId) => ({ id: 'q', from: { id: from }, data, message: { message_id: 5, chat: { id: chatId } } });
const age = (sec) => db.run('UPDATE offers SET sent_at = sent_at - :s', { ':s': sec });

async function newOrder(amount = 100000) {
  const o = await sv.createOrder(await client(), amount);
  return o.id;
}

test('первая по приоритету команда берёт заявку', async () => {
  const id = await newOrder();
  const offers = sent((c) => c.method === 'sendMessage' && c.chat_id === -1001);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].reply_markup.inline_keyboard[0][0].callback_data, `tk:${id}:${w.a1}`);
  assert.equal(await sv.takeOrder(id, w.a1, 11, -1001), 'ok');
  const o = await order(id);
  assert.equal(o.status, S.issued);
  assert.equal(o.rate, '95.50');
  assert.equal(o.issued_phone10, '9123456789');
  assert.ok(sent((c) => c.method === 'sendMessage' && c.chat_id === 500 && c.text.includes('Реквизиты')).length);
  assert.equal(await sv.takeOrder(id, w.a1, 11, -1001), 'taken');
});

test('посторонний и чужой счёт', async () => {
  const id = await newOrder();
  assert.equal(await sv.takeOrder(id, w.a1, 999, -1001), 'not_member');
  assert.equal(await sv.takeOrder(id, w.a2, 11, -1001), 'bad_account');
});

test('таймаут: передача дальше и запоздалый ответ', async () => {
  const id = await newOrder();
  await age(OFFER_TIMEOUT_SEC + 1);
  await sv.tick();
  assert.equal(sent((c) => c.method === 'sendMessage' && c.chat_id === -1002).length, 1);
  assert.equal(await sv.takeOrder(id, w.a1, 11, -1001), 'moved');
  assert.equal(await sv.takeOrder(id, w.a2, 21, -1002), 'ok');
});

test('никто не взял — «Нет реквизитов»', async () => {
  const id = await newOrder();
  for (let i = 0; i < 2; i++) { await age(OFFER_TIMEOUT_SEC + 1); await sv.tick(); }
  assert.equal((await order(id)).status, S.noRequisites);
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('ни один обменник')).length);
});

test('обменник без активных счетов пропускается', async () => {
  await db.run("UPDATE accounts SET status = 'disabled' WHERE id = :a", { ':a': w.a1 });
  await newOrder();
  assert.equal(sent((c) => c.chat_id === -1001).length, 0);
  assert.equal(sent((c) => c.chat_id === -1002).length, 1);
});

async function issued(amount = 100000) {
  const id = await newOrder(amount);
  await sv.takeOrder(id, w.a1, 11, -1001);
  return order(id);
}

test('чек совпал → обменник подтверждает', async () => {
  const o = await issued();
  await sv.handleReceipt(o, 'f1', fixture('ok_sber_1000.pdf'));
  assert.equal((await order(o.id)).status, S.receiptMatched);
  assert.ok(sent((c) => c.method === 'sendDocument' && c.chat_id === -1001).length);
  assert.equal(await sv.teamConfirm(await order(o.id), 11, true), null);
  assert.equal((await order(o.id)).status, S.accepted);
});

test('сумма не совпала → сотрудник принимает', async () => {
  const o = await issued();
  await sv.handleReceipt(o, 'f', fixture('wrong_amount.pdf'));
  assert.equal((await order(o.id)).status, S.adminReview);
  assert.match(sent((c) => c.method === 'sendDocument' && c.chat_id === 1)[0].caption, /сумма/);
  await sv.adminDecide(await order(o.id), 1, true);
  assert.equal((await order(o.id)).status, S.accepted);
});

test('PDF без текста → сотрудник отклоняет', async () => {
  const o = await issued();
  await sv.handleReceipt(o, 'f', fixture('image_only.pdf'));
  await sv.adminDecide(await order(o.id), 1, false);
  assert.equal((await order(o.id)).status, S.rejected);
});

test('другой получатель приостанавливает счёт', async () => {
  const o = await issued();
  await sv.handleReceipt(o, 'f', fixture('wrong_payee.pdf'));
  const acc = await db.get('SELECT * FROM accounts WHERE id = :a', { ':a': w.a1 });
  assert.equal(acc.status, 'suspended');
  await assert.rejects(() => sv.setAccountEnabled(acc, true, 10), sv.UserError);
});

test('повторный чек', async () => {
  const o1 = await issued();
  await sv.handleReceipt(o1, 'f', fixture('ok_sber_1000.pdf'));
  await sv.teamConfirm(await order(o1.id), 11, true);
  const o2 = await issued();
  await sv.handleReceipt(o2, 'f2', fixture('ok_sber_1000.pdf'));
  assert.equal((await order(o2.id)).status, S.adminReview);
});

test('просрочка без чека', async () => {
  const o = await issued();
  await db.run('UPDATE orders SET issued_at = issued_at - 31 * 60 WHERE id = :id', { ':id': o.id });
  await sv.tick();
  assert.equal((await order(o.id)).status, S.expired);
});

test('правка реквизитов не меняет уже выданную заявку', async () => {
  const o = await issued();
  const acc = await db.get('SELECT * FROM accounts WHERE id = :a', { ':a': w.a1 });
  await sv.editAccount(acc, '9000000000', { id: w.tbank }, 10);
  await sv.handleReceipt(await order(o.id), 'f', fixture('ok_sber_1000.pdf'));
  assert.equal((await order(o.id)).status, S.receiptMatched);
});

test('руководитель правит счета, саппорт — нет', async () => {
  const payee = await db.get('SELECT * FROM payees WHERE id = :p', { ':p': w.p1 });
  const id = await sv.addAccount(payee, '9998887766', { id: w.tbank, name: 'Т-Банк' }, 10);
  const acc = await db.get('SELECT * FROM accounts WHERE id = :a', { ':a': id });
  await sv.editAccount(acc, '9998887700', { id: w.tbank }, 10);
  await sv.setAccountEnabled(acc, false, 10);
  assert.equal((await db.get('SELECT status FROM accounts WHERE id = :a', { ':a': id })).status, 'disabled');
  await assert.rejects(() => sv.addAccount(payee, '9998887766', { id: w.tbank }, 11), sv.UserError);
  await assert.rejects(() => sv.editAccount(acc, '9998887766', { id: w.tbank }, 21), sv.UserError);
});

test('сквозной сценарий через обработчики', async () => {
  await freshWorldEmpty();
  const admin = (t, chat) => onMessage(msg(1, t, chat));
  await admin('/bank_add Сбербанк | Сбер, СберБанк Онлайн');
  await admin('/exchanger_add Alpha | 1 | 95,5');
  await admin('/payee_add 1 | ИП Иванов Иван Иванович | 770000000001');
  await admin('/member_add 1 10 lead');
  await admin('/member_add 1 11 support');
  await admin('/bind 1', { id: -1001, type: 'supergroup' });
  await onMessage(msg(10, '/account_add 1 +7 912 345-67-89, Сбер'));
  await onMessage(msg(77, '/account_add 1 +7 900 000-00-00, Сбер'));
  assert.ok(sent((c) => c.chat_id === 10 && c.text?.includes('Счёт №1 добавлен')).length);
  assert.ok(sent((c) => c.chat_id === 77 && c.text?.includes('только руководитель')).length);

  await onMessage(msg(500, '1 000,00'));
  const offer = sent((c) => c.chat_id === -1001 && c.text?.startsWith('Новая заявка'))[0];
  const data = offer.reply_markup.inline_keyboard[0][0].callback_data;
  await onCallback(cb(11, data, -1001));
  assert.equal((await order(1)).status, S.issued);

  files.set('FILE1', fixture('ok_sber_1000.pdf'));
  await onMessage(msg(500, undefined, undefined, { document: { file_id: 'FILE1', mime_type: 'application/pdf', file_size: 3000 } }));
  assert.equal((await order(1)).status, S.receiptMatched);
  await onCallback(cb(11, 'cf:1:1', -1001));
  assert.equal((await order(1)).status, S.accepted);

  await onMessage(msg(1, '/orders'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('№1 1 000,00 ₽ — Принята')).length);
});

test('новый пользователь автоматически становится клиентом', async () => {
  await onMessage({ message_id: 1, from: { id: 777, is_bot: false, first_name: 'Пётр' }, chat: { id: 777, type: 'private' }, text: '/start' });
  const c = await db.get('SELECT * FROM clients WHERE tg_id = 777');
  assert.equal(c.name, 'Пётр');
  assert.equal(c.kind, 'own');
  assert.ok(sent((x) => x.chat_id === 777 && x.text.includes('сумму')).length);
  await onMessage(msg(777, '2000'));
  assert.ok(await db.get("SELECT id FROM orders WHERE client_id = :c", { ':c': c.id }));
});

test('админ, участник команды и отключённый клиент не регистрируются', async () => {
  await onMessage(msg(11, '/start'));
  await onMessage(msg(1, 'привет'));
  assert.equal(await db.get('SELECT * FROM clients WHERE tg_id IN (1, 11)'), null);
  await db.run('UPDATE clients SET active = 0 WHERE tg_id = 500');
  await onMessage(msg(500, '1000'));
  assert.equal(await db.get('SELECT id FROM orders'), null);
});

async function freshWorldEmpty() {
  const { resetDb } = await import('./fake-sdk/db.js');
  const schema = await import('../tgcloud/schema.js');
  resetDb(schema);
  calls.length = 0;
}
