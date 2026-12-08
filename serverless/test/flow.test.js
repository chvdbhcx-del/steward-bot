import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshWorld, calls, files, fixture, db, sent } from './helpers.js';
import * as sv from '../tgcloud/lib/services.js';
import { onMessage, onCallback, onMyChatMember } from '../tgcloud/lib/bot.js';
import * as ui from '../tgcloud/lib/ui.js';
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
  assert.ok(sent((c) => c.method === 'sendMessage' && c.chat_id === 500 && c.text.includes('СБП: <code>+79123456789</code>')).length);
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

test('получатель без ИНН (старая запись) не выдаётся кнопкой счёта', async () => {
  await db.run('UPDATE payees SET inn = NULL WHERE id = :p', { ':p': w.p1 });
  await newOrder();
  const offer = sent((c) => c.chat_id === -1001 && c.text?.includes('Новая заявка'))[0];
  assert.ok(offer);
  const cbs = buttons(offer).map((b) => b.callback_data).filter(Boolean);
  assert.ok(!cbs.some((d) => d.startsWith('tk:')));
  assert.ok(cbs.includes('tkm:1'));
});

test('обменник без активных счетов получает заявку с кнопкой ручного ввода', async () => {
  await db.run("UPDATE accounts SET status = 'disabled' WHERE id = :a", { ':a': w.a1 });
  await newOrder();
  const offer = sent((c) => c.chat_id === -1001 && c.text?.includes('Новая заявка'))[0];
  assert.ok(offer);
  const cbs = buttons(offer).map((b) => b.callback_data).filter(Boolean);
  assert.ok(!cbs.some((d) => d.startsWith('tk:')));
  assert.ok(cbs.includes('tkm:1'));
});

async function issued(amount = 100000) {
  const id = await newOrder(amount);
  await sv.takeOrder(id, w.a1, 11, -1001);
  return order(id);
}

const pdf = (id) => ({ fileId: id, kind: 'document', isPdf: true });

test('чек уходит команде, команда подтверждает поступление', async () => {
  const o = await issued();
  await sv.handleReceipt(o, pdf('f1'), fixture('ok_sber_1000.pdf'));
  assert.equal((await order(o.id)).status, S.receiptReceived);
  const card = sent((c) => c.method === 'sendDocument' && c.chat_id === -1001)[0];
  assert.match(card.caption, /Должно поступить: <b>1 000,00 ₽<\/b>/);
  assert.match(card.caption, /ИП Иванов Иван Иванович/);
  assert.doesNotMatch(card.caption, /Подсказка/); // автоматический разбор выключен
  assert.equal(card.parse_mode, 'HTML');
  assert.deepEqual(card.reply_markup.inline_keyboard[0].map((x) => x.callback_data), [`cf:${o.id}:1`, `cf:${o.id}:0`]);
  assert.equal(await sv.teamConfirm(await order(o.id), 21, true), 'Вы не в команде этого обменника.');
  assert.equal(await sv.teamConfirm(await order(o.id), 11, true), null);
  assert.equal((await order(o.id)).status, S.accepted);
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Оплата подтверждена')).length);
});

test('чек, где сумма не совпадает, всё равно проверяет команда', async () => {
  const o = await issued();
  await sv.handleReceipt(o, pdf('f'), fixture('wrong_amount.pdf'));
  assert.equal((await order(o.id)).status, S.receiptReceived);
  assert.equal(sent((c) => c.chat_id === 1 && c.method === 'sendDocument').length, 0);
});

test('«Не поступили» → сотрудник сети решает', async () => {
  const o = await issued();
  await sv.handleReceipt(o, pdf('f'), fixture('image_only.pdf'));
  await sv.teamConfirm(await order(o.id), 11, false);
  assert.equal((await order(o.id)).status, S.adminReview);
  assert.match(sent((c) => c.method === 'sendDocument' && c.chat_id === 1)[0].caption, /не видит поступления/);
  await sv.adminDecide(await order(o.id), 1, false);
  assert.equal((await order(o.id)).status, S.rejected);
});

test('скриншот чека пересылается фото', async () => {
  const o = await issued();
  files.set('PH', new Uint8Array([1, 2, 3]));
  await onMessage(msg(500, undefined, undefined, { photo: [{ file_id: 'PHs', file_unique_id: 'u1' }, { file_id: 'PH', file_unique_id: 'u2', file_size: 3 }] }));
  assert.equal((await order(o.id)).status, S.receiptReceived);
  assert.ok(sent((c) => c.method === 'sendPhoto' && c.chat_id === -1001 && c.photo === 'PH').length);
});

test('подсказка разбора PDF включается настройкой', async () => {
  const cfg = await import('../tgcloud/lib/config.js');
  assert.equal(cfg.RECEIPT_AUTO_HINT, false);
});

test('повторный чек помечается для команды', async () => {
  const o1 = await issued();
  await sv.handleReceipt(o1, pdf('f'), fixture('ok_sber_1000.pdf'));
  await sv.teamConfirm(await order(o1.id), 11, true);
  const o2 = await issued();
  await sv.handleReceipt(o2, pdf('f2'), fixture('ok_sber_1000.pdf'));
  assert.equal((await order(o2.id)).status, S.receiptReceived);
  const card = sent((c) => c.method === 'sendDocument' && c.chat_id === -1001).at(-1);
  assert.match(card.caption, new RegExp(`уже присылали по заявке №${o1.id}`));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('уже был')).length);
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
  await sv.handleReceipt(await order(o.id), pdf('f'), fixture('ok_sber_1000.pdf'));
  assert.match(sent((c) => c.method === 'sendDocument' && c.chat_id === -1001)[0].caption, /912 345-67-89/);
});

test('любой сотрудник команды правит счета своей команды, чужой — нет', async () => {
  const payee = await db.get('SELECT * FROM payees WHERE id = :p', { ':p': w.p1 });
  const id = await sv.addAccount(payee, '9998887766', { id: w.tbank, name: 'Т-Банк' }, 11);
  const acc = await db.get('SELECT * FROM accounts WHERE id = :a', { ':a': id });
  await sv.editAccount(acc, '9998887700', { id: w.tbank }, 10);
  await sv.setAccountEnabled(acc, false, 11);
  assert.equal((await db.get('SELECT status FROM accounts WHERE id = :a', { ':a': id })).status, 'disabled');
  await assert.rejects(() => sv.addAccount(payee, '9998887766', { id: w.tbank }, 21), sv.UserError);
  await assert.rejects(() => sv.editAccount(acc, '9998887766', { id: w.tbank }, 21), sv.UserError);
});

test('сквозной сценарий через обработчики', async () => {
  await freshWorldEmpty();
  const admin = (t, chat) => onMessage(msg(1, t, chat));
  await admin('/exchanger_add Alpha | 1 | 95,5');
  await admin('/payee_add 1 | Иванов Иван Иванович | 770000000082');
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('только юрлицо или ИП')).length);
  await admin('/payee_add 1 | ИП Иванов Иван Иванович | 770000000001');
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('ИНН неверный')).length);
  await admin('/payee_add 1 | ИП Иванов Иван Иванович | 770000000082');
  await admin('/member_add 1 10 lead');
  await admin('/member_add 1 11 support');
  await admin('/bind 1', { id: -1001, type: 'supergroup' });
  await onMessage(msg(10, '/account_add 1 +7 912 345-67-89, Сбер'));
  await onMessage(msg(77, '/account_add 1 +7 900 000-00-00, Сбер'));
  assert.ok(sent((c) => c.chat_id === 10 && c.text?.includes('Счёт №1 добавлен')).length);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM accounts')).n, 1); // посторонний счёт не добавил

  // новый клиент без проекта: сначала выбор проекта, заявка не создаётся
  await onMessage(msg(500, '1 000,00\nСбер'));
  assert.equal(await db.get('SELECT id FROM orders'), null);
  const pick = sent((c) => c.chat_id === 500 && c.text?.includes('Выберите проект')).at(-1);
  await onCallback(cbm(500, pick.reply_markup.inline_keyboard[0][0].callback_data));
  await onMessage(msg(500, '1 000,00\nСбер'));
  const offer = sent((c) => c.chat_id === -1001 && c.text?.includes('Новая заявка'))[0];
  const data = offer.reply_markup.inline_keyboard[0][0].callback_data;
  await onCallback(cb(11, data, -1001));
  assert.equal((await order(1)).status, S.issued);

  files.set('FILE1', fixture('ok_sber_1000.pdf'));
  await onMessage(msg(500, undefined, undefined, { document: { file_id: 'FILE1', mime_type: 'application/pdf', file_size: 3000 } }));
  assert.equal((await order(1)).status, S.receiptReceived);
  await onCallback({ ...cb(11, 'cf:1:1', -1001), from: { id: 11, first_name: 'Саппорт' } });
  assert.match(sent((c) => c.method === 'editMessageCaption').at(-1).caption, /Деньги поступили<\/b> — Саппорт/);
  assert.equal((await order(1)).status, S.accepted);

  await onMessage(msg(1, '/orders'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('№1 1 000,00 ₽ — Принята')).length);
});

test('новый пользователь автоматически становится клиентом', async () => {
  await onMessage({ message_id: 1, from: { id: 777, is_bot: false, first_name: 'Пётр' }, chat: { id: 777, type: 'private' }, text: '/start' });
  const c = await db.get('SELECT * FROM clients WHERE tg_id = 777');
  assert.equal(c.name, 'Пётр');
  assert.equal(c.kind, 'own');
  // перед началом работы — выбор проекта из начального перечня
  const pick = sent((x) => x.chat_id === 777 && x.text?.includes('Выберите проект')).at(-1);
  assert.deepEqual(pick.reply_markup.inline_keyboard.flat().map((b) => b.text), ['DEP MIDL', 'DEP BLK', 'MIDL', 'BLK']);
  await onMessage(msg(777, '2000\nСбер'));
  assert.equal(await db.get('SELECT id FROM orders'), null);
  await onCallback(cbm(777, `pj:${w.projects['DEP BLK']}`));
  assert.equal((await db.get('SELECT project_id FROM clients WHERE tg_id = 777')).project_id, w.projects['DEP BLK']);
  assert.ok(sent((x) => x.chat_id === 777 && x.text?.includes('Ваш проект: <b>DEP BLK</b>') && x.text.includes('сумму')).length);
  await onMessage(msg(777, '2000\nСбер'));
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

// ---------- приглашения и меню ----------

const cbm = (from, data, extra = {}) => ({ id: 'q', from: { id: from, first_name: `U${from}` }, data, message: { message_id: 77, chat: { id: from } }, ...extra });
const lastEdit = () => calls.filter((c) => c.method === 'editMessageText').at(-1);
const buttons = (m) => m.reply_markup.inline_keyboard.flat();
const press = async (from, text) => {
  const e = lastEdit() || calls.filter((c) => c.method === 'sendMessage' && c.chat_id === from && c.reply_markup?.inline_keyboard).at(-1);
  const bt = buttons(e).find((x) => x.text.includes(text));
  assert.ok(bt, `нет кнопки «${text}» среди: ${buttons(e).map((x) => x.text).join(' | ')}`);
  await onCallback(cbm(from, bt.callback_data));
};

test('сотрудник команды приглашает коллегу ссылкой', async () => {
  await onCallback(cbm(11, `a:inv:${w.ex1}`));
  const inv = await db.get('SELECT * FROM invites');
  assert.equal(inv.role, 'member');
  assert.match(lastEdit().text, new RegExp(`/join ${inv.code}`));
  // клиент 500 принимает приглашение: перестаёт быть клиентом
  await onMessage({ message_id: 1, from: { id: 500, is_bot: false, first_name: 'Аня' }, chat: { id: 500, type: 'private' }, text: `/start inv_${inv.code}` });
  assert.equal((await db.get('SELECT role FROM team_members WHERE tg_id = 500')).role, 'member');
  assert.equal((await db.get('SELECT active FROM clients WHERE tg_id = 500')).active, 0);
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('Аня')).length);
  // повторно ссылка не работает
  await onMessage({ message_id: 1, from: { id: 600, is_bot: false, first_name: 'Ник' }, chat: { id: 600, type: 'private' }, text: `/join ${inv.code}` });
  assert.ok(sent((c) => c.chat_id === 600 && c.text?.includes('уже использовано')).length);
  assert.equal(await db.get('SELECT * FROM team_members WHERE tg_id = 600'), null);
});

test('просроченное приглашение', async () => {
  const code = await sv.createInvite(w.ex1, 'support', 1);
  await db.run('UPDATE invites SET expires_at = 0');
  await assert.rejects(() => sv.acceptInvite(code, { id: 700, first_name: 'X' }), /Срок/);
});

test('чужой обменник и удаление себя запрещены', async () => {
  await assert.rejects(() => sv.createInvite(w.ex1, 'member', 21), sv.UserError);
  await assert.rejects(() => sv.grantRole(w.ex1, '@someone', 'member', 21), sv.UserError);
  const me = await db.get('SELECT * FROM team_members WHERE tg_id = 11');
  await assert.rejects(() => sv.removeMember(me, 11), /Себя/);
  await assert.rejects(() => sv.removeMember(me, 21), sv.UserError);
});

test('сотрудник команды удаляет коллегу через меню', async () => {
  const m = await db.get('SELECT * FROM team_members WHERE tg_id = 11');
  await onCallback(cbm(10, `m:team:${w.ex1}`));
  assert.match(lastEdit().text, /Команда «Alpha»/);
  // на экране команды отдельной кнопки удаления нет — только профиль
  assert.ok(!buttons(lastEdit()).some((x) => x.text.startsWith('✖')));
  await press(10, '🪪');
  await press(10, 'Убрать из «Alpha»');
  await press(10, 'Да, удалить');
  assert.equal(await db.get('SELECT * FROM team_members WHERE id = :id', { ':id': m.id }), null);
});

test('меню сотрудника сети: обменник, курс, получатель, счёт', async () => {
  await onMessage(msg(1, '/start'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('Панель сотрудника сети')).length);
  await onCallback(cbm(1, 'm:exs'));
  await press(1, 'Добавить обменник');
  await onMessage(msg(1, 'Gamma'));
  await onMessage(msg(1, '97,1'));
  const ex = await db.get("SELECT * FROM exchangers WHERE name = 'Gamma'");
  assert.equal(ex.rate, '97.1');
  assert.equal(ex.priority, 3);
  // получатель: физлицо не принимается
  await onCallback(cbm(1, `i:payee:${ex.id}`));
  await onMessage(msg(1, 'Петров Пётр'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('только юрлицо или ИП')).length);
  await onMessage(msg(1, 'ООО «Гамма»'));
  await onMessage(msg(1, '770000000082'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('У юрлица ИНН из 10 цифр')).length);
  await onMessage(msg(1, '7700000009'));
  const p = await db.get('SELECT * FROM payees WHERE exchanger_id = :e', { ':e': ex.id });
  assert.equal(p.inn, '7700000009');
  // счёт: телефон текстом, банк кнопкой
  await onCallback(cbm(1, `i:accadd:${p.id}`));
  await onMessage(msg(1, '+7 999 111-22-33'));
  const picker = calls.filter((c) => c.method === 'sendMessage' && c.chat_id === 1).at(-1);
  const sber = buttons(picker).find((x) => x.text === 'Сбербанк');
  await onCallback(cbm(1, sber.callback_data));
  const acc = await db.get('SELECT * FROM accounts WHERE payee_id = :p', { ':p': p.id });
  assert.equal(acc.phone10, '9991112233');
  assert.equal(acc.status, 'active');
  // приостановка счёта — только сеть
  await onCallback(cbm(1, `a:susp:${acc.id}`));
  assert.equal((await db.get('SELECT status FROM accounts WHERE id = :a', { ':a': acc.id })).status, 'suspended');
});

test('сотрудник команды меняет курс, чужой — нет', async () => {
  await onCallback(cbm(11, `i:rate:${w.ex1}`));
  await onMessage(msg(11, 'сто'));
  assert.ok(sent((c) => c.chat_id === 11 && c.text?.includes('Не похоже на курс')).length);
  await onMessage(msg(11, '99,9'));
  assert.equal((await db.get('SELECT rate FROM exchangers WHERE id = :e', { ':e': w.ex1 })).rate, '99.9');
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('99.9')).length); // сеть уведомлена
  await onCallback(cbm(21, `i:rate:${w.ex1}`));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'));
  assert.equal(await db.get('SELECT * FROM dialogs WHERE tg_id = 21'), null);
});

test('сотрудник другой команды не видит чужие счета', async () => {
  await onCallback(cbm(11, `m:accs:${w.ex1}`));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data.startsWith('m:ac:')));
  await onCallback(cbm(21, `m:accs:${w.ex1}`));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'));
  await onCallback(cbm(21, `m:ac:${w.a1}`));
  assert.ok(calls.filter((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.').length >= 2);
});

test('экраны заявок и клиентов открываются', async () => {
  await issued();
  for (const f of ['today', 'review', 'team', 'open']) {
    await onCallback(cbm(1, `m:ord:${f}`));
    assert.match(lastEdit().text, /Заявки/);
  }
  await onCallback(cbm(1, 'm:ord:open'));
  assert.match(lastEdit().text, /№\d+ · 1 000,00 ₽ · Реквизиты выданы · Alpha/);
  await onCallback(cbm(1, 'm:cl'));
  assert.match(lastEdit().text, /1 всего · 1 активный/);
});

test('«Клиенты»: папки по проектам, клиенты кнопками, сотрудники отдельно', async () => {
  // 40 активных клиентов в BLK, 2 отключённых, 1 без проекта; сотрудник обменника 11 и сотрудник сети 1 тоже записаны в clients
  for (let i = 0; i < 40; i++) {
    await db.run("INSERT INTO clients (tg_id, name, kind, active, project_id) VALUES (:t, :n, 'own', 1, :p)", { ':t': 1000 + i, ':n': `Клиент${i}`, ':p': w.projects.BLK });
    await db.run('INSERT INTO people (tg_id, name, username, seen_at) VALUES (:t, :n, :u, :s)', { ':t': 1000 + i, ':n': `Клиент${i}`, ':u': `user${i}`, ':s': 100 + i });
  }
  await db.run("INSERT INTO clients (tg_id, name, kind, active) VALUES (2000, 'Отключённый', 'own', 0), (2001, 'Отключённый2', 'own', 0), (2002, 'Безпроекта', 'own', 1)");
  await db.run("INSERT INTO clients (tg_id, name, kind, active) VALUES (11, 'Саппорт', 'own', 1), (1, 'Админ', 'own', 1)");
  await db.run("INSERT INTO people (tg_id, name, username, seen_at) VALUES (11, 'Саппорт Альфы', 'alpha_sup', 1)");

  // экран папок: только счётчики, без списка людей в тексте
  await onCallback(cbm(1, 'm:cl'));
  let m = lastEdit();
  assert.match(m.text, /44 всего · 42 активных · 2 отключено/);
  assert.doesNotMatch(m.text, /Клиент39|Саппорт|Админ/);
  let bs = buttons(m);
  assert.ok(bs.some((x) => x.text === '📁 BLK · 40' && x.callback_data === `m:clf:p${w.projects.BLK}:0`));
  assert.ok(bs.some((x) => x.text === '📁 DEP MIDL · 1'));
  assert.ok(bs.some((x) => x.text === '❔ Без проекта · 1' && x.callback_data === 'm:clf:p0:0'));
  assert.ok(bs.some((x) => x.text === '⛔ Отключённые · 2' && x.callback_data === 'm:clf:off:0'));
  assert.ok(bs.some((x) => x.text === '🕒 Все по активности · 42'));
  assert.ok(!bs.some((x) => x.callback_data.startsWith('m:pf:')));
  assert.ok(!bs.some((x) => /Обменники|Сеть/.test(x.text)));

  // внутри проекта: кнопки по 2 в ряд, 20 на странице, недавние первыми
  await onCallback(cbm(1, `m:clf:p${w.projects.BLK}:0`));
  m = lastEdit();
  assert.match(m.text, /BLK<\/b> · 40 клиентов/);
  assert.match(m.text, /стр\. 1 из 2/);
  assert.doesNotMatch(m.text, /Клиент39/);
  bs = buttons(m);
  assert.equal(bs.filter((x) => x.callback_data.startsWith('m:pf:')).length, 20);
  assert.equal(bs[0].callback_data, 'm:pf:1039');
  assert.equal(m.reply_markup.inline_keyboard[0].length, 2);
  assert.ok(bs.some((x) => x.callback_data === `m:clf:p${w.projects.BLK}:1` && x.text === '▶️'));
  assert.ok(bs.some((x) => x.callback_data === 'm:cl'));
  await onCallback(cbm(1, `m:clf:p${w.projects.BLK}:99`));
  assert.match(lastEdit().text, /стр\. 2 из 2/);

  await onCallback(cbm(1, 'm:clf:p0:0'));
  bs = buttons(lastEdit());
  assert.deepEqual(bs.filter((x) => x.callback_data.startsWith('m:pf:')).map((x) => x.callback_data), ['m:pf:2002']);

  await onCallback(cbm(1, 'm:clf:off:0'));
  m = lastEdit();
  assert.match(m.text, /Отключённые<\/b> · 2 клиента/);
  assert.ok(buttons(m).some((x) => x.text === '⛔ Отключённый2'));

  await onCallback(cbm(1, 'm:clf:all:0'));
  assert.match(lastEdit().text, /Все клиенты<\/b> · 42 клиента/);

  // сотрудники — с главной, отдельно от клиентов
  await onCallback(cbm(1, 'm:home'));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === 'm:stf'));
  await onCallback(cbm(1, 'm:stf'));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === 'm:stx:0'));
  await onCallback(cbm(1, 'm:stx:0'));
  m = lastEdit();
  assert.match(m.text, /Команды обменников/);
  assert.ok(buttons(m).some((x) => x.text === '🏪 Alpha · Саппорт Альфы' && x.callback_data === 'm:pf:11'));
  await onCallback(cbm(1, 'm:stn:0'));
  assert.ok(buttons(lastEdit()).some((x) => x.text.startsWith('🛠 U1') || x.text.startsWith('🛠 ID 1')));

  // профиль клиента: заявки за кнопкой, назад — в папку проекта
  await onCallback(cbm(1, 'm:pf:1039'));
  bs = buttons(lastEdit());
  assert.ok(bs.some((x) => x.callback_data === 'm:clord:1039'));
  assert.ok(bs.some((x) => x.callback_data === 'a:clt:1039' && x.text === '⛔ Отключить'));
  assert.ok(bs.some((x) => x.callback_data === `m:clf:p${w.projects.BLK}:0` && x.text === '⬅️ BLK'));
  await onCallback(cbm(1, 'm:clord:1039'));
  assert.match(lastEdit().text, /Заявки · Клиент39<\/b>/);
  await onCallback(cbm(1, 'm:pf:2000'));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === 'm:clf:off:0'));
});

test('«Клиенты»: список видит только сотрудник сети', async () => {
  for (const who of [500, 11, 10]) {
    for (const scr of ['m:cl', 'm:clf:p0:0', 'm:clf:off:0', 'm:clf:all:0', 'm:stf', 'm:stx:0', 'm:stn:0', 'm:clord:1']) {
      calls.length = 0;
      await onCallback(cbm(who, scr));
      assert.equal(calls.filter((c) => c.method === 'editMessageText').length, 0, `${who} ${scr}`);
      assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'), `${who} ${scr}`);
    }
  }
});

// ---------- роль по @username ----------

const myProf = () => calls.filter((c) => c.chat_id === 500 && c.text?.startsWith('🪪 <b>')).at(-1);
const pmu = (id, text, username) => ({ message_id: 1, from: { id, is_bot: false, first_name: 'Дима', username }, chat: { id, type: 'private' }, text });

test('роль по @username: человек ещё не писал боту — включится при первом сообщении', async () => {
  await onCallback(cbm(11, `i:mbr:${w.ex1}`));
  await onMessage(msg(11, '@Dima_Support'));
  const p = await db.get('SELECT * FROM pending_roles');
  assert.equal(p.username, 'dima_support');
  assert.equal(p.role, 'member');
  assert.ok(sent((c) => c.chat_id === 11 && c.text?.includes('ещё не писал боту')).length);
  await onCallback(cbm(11, `m:team:${w.ex1}`));
  assert.match(lastEdit().text, /Ждут первого сообщения боту[\s\S]*@dima_support/);
  // человек с другим username не получает роль
  await onMessage(pmu(801, 'привет', 'someone_else'));
  assert.equal(await db.get('SELECT * FROM team_members WHERE tg_id = 801'), null);
  // нужный человек пишет боту
  await onMessage(pmu(800, '/start', 'dima_SUPPORT'));
  assert.equal((await db.get('SELECT role FROM team_members WHERE tg_id = 800')).role, 'member');
  assert.equal(await db.get('SELECT * FROM clients WHERE tg_id = 800'), null);
  assert.ok(sent((c) => c.chat_id === 800 && c.text?.includes('Вы в команде «Alpha»')).length);
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('теперь в команде')).length);
  assert.ok((await db.get('SELECT used_by FROM pending_roles')).used_by === 800);
});

test('роль по @username: человек уже писал боту — роль сразу', async () => {
  await onMessage(pmu(900, 'привет', 'known_user'));
  assert.ok(await db.get('SELECT id FROM clients WHERE tg_id = 900'));
  await onMessage(msg(1, `/member_add ${w.ex1} @known_user`));
  assert.ok(sent((c) => c.chat_id === 1 && c.text === 'Готово.').length);
  assert.equal((await db.get('SELECT role FROM team_members WHERE tg_id = 900')).role, 'member');
  assert.equal((await db.get('SELECT active FROM clients WHERE tg_id = 900')).active, 0);
  assert.equal(await db.get('SELECT * FROM pending_roles'), null);
});

test('роль по @username: права, формат, отмена, срок', async () => {
  await assert.rejects(() => sv.grantRole(w.ex1, '@new_one', 'member', 21), sv.UserError);
  await assert.rejects(() => sv.grantRole(w.ex1, 'не username', 'support', 10), /@username/);
  await sv.grantRole(w.ex1, 't.me/later_guy', 'support', 10);
  const p = await db.get('SELECT * FROM pending_roles');
  assert.equal(p.username, 'later_guy');
  await onCallback(cbm(10, `a:pdel:${p.id}`));
  assert.equal(await db.get('SELECT * FROM pending_roles'), null);
  await sv.grantRole(w.ex1, '@late_guy', 'support', 1);
  await db.run('UPDATE pending_roles SET expires_at = 0');
  await onMessage(pmu(950, '/start', 'late_guy'));
  assert.equal(await db.get('SELECT * FROM team_members WHERE tg_id = 950'), null);
});

// ---------- профиль ----------

test('профиль клиента: кнопка, статистика, активная заявка', async () => {
  const o = await issued();
  await sv.handleReceipt(o, pdf('f'), fixture('ok_sber_1000.pdf'));
  await sv.teamConfirm(await order(o.id), 11, true);
  await issued(250000);
  await onMessage(msg(500, '🪪 Профиль'));
  const p = myProf();
  assert.match(p.text, /Обменяно: <b>1 000 ₽<\/b>/);
  assert.ok(p.text.split('\n').length <= 6); // коротко
  assert.ok(!buttons(p).some((x) => x.callback_data.startsWith('a:')));
  await onCallback(cbm(500, 'm:my'));
  assert.match(lastEdit().text, /№2 · 2 500 ₽ · реквизиты выданы/);
  assert.match(lastEdit().text, /№1 · 1 000 ₽ · ждёт выплаты/);
  // приветствие клиента: профиль кнопкой под сообщением, постоянной клавиатуры нет
  calls.length = 0;
  await onMessage(msg(500, '/start'));
  const hello = calls.find((c) => c.chat_id === 500 && c.text?.includes('Напишите сумму'));
  assert.deepEqual(hello.reply_markup.inline_keyboard, [[{ text: '🪪 Профиль', callback_data: 'm:pf:500' }]]);
  assert.ok(!calls.some((c) => c.reply_markup?.keyboard));
});

test('старая клавиатура внизу экрана убирается, её кнопки ещё работают', async () => {
  // Сотрудник команды (11) нажал старую «☰ Меню»: подсказка без кнопок убирает клавиатуру, затем меню
  calls.length = 0;
  await onMessage(msg(11, '☰ Меню'));
  const own = calls.filter((c) => c.method === 'sendMessage' && c.chat_id === 11);
  assert.deepEqual(own[0].reply_markup, { remove_keyboard: true });
  assert.ok(own.at(-1).reply_markup?.inline_keyboard?.length);
  // /start сотрудника: первое сообщение убирает клавиатуру, второе — главное меню
  calls.length = 0;
  await onMessage(msg(11, '/start'));
  const st = calls.filter((c) => c.method === 'sendMessage' && c.chat_id === 11);
  assert.deepEqual(st[0].reply_markup, { remove_keyboard: true });
  assert.match(st[0].text, /\/menu/);
  assert.ok(st[1].reply_markup?.inline_keyboard?.length);
  // Клиент нажал старую «🪪 Профиль»
  calls.length = 0;
  await onMessage(msg(500, '🪪 Профиль'));
  const cl = calls.filter((c) => c.method === 'sendMessage' && c.chat_id === 500);
  assert.deepEqual(cl[0].reply_markup, { remove_keyboard: true });
  assert.match(cl.at(-1).text, /Обменяно/);
  // Нигде больше не отправляется постоянная клавиатура
  assert.ok(!calls.some((c) => c.reply_markup?.keyboard));
});

test('в группах клавиатура не трогается', async () => {
  calls.length = 0;
  await ui.html(-100500, 'тест');
  assert.equal(calls.at(-1).reply_markup, undefined);
});

test('клиент не видит чужой профиль', async () => {
  await onCallback(cbm(500, 'm:pf:11'));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'));
});

test('профиль сотрудника команды: роль и работа', async () => {
  const o = await issued();
  await sv.handleReceipt(o, pdf('f'), fixture('ok_sber_1000.pdf'));
  await sv.teamConfirm(await order(o.id), 11, true);
  await onMessage(msg(11, '/profile'));
  const p = calls.filter((c) => c.chat_id === 11 && c.text?.includes('Мой профиль')).at(-1);
  assert.match(p.text, /сотрудник команды · Alpha/);
  assert.match(p.text, /Взял заявок: 1/);
  assert.match(p.text, /Проверил чеков: 1/);
  // у сотрудника команды в профиле нет «Обновить», только «Главное меню»
  assert.ok(!buttons(p).some((x) => x.text.includes('Обновить')));
  await onCallback(cbm(1, 'm:pf:11'));
  assert.ok(buttons(lastEdit()).some((x) => x.text.includes('Обновить')));
  // коллега открывает профиль и может убрать из команды
  await onCallback(cbm(10, 'm:pf:11'));
  assert.ok(buttons(lastEdit()).some((x) => x.text.includes('Убрать из «Alpha»')));
  // сотрудник другого обменника — нет
  await onCallback(cbm(10, 'm:pf:21'));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'));
});

test('сотрудник сети ищет пользователя и отключает клиента из профиля', async () => {
  await onMessage({ message_id: 1, from: { id: 500, is_bot: false, first_name: 'Мария', username: 'maria_k' }, chat: { id: 500, type: 'private' }, text: 'привет' });
  await onCallback(cbm(1, 'i:find'));
  await onMessage(msg(1, '@nobody_here'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('Не нашёл')).length);
  await onMessage(msg(1, '@Maria_K'));
  const p = calls.filter((c) => c.chat_id === 1 && c.text?.includes('Профиль')).at(-1);
  assert.match(p.text, /@maria_k/);
  assert.match(p.text, /🟢 клиент/);
  await onCallback(cbm(1, 'a:clt:500'));
  assert.equal((await client()).active, 0);
  assert.match(lastEdit().text, /доступ отключён/);
});

// ---------- выплаты USDT ----------

async function accepted(amount = 100000) {
  const o = await issued(amount);
  await sv.handleReceipt(o, pdf(`f${o.id}`), new Uint8Array([o.id, 1, 2]));
  await sv.teamConfirm(await order(o.id), 11, true);
  return order(o.id);
}

test('принятая заявка → карточка выплаты у сети → клиент получает уведомление', async () => {
  const o = await accepted(1550000); // 15 500 ₽ по курсу 95.50
  const card = calls.filter((c) => c.chat_id === 1 && c.text?.includes('К выплате')).at(-1);
  assert.match(card.text, /К выплате: <b>162\.30 USDT<\/b>/);
  assert.equal(card.reply_markup.inline_keyboard[0][0].callback_data, `po:${o.id}`);
  // не сотрудник сети подтвердить не может
  await onCallback({ ...cbm(10, `po:${o.id}`, 10), message: { message_id: 5, chat: { id: 10 }, text: 'x' } });
  assert.equal(await sv.payoutOf(o.id), null);
  await onCallback({ ...cbm(1, `po:${o.id}`), message: { message_id: 5, chat: { id: 1 }, text: card.text } });
  const p = await sv.payoutOf(o.id);
  assert.equal(p.usdt, '162.30');
  assert.equal(p.confirmed_by, 1);
  const note = calls.filter((c) => c.chat_id === 500 && c.text?.includes('Отправлено')).at(-1);
  assert.match(note.text, /<b>Отправлено 162\.30 USDT<\/b>/);
  assert.match(note.text, new RegExp(`Заявка №${o.id}`));
  assert.match(lastEdit().text, /Выплачено 162\.30 USDT/);
  // повторно нельзя
  await assert.rejects(() => sv.confirmPayout(o, 1), /уже подтверждена/);
});

test('выплата с другой суммой и хешем через ввод; профиль показывает USDT', async () => {
  const o1 = await accepted(100000);
  const o2 = await accepted(200000);
  await onCallback(cbm(1, `m:pf:500`));
  assert.match(lastEdit().text, /Получено USDT: <b>0\.00<\/b>/);
  assert.match(lastEdit().text, /Ждёт выплаты: 2 заявки/);
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `m:po:${o1.id}`));
  await onCallback(cbm(1, `i:po:${o1.id}`));
  await onMessage(msg(1, 'abc'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('Сумма USDT указана неверно')).length);
  await onMessage(msg(1, '10,5 0xdeadbeef'));
  const p = await sv.payoutOf(o1.id);
  assert.equal(p.usdt, '10.5');
  assert.equal(p.tx, '0xdeadbeef');
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('<code>0xdeadbeef</code>')).length);
  await onMessage(msg(500, '🪪 Профиль'));
  const prof = myProf();
  assert.match(prof.text, /Обменяно: <b>3 000 ₽<\/b> · получено <b>10\.50 USDT<\/b>/);
  assert.match(prof.text, /Ждёт выплаты: 20\.94 USDT/);
  await onCallback(cbm(500, 'm:my'));
  assert.match(lastEdit().text, new RegExp(`№${o1.id} · 1 000 ₽ · 💸 10\\.5 USDT`));
  assert.match(lastEdit().text, new RegExp(`№${o2.id} · 2 000 ₽ · ждёт выплаты`));
});

test('выплата по непринятой заявке запрещена; фильтр «К выплате»', async () => {
  const o = await issued();
  await assert.rejects(() => sv.confirmPayout(o, 1), /рано/);
  const a = await accepted();
  await onCallback(cbm(1, 'm:ord:payout'));
  assert.match(lastEdit().text, new RegExp(`№${a.id} `));
  assert.doesNotMatch(lastEdit().text, new RegExp(`№${o.id} `));
  await onCallback(cbm(1, 'm:home'));
  assert.match(lastEdit().text, /Ждут выплаты USDT: <b>1<\/b>/);
});

// ---------- скриншот выплаты ----------

const photoMsg = (from, fileId, caption) => ({ message_id: 2, from: { id: from, is_bot: false }, chat: { id: from, type: 'private' }, photo: [{ file_id: `${fileId}_s`, file_unique_id: 'u1', file_size: 100 }, { file_id: fileId, file_unique_id: 'u2', file_size: 2000 }], ...(caption ? { caption } : {}) });
const docMsg = (from, fileId, mime, name) => ({ message_id: 3, from: { id: from, is_bot: false }, chat: { id: from, type: 'private' }, document: { file_id: fileId, file_unique_id: 'd1', file_size: 3000, mime_type: mime, file_name: name } });

test('после «Выплачено» сотрудник сети прикладывает скриншот — он уходит клиенту', async () => {
  const o = await accepted(1550000);
  const card = calls.filter((c) => c.chat_id === 1 && c.text?.includes('К выплате')).at(-1);
  await onCallback({ ...cbm(1, `po:${o.id}`), message: { message_id: 5, chat: { id: 1 }, text: card.text } });
  // под вердиктом — кнопка «Приложить скриншот»
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `i:pp:${o.id}`));
  await onCallback(cbm(1, `i:pp:${o.id}`));
  assert.match(lastEdit().text, /скриншот или фото выплаты/);
  // текст вместо картинки — просим картинку
  await onMessage(msg(1, 'вот'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('Нужна картинка')).length);
  // PDF не принимаем
  await onMessage(docMsg(1, 'pdf1', 'application/pdf', 'a.pdf'));
  assert.equal((await sv.payoutOf(o.id)).proof_file_id, null);
  // фото принимаем: сохраняется самое крупное, клиенту уходит фото с подписью
  await onMessage(photoMsg(1, 'shot1'));
  const p = await sv.payoutOf(o.id);
  assert.equal(p.proof_file_id, 'shot1');
  assert.equal(p.proof_kind, 'photo');
  assert.equal(p.proof_by, 1);
  const toClient = sent((c) => c.method === 'sendPhoto' && c.chat_id === 500).at(-1);
  assert.equal(toClient.photo, 'shot1');
  assert.match(toClient.caption, new RegExp(`Подтверждение выплаты · заявка №${o.id}`));
  assert.match(toClient.caption, /162\.30 USDT/);
  // в чат обменника скриншот не уходит (на нём кошелёк клиента)
  assert.equal(sent((c) => (c.method === 'sendPhoto' || c.method === 'sendDocument') && c.chat_id === -1001 && c.photo === 'shot1').length, 0);
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('приложен и отправлен клиенту')).length);
  // экран выплаты: отметка и кнопки «Скриншот» / «Заменить»
  await onCallback(cbm(1, `m:po:${o.id}`));
  assert.match(lastEdit().text, /Скриншот выплаты приложен/);
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `pps:${o.id}`));
  assert.ok(buttons(lastEdit()).some((x) => x.text.includes('Заменить')));
  await onCallback(cbm(1, `pps:${o.id}`));
  assert.equal(sent((c) => c.method === 'sendPhoto' && c.chat_id === 1).at(-1).photo, 'shot1');
  // замена картинкой-файлом
  await onCallback(cbm(1, `i:pp:${o.id}`));
  await onMessage(docMsg(1, 'shot2', 'image/png', 'tx.png'));
  const p2 = await sv.payoutOf(o.id);
  assert.equal(p2.proof_file_id, 'shot2');
  assert.equal(p2.proof_kind, 'document');
  assert.equal(sent((c) => c.method === 'sendDocument' && c.chat_id === 500).at(-1).document, 'shot2');
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('заменён')).length);
});

test('«Другая сумма или хеш» с картинкой: подпись — сумма и хеш, выплата и скриншот разом', async () => {
  const o = await accepted(100000);
  await onCallback(cbm(1, `i:po:${o.id}`));
  await onMessage(photoMsg(1, 'shot3', '10,5 0xabc'));
  const p = await sv.payoutOf(o.id);
  assert.equal(p.usdt, '10.5');
  assert.equal(p.tx, '0xabc');
  assert.equal(p.proof_file_id, 'shot3');
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Отправлено 10.5 USDT')).length);
  assert.equal(sent((c) => c.method === 'sendPhoto' && c.chat_id === 500).at(-1).photo, 'shot3');
  // без подписи — сумма по курсу
  const o2 = await accepted(200000);
  await onCallback(cbm(1, `i:po:${o2.id}`));
  await onMessage(photoMsg(1, 'shot4'));
  assert.equal((await sv.payoutOf(o2.id)).usdt, sv.usdtDue(o2));
  // выплата без скриншота по-прежнему работает текстом
  const o3 = await accepted(300000);
  await onCallback(cbm(1, `i:po:${o3.id}`));
  await onMessage(msg(1, '5'));
  assert.equal((await sv.payoutOf(o3.id)).proof_file_id, null);
  assert.ok(buttons(sent((c) => c.chat_id === 1 && c.text?.includes(`заявке №${o3.id} подтверждена`)).at(-1)).some((x) => x.callback_data === `i:pp:${o3.id}`));
});

test('скриншот: только сотрудник сети, только к подтверждённой выплате', async () => {
  const o = await accepted();
  const img = { fileId: 'x', kind: 'photo' };
  await assert.rejects(() => sv.attachPayoutProof(o, 1, img), /Сначала подтвердите выплату/);
  await sv.confirmPayout(o, 1);
  await assert.rejects(() => sv.attachPayoutProof(o, 11, img), /сотрудник сети/);
  await assert.rejects(() => sv.attachPayoutProof(o, 1, { fileId: 'p', kind: 'document', isPdf: true }), /Нужна картинка/);
  // участник команды не может открыть шаг и не видит скриншот
  await onCallback(cbm(11, `i:pp:${o.id}`));
  assert.equal(calls.filter((c) => c.method === 'editMessageText' && c.chat_id === 11).length, 0);
  await sv.attachPayoutProof(o, 1, img);
  await onCallback(cbm(11, `pps:${o.id}`));
  assert.equal(sent((c) => c.method === 'sendPhoto' && c.chat_id === 11).length, 0);
  // фото от сотрудника вне шага ввода ничего не прикладывает
  await onMessage(photoMsg(1, 'stray'));
  assert.equal((await sv.payoutOf(o.id)).proof_file_id, 'x');
});

// ---------- бот только в чатах команд ----------

const added = (chatId, from, status = 'member') => ({ chat: { id: chatId, type: 'supergroup', title: 'Левый чат' }, from: { id: from, first_name: 'X' }, new_chat_member: { status } });

test('посторонний добавил бота в чат — бот выходит и сообщает сети', async () => {
  await onMyChatMember(added(-2000, 777));
  assert.ok(calls.some((c) => c.method === 'leaveChat' && c.chat_id === -2000));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('посторонний чат')).length);
});

test('сотрудник сети добавил бота — бот ждёт привязку; привязанный чат не трогает', async () => {
  await onMyChatMember(added(-2001, 1));
  assert.ok(!calls.some((c) => c.method === 'leaveChat'));
  assert.ok(sent((c) => c.chat_id === -2001 && c.text?.includes('/bind')).length);
  await onMessage(msg(1, '/start bind_' + w.ex2, { id: -2001, type: 'supergroup' }));
  assert.equal((await db.get('SELECT chat_id FROM exchangers WHERE id = :e', { ':e': w.ex2 })).chat_id, -2001);
  await onMyChatMember(added(-1001, 777, 'administrator'));
  assert.ok(!calls.some((c) => c.method === 'leaveChat'));
});

test('сообщение в непривязанном чате — бот выходит', async () => {
  await onMessage(msg(11, 'привет', { id: -2002, type: 'group', title: 'Старый чат' }));
  assert.ok(calls.some((c) => c.method === 'leaveChat' && c.chat_id === -2002));
  await onMessage(msg(11, 'привет', { id: -1001, type: 'supergroup' }));
  assert.ok(!calls.some((c) => c.method === 'leaveChat' && c.chat_id === -1001));
});

// ---------- кошелёк USDT ----------

test('выплата: проект клиента в карточке, в записи и в уведомлении; обменник проект не видит', async () => {
  await onMessage(msg(500, '🪪 Профиль'));
  const p = myProf();
  assert.match(p.text, /📁 Проект: <b>DEP MIDL<\/b>/);
  assert.ok(!buttons(p).some((x) => /wal|pj/.test(x.callback_data))); // клиент сам проект не меняет
  const o = await accepted();
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Оплата подтверждена') && c.text.includes('проект <b>DEP MIDL</b>')).length);
  const card = calls.filter((c) => c.chat_id === 1 && c.text?.includes('К выплате')).at(-1);
  assert.match(card.text, /📁 Проект: <b>DEP MIDL<\/b>/);
  assert.doesNotMatch(card.text, /Кошел/);
  await sv.confirmPayout(o, 1);
  assert.equal((await sv.payoutOf(o.id)).project, 'DEP MIDL');
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Отправлено') && c.text.includes('проект <b>DEP MIDL</b>')).length);
  // в чат обменника — только сумма, без проекта и клиента
  const exNote = sent((c) => c.chat_id === -1001 && c.text?.includes('Выплата по')).at(-1);
  assert.doesNotMatch(exNote.text, /DEP MIDL|Клиент/);
  // после переименования проекта прошлая выплата хранит старое название
  await sv.renameProject(await db.get('SELECT * FROM projects WHERE id = :p', { ':p': w.projects['DEP MIDL'] }), 'DEP MID', 1);
  await onCallback(cbm(1, `m:po:${o.id}`));
  assert.match(lastEdit().text, /Проект: <b>DEP MIDL<\/b>/);
});

test('клиент без проекта: заявка не создаётся, но чек по уже открытой заявке принимается', async () => {
  const o = await issued();
  await db.run('UPDATE clients SET project_id = NULL WHERE id = :c', { ':c': w.client });
  await onMessage(msg(500, undefined, undefined, { photo: [{ file_id: 'PH1', file_unique_id: 'u1', file_size: 1000 }] }));
  assert.equal((await order(o.id)).status, S.receiptReceived);
  await sv.teamConfirm(await order(o.id), 11, true);
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('Проект клиента не выбран')).length);
  await db.run('UPDATE orders SET status = :s', { ':s': S.rejected });
  await onMessage(msg(500, '3000\nСбер'));
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM orders')).n, 1);
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Выберите проект')).length);
  // /start тоже ведёт на выбор проекта
  await onMessage(msg(500, '/start'));
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Добро пожаловать') && c.text.includes('Выберите проект')).length);
});

test('сменить проект клиента может только сотрудник сети', async () => {
  // клиент повторно выбрать не может
  await onCallback(cbm(500, `pj:${w.projects.BLK}`));
  assert.equal((await client()).project_id, w.projects['DEP MIDL']);
  assert.ok(sent((c) => c.method === 'answerCallbackQuery' && c.show_alert && c.text.includes('сотрудник сети')).length);
  // сотрудник команды обменника — тоже нет
  await onCallback(cbm(10, `a:pjset:500:${w.projects.BLK}`));
  assert.equal((await client()).project_id, w.projects['DEP MIDL']);
  // сотрудник сети: профиль клиента → «Сменить проект» → BLK
  await onCallback(cbm(1, 'm:pf:500'));
  assert.match(lastEdit().text, /📁 Проект: <b>DEP MIDL<\/b>/);
  await press(1, 'Сменить проект');
  assert.match(lastEdit().text, /Сейчас: <b>DEP MIDL<\/b>/);
  await press(1, 'DEP BLK');
  assert.equal((await client()).project_id, w.projects['DEP BLK']);
  assert.match(lastEdit().text, /📁 Проект: <b>DEP BLK<\/b>/);
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Сотрудник сети сменил ваш проект: <b>DEP BLK</b>')).length);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'client_project_changed' AND actor = 1"));
  // отключённый проект назначить нельзя
  await db.run('UPDATE projects SET active = 0 WHERE id = :p', { ':p': w.projects.MIDL });
  await assert.rejects(sv.setClientProject(await client(), w.projects.MIDL, 1), /недоступен/);
});

test('сотрудник сети ведёт перечень проектов: добавить, переименовать, отключить, удалить', async () => {
  // команда обменника и клиент перечень не видят
  await onCallback(cbm(10, 'm:pjs'));
  assert.ok(sent((c) => c.method === 'answerCallbackQuery' && c.show_alert).length);
  await onCallback(cbm(1, 'm:home'));
  await press(1, 'Проекты');
  assert.match(lastEdit().text, /🟢 DEP MIDL · клиентов: 1/);
  assert.match(lastEdit().text, /🟢 BLK · клиентов: 0/);
  // добавить
  await press(1, 'Добавить проект');
  await onMessage(msg(1, '  dep   midl '));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('уже есть')).length);
  await onMessage(msg(1, 'NEW ONE'));
  const neu = await db.get("SELECT * FROM projects WHERE name = 'NEW ONE'");
  assert.ok(neu && neu.active === 1);
  // переименовать
  await onCallback(cbm(1, `i:pjren:${neu.id}`));
  await onMessage(msg(1, 'x'.repeat(40)));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('длиннее')).length);
  await onMessage(msg(1, 'NEW TWO'));
  assert.equal((await db.get('SELECT name FROM projects WHERE id = :i', { ':i': neu.id })).name, 'NEW TWO');
  // удалить проект без клиентов
  await onCallback(cbm(1, `m:pj:${neu.id}`));
  await press(1, 'Удалить');
  assert.equal(await db.get('SELECT id FROM projects WHERE id = :i', { ':i': neu.id }), null);
  // проект с клиентами не удаляется, кнопки «Удалить» нет
  await onCallback(cbm(1, `m:pj:${w.projects['DEP MIDL']}`));
  assert.ok(!buttons(lastEdit()).some((x) => x.text.includes('Удалить')));
  await assert.rejects(sv.deleteProject(await db.get('SELECT * FROM projects WHERE id = :i', { ':i': w.projects['DEP MIDL'] }), 1), /переведите/);
  // отключить: его нет в выборе, а клиенту этого проекта бот предложит выбрать другой
  await press(1, 'Отключить');
  assert.equal((await db.get('SELECT active FROM projects WHERE id = :i', { ':i': w.projects['DEP MIDL'] })).active, 0);
  await onMessage(msg(500, '1000\nСбер'));
  assert.equal(await db.get('SELECT id FROM orders'), null);
  const pick = sent((c) => c.chat_id === 500 && c.text?.includes('Выберите проект')).at(-1);
  assert.deepEqual(buttons(pick).map((x) => x.text), ['DEP BLK', 'MIDL', 'BLK']);
  await onCallback(cbm(500, `pj:${w.projects['DEP MIDL']}`));
  assert.equal((await client()).project_id, w.projects['DEP MIDL']);
  await onCallback(cbm(500, `pj:${w.projects.MIDL}`));
  assert.equal((await client()).project_id, w.projects.MIDL);
  // начальный перечень записывается один раз: удалённые проекты не возвращаются
  await db.run('DELETE FROM projects');
  sv.resetProjectsCache();
  assert.deepEqual(await sv.allProjects(), []);
});

test('отмена ввода', async () => {
  await onCallback(cbm(10, `i:rate:${w.ex1}`));
  await onCallback(cbm(10, 'x'));
  await onMessage(msg(10, '50'));
  assert.equal((await db.get('SELECT rate FROM exchangers WHERE id = :e', { ':e': w.ex1 })).rate, '95.50');
});

test('сообщения экранируют HTML', async () => {
  await db.run("UPDATE clients SET name = '<b>x</b>' WHERE tg_id = 500");
  const o = await issued();
  await sv.handleReceipt(o, pdf('f'), fixture('ok_sber_1000.pdf'));
  await sv.teamConfirm(await db.get('SELECT * FROM orders WHERE id = :i', { ':i': o.id }), 10, false);
  const toAdmin = sent((c) => c.method === 'sendDocument' && c.chat_id === 1);
  assert.match(toAdmin[0].caption, /&lt;b&gt;x&lt;\/b&gt;/);
});

test('чек в чате обменника не показывает, какой клиент его прислал; сотрудник сети видит', async () => {
  const o = await issued();
  await sv.handleReceipt(o, pdf('f'), fixture('ok_sber_1000.pdf'));
  const team = sent((c) => c.method === 'sendDocument' && c.chat_id === -1001)[0].caption;
  assert.doesNotMatch(team, /Клиент:|ID 500/);
  await sv.teamConfirm(await db.get('SELECT * FROM orders WHERE id = :i', { ':i': o.id }), 10, false);
  const admin = sent((c) => c.method === 'sendDocument' && c.chat_id === 1)[0].caption;
  assert.match(admin, /👤 Клиент: Клиент \(ID 500\)/);
});

async function freshWorldEmpty() {
  const { resetDb } = await import('./fake-sdk/db.js');
  const schema = await import('../tgcloud/schema.js');
  resetDb(schema);
  (await import('../tgcloud/lib/banks.js')).resetBanksCache();
  sv.resetProjectsCache();
  calls.length = 0;
}

test('заявка «сумма + банк»: приходит обменнику без счёта в этом банке с ручным вводом и по очереди со счётом', async () => {
  assert.deepEqual((await import('../tgcloud/lib/normalize.js')).parseRequest('15 000 ₽ Сбер'), { amount: 1500000, bank: 'Сбер' });
  await onMessage(msg(500, '15000\nТинькофф'));
  // Alpha (приоритет 1) получает заявку с ручным вводом, без кнопки Сбербанка
  const offer1 = sent((c) => c.chat_id === -1001 && c.text?.includes('Новая заявка')).at(-1);
  assert.ok(offer1);
  assert.match(offer1.text, /Клиент платит из: <b>Т-Банк<\/b>/);
  assert.ok(!buttons(offer1).some((b) => b.callback_data?.startsWith('tk:')));
  assert.ok(buttons(offer1).some((b) => b.callback_data === 'tkm:1'));
  // После таймаута заявка переходит в Beta, где есть сохранённый счёт в Т-Банке
  await age(OFFER_TIMEOUT_SEC + 1);
  await sv.tick();
  const offer2 = sent((c) => c.chat_id === -1002 && c.text?.includes('Новая заявка')).at(-1);
  assert.ok(offer2);
  assert.ok(buttons(offer2).some((b) => b.callback_data === `tk:1:${w.a2}`));
  assert.equal(await sv.takeOrder(1, w.a2, 21, -1002), 'ok');
});

test('заявка без банка: бот предлагает банки из справочника кнопками', async () => {
  await onMessage(msg(500, '15000'));
  assert.equal(await db.get('SELECT id FROM orders'), null);
  const ask = sent((c) => c.chat_id === 500 && c.text?.includes('Из какого банка')).at(-1);
  const names = buttons(ask).map((x) => x.text);
  assert.ok(names.includes('Сбербанк') && names.includes('Т-Банк') && names.includes('Почта Банк'));
  await onMessage(msg(500, '15000\nБанк Рога и Копыта'));
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Не знаю банк «Банк Рога и Копыта»')).length);
  const sber = buttons(ask).find((x) => x.text === 'Сбербанк');
  await onCallback(cbm(500, sber.callback_data));
  const o = await order(1);
  assert.equal(o.amount, 1500000);
  assert.equal((await sv.orderBank(1)).name, 'Сбербанк');
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('Клиент платит из: <b>Сбербанк</b>')).length);
});

test('банк без сохранённых счетов и обменник без чатов', async () => {
  await db.run("UPDATE accounts SET status = 'disabled' WHERE id = :a", { ':a': w.a2 });
  // Заявка в Почта Банк создаётся и уходит первому обменнику с ручным вводом
  await onMessage(msg(500, '15000\nПочта'));
  const o = await order(1);
  assert.equal(o.status, S.awaiting);
  assert.equal((await sv.orderBank(1)).name, 'Почта Банк');
  const offer = sent((c) => c.chat_id === -1001 && c.text?.includes('Новая заявка')).at(-1);
  assert.ok(offer && !buttons(offer).some((b) => b.callback_data?.startsWith('tk:')));
  // Если все обменники отключены — свободных реквизитов нет
  await db.run('UPDATE exchangers SET active = 0');
  await onMessage(msg(500, '15000\nСбер'));
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('Сейчас нет свободных реквизитов')).length);
});

test('сотрудник команды сам заводит получателя ООО/ИП, сеть получает уведомление', async () => {
  await onCallback(cbm(11, `m:accs:${w.ex1}`));
  await press(11, 'Получатель (ООО / ИП)');
  await onMessage(msg(11, 'Петров Пётр'));
  assert.ok(sent((c) => c.chat_id === 11 && c.text?.includes('только юрлицо или ИП')).length);
  await onMessage(msg(11, 'ООО «Альфа Обмен»'));
  await onMessage(msg(11, '7700000009'));
  const p = await db.get("SELECT * FROM payees WHERE inn = '7700000009' AND exchanger_id = :e", { ':e': w.ex1 });
  assert.equal(p.active, 1);
  const note = sent((c) => c.chat_id === 1 && c.text?.includes('завела получателя')).at(-1);
  assert.ok(note && buttons(note).some((x) => x.callback_data === `a:pyon:${p.id}`));
  // повторный ИНН не заводится
  await assert.rejects(sv.addPayee(w.ex1, 'ООО Другое', '7700000009', 11), /уже есть/);
  // чужая команда не может
  await assert.rejects(sv.addPayee(w.ex1, 'ООО Чужое', '7700000009', 21), /сотрудник команды/);
  // команда отключает, включает только сеть
  await sv.setPayeeActive(p, false, 11);
  await assert.rejects(sv.setPayeeActive(p, true, 11), /сотрудник сети/);
  await sv.setPayeeActive(p, true, 1);
  assert.equal((await db.get('SELECT active FROM payees WHERE id = :p', { ':p': p.id })).active, 1);
});

test('чек PDF без mime_type (по имени файла) принимается так же, как скриншот', async () => {
  await onMessage(msg(500, '1000\nСбер'));
  await sv.takeOrder(1, w.a1, 11, -1001);
  await onMessage(msg(500, undefined, undefined, { document: { file_id: 'D2', file_name: 'чек.docx', mime_type: 'application/msword', file_size: 3000 } }));
  assert.ok(sent((c) => c.chat_id === 500 && c.text?.includes('PDF, скриншот или фото')).length);
  files.set('D1', fixture('ok_sber_1000.pdf'));
  await onMessage(msg(500, undefined, undefined, { document: { file_id: 'D1', file_unique_id: 'd1', file_name: 'чек.pdf', mime_type: 'application/octet-stream', file_size: 3000 } }));
  assert.equal((await order(1)).status, S.receiptReceived);
  assert.ok(sent((c) => c.method === 'sendDocument' && c.chat_id === -1001).length);
});

test('профиль клиента у сети: имя — ссылка в Telegram, кнопка «Написать» по @username', async () => {
  await db.run("INSERT INTO people (tg_id, name, username, seen_at) VALUES (500, 'Мария', NULL, 0)");
  await onCallback(cbm(1, 'm:pf:500'));
  assert.match(lastEdit().text, /<a href="tg:\/\/user\?id=500"><b>Мария<\/b><\/a>/);
  assert.ok(!buttons(lastEdit()).some((x) => x.url));
  await db.run("UPDATE people SET username = 'maria_k' WHERE tg_id = 500");
  await onCallback(cbm(1, 'm:pf:500'));
  assert.ok(buttons(lastEdit()).some((x) => x.url === 'https://t.me/maria_k' && x.text.includes('Написать')));
});

test('встроенный справочник банков: синонимы и выбор банка кнопкой при вводе счёта', async () => {
  for (const [raw, name] of [['сбер', 'Сбербанк'], ['Тинькофф', 'Т-Банк'], ['альфа', 'Альфа-Банк'], ['ВТБ', 'ВТБ'], ['Райф', 'Райффайзенбанк'], ['озон', 'Озон Банк']]) {
    assert.equal((await sv.findBank(raw))?.name, name, raw);
  }
  // уже заведённые банки не дублируются
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM banks WHERE name = 'Сбербанк'")).n, 1);
  await onCallback(cbm(11, `i:accadd:${w.p1}`));
  await onMessage(msg(11, '+79031112233'));
  const pick = calls.filter((c) => c.chat_id === 11 && c.reply_markup?.inline_keyboard).at(-1);
  const names = buttons(pick).map((x) => x.text);
  assert.deepEqual(names.slice(0, 4), ['Сбербанк', 'Т-Банк', 'Альфа-Банк', 'ВТБ']);
  assert.ok(names.length > 15);
  // в панели сети больше нет «Банков»
  await onCallback(cbm(1, 'm:home'));
  assert.ok(!buttons(lastEdit()).some((x) => x.text.includes('Банки')));
});

test('карточка обменника короткая, редкие настройки — в «Ещё»', async () => {
  await db.run('UPDATE exchangers SET chat_id = NULL WHERE id = :e', { ':e': w.ex1 });
  await onCallback(cbm(1, `m:ex:${w.ex1}`));
  const card = lastEdit();
  assert.ok(card.text.split('\n').length <= 3);
  assert.match(card.text, /Alpha<\/b> · <b>95\.50<\/b> ₽\/USDT/);
  assert.equal(buttons(card)[0].callback_data, `m:bind:${w.ex1}`); // не привязан — первым делом привязать
  assert.ok(!buttons(card).some((x) => x.callback_data.startsWith('i:prio')));
  await onCallback(cbm(1, `m:exm:${w.ex1}`));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `i:prio:${w.ex1}`));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `a:exon:${w.ex1}`));
  // сотруднику команды «Ещё» не показывается и не открывается
  await onCallback(cbm(10, `m:ex:${w.ex1}`));
  assert.ok(!buttons(lastEdit()).some((x) => x.callback_data.startsWith('m:exm')));
  await onCallback(cbm(10, `m:exm:${w.ex1}`));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'));
});

test('чат команды: /start показывает панель, кнопки ведут в личку на экран реквизитов', async () => {
  const grp = { id: -1001, type: 'supergroup' };
  await onMessage(msg(11, '/start@steward_demo_bot', grp));
  const panel = sent((c) => c.chat_id === -1001 && c.text?.includes('Alpha')).at(-1);
  assert.ok(panel, 'панели нет');
  const urls = buttons(panel).map((x) => x.url);
  assert.ok(urls.includes(`https://t.me/steward_demo_bot?start=accs_${w.ex1}`));
  // посторонний в чате команды панель не получает
  const n = calls.length;
  await onMessage(msg(999, '/menu', grp));
  assert.equal(calls.slice(n).filter((c) => c.method === 'sendMessage').length, 0);
  // кнопка открывает экран счетов в личке, там «➕ Получатель» и «➕ Счёт»
  await onMessage(msg(11, `/start accs_${w.ex1}`));
  const scr = sent((c) => c.chat_id === 11 && c.text?.includes('Счета «Alpha»')).at(-1);
  assert.ok(buttons(scr).some((x) => x.callback_data === `i:payee:${w.ex1}`));
  assert.ok(buttons(scr).some((x) => x.callback_data === `i:accadd:${w.p1}`));
  // чужой обменник по ссылке не открывается
  await onMessage(msg(11, `/start accs_${w.ex2}`));
  assert.ok(sent((c) => c.chat_id === 11 && c.text?.startsWith('⛔')).length);
});

test('после привязки чата команда сразу видит панель', async () => {
  await db.run('UPDATE exchangers SET chat_id = NULL WHERE id = :e', { ':e': w.ex1 });
  await onMessage(msg(1, `/start bind_${w.ex1}`, { id: -1009, type: 'supergroup' }));
  assert.ok(sent((c) => c.chat_id === -1009 && c.text?.includes('Чат привязан')).length);
  assert.ok(sent((c) => c.chat_id === -1009 && c.text?.includes('Реквизиты, курс и коллег')).length);
});

// ---------- произвольный ввод реквизитов командой ----------

test('произвольный ввод реквизитов в чате команды ответом на сообщение бота + чек и выплата', async () => {
  const grp = { id: -1001, type: 'supergroup' };
  await onMessage(msg(500, '5000\nОзон'));
  const offer = sent((c) => c.chat_id === -1001 && c.text?.includes('Новая заявка')).at(-1);
  assert.ok(offer);
  assert.ok(buttons(offer).some((b) => b.callback_data === 'tkm:1'));
  assert.ok(buttons(offer).some((b) => b.url === 'https://t.me/steward_demo_bot?start=req_1'));

  // Посторонний не может запросить ввод
  await onCallback(cb(999, 'tkm:1', -1001));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text?.includes('не в команде')));

  // Сотрудник команды нажимает «Ввести реквизиты»
  await onCallback({ ...cb(11, 'tkm:1', -1001), from: { id: 11, first_name: 'Саппорт' } });
  const prompt = sent((c) => c.chat_id === -1001 && c.reply_markup?.force_reply).at(-1);
  const promptRow = await db.get('SELECT * FROM req_prompts ORDER BY id DESC');
  assert.ok(prompt && prompt.text.includes('заявке №1') && promptRow);

  // Посторонний не может ответить на запрос ввода
  await onMessage(msg(999, 'левая карта', grp, { reply_to_message: { message_id: promptRow.message_id } }));
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('не в команде')).length);
  assert.equal((await order(1)).status, S.awaiting);

  // Обычное сообщение в чате (не reply на prompt) не считается реквизитами
  await onMessage(msg(11, 'кто возьмёт?', grp));
  assert.equal((await order(1)).status, S.awaiting);

  // Слишком длинный текст отклоняется с подсказкой
  await onMessage(msg(11, 'x'.repeat(501), grp, { reply_to_message: { message_id: promptRow.message_id } }));
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('слишком длинные')).length);
  assert.equal((await order(1)).status, S.awaiting);

  // Корректные произвольные реквизиты
  const reqText = '2200 7001 2345 6789\nОзон Банк · Иван И.';
  await onMessage({ ...msg(11, reqText, grp, { reply_to_message: { message_id: promptRow.message_id } }), from: { id: 11, is_bot: false, first_name: 'Саппорт' } });
  const o = await order(1);
  assert.equal(o.status, S.issued);
  assert.equal(o.account_id, null);
  assert.equal(o.issued_phone10, null);
  assert.equal(o.issued_text, reqText);

  // Клиент получил ровно эти реквизиты, в чате закрыт оффер и обновлён prompt
  const toClient = sent((c) => c.chat_id === 500 && c.text?.includes('2200 7001 2345 6789')).at(-1);
  assert.ok(toClient && toClient.text.includes('Озон Банк · Иван И.'));
  assert.match(lastEdit().text, /отправлены клиенту/);

  // Чек: подпись формируется без сбоя на пустом телефоне, «Не поступили» → adminReview тоже без сбоя
  files.set('PH1', new Uint8Array([1, 2, 3]));
  await onMessage(msg(500, undefined, undefined, { photo: [{ file_id: 'PH1', file_unique_id: 'p1', file_size: 3 }] }));
  const card = sent((c) => c.method === 'sendPhoto' && c.chat_id === -1001).at(-1);
  assert.match(card.caption, /2200 7001 2345 6789/);
  await onCallback(cb(11, 'cf:1:0', -1001));
  const rev = sent((c) => c.method === 'sendPhoto' && c.chat_id === 1).at(-1);
  assert.match(rev.caption, /2200 7001 2345 6789/);
  await sv.adminDecide(await order(1), 1, true);
  assert.equal((await order(1)).status, S.accepted);

  // /orders показывает заявку с произвольными реквизитами
  await onMessage(msg(1, '/orders'));
  assert.ok(sent((c) => c.chat_id === 1 && c.text?.includes('2200 7001 2345 6789')).length);
});

test('произвольный ввод реквизитов в личке с ботом и конкурентное взятие', async () => {
  await onMessage(msg(500, '7000\nВТБ'));
  // Сотрудник 11 открывает ввод в личке, сотрудник 10 тоже открывает в личке
  await onMessage(msg(11, '/start req_1'));
  assert.ok(sent((c) => c.chat_id === 11 && c.text?.includes('Реквизиты по заявке №1')).length);
  await onMessage(msg(10, '/start req_1'));

  // Первый отправляет реквизиты — успех
  await onMessage(msg(11, 'Карта 5536 9138 0000 1111, Т-Банк'));
  assert.ok(sent((c) => c.chat_id === 11 && c.text?.includes('отправлены клиенту')).length);
  assert.equal((await order(1)).issued_text, 'Карта 5536 9138 0000 1111, Т-Банк');

  // Второй пытается отправить после первого — не перезаписывает
  await onMessage(msg(10, 'Другие реквизиты'));
  assert.ok(sent((c) => c.chat_id === 10 && c.text?.includes('Заявку уже взяли')).length);
  assert.equal((await order(1)).issued_text, 'Карта 5536 9138 0000 1111, Т-Банк');
});

test('просроченный ответ на prompt после передачи заявки другому обменнику', async () => {
  const grp = { id: -1001, type: 'supergroup' };
  await onMessage(msg(500, '3000\nСбер'));
  await onCallback(cb(11, 'tkm:1', -1001));
  const promptRow = await db.get('SELECT * FROM req_prompts ORDER BY id DESC');

  // Истекает таймаут — заявка переходит в Beta
  await age(OFFER_TIMEOUT_SEC + 1);
  await sv.tick();
  assert.ok(sent((c) => c.chat_id === -1002 && c.text?.includes('Новая заявка')).length);

  // Запоздалый ответ на prompt в Alpha не выдаёт реквизиты
  await onMessage(msg(11, 'Поздние реквизиты', grp, { reply_to_message: { message_id: promptRow.message_id } }));
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('передана другому обменнику')).length);
  assert.equal((await order(1)).status, S.awaiting);
});

test('панель обменника без «Обновить»: обновляется сама и только при изменениях', async () => {
  await onCallback(cbm(11, 'm:home'));
  const panel = lastEdit();
  assert.equal(panel.chat_id, 11);
  assert.ok(!buttons(panel).some((x) => x.text.includes('🔄') || x.text.includes('Обновить')));
  // «Курс» и «Профиль» в одном ряду, без пустого места
  assert.deepEqual(panel.reply_markup.inline_keyboard.at(-1).map((x) => x.text), ['📈 Курс', '🪪 Профиль']);
  const edits11 = () => calls.filter((c) => c.method === 'editMessageText' && c.chat_id === 11 && c.message_id === 77);
  const before = edits11().length;
  // сеть меняет курс — открытая панель сотрудника перерисовывается сама
  await onCallback(cbm(1, `i:rate:${w.ex1}`));
  await onMessage(msg(1, '97.10'));
  assert.equal(edits11().length, before + 1);
  assert.match(edits11().at(-1).text, /97\.10/);
  // ничего не изменилось — повторных правок нет
  await onCallback(cbm(1, 'm:home'));
  await onMessage(msg(500, 'привет'));
  assert.equal(edits11().length, before + 1);
  // сотрудник ушёл с панели на другой экран — его больше не затирает
  await onCallback(cbm(11, `m:accs:${w.ex1}`));
  const n = edits11().length;
  await onCallback(cbm(1, `i:rate:${w.ex1}`));
  await onMessage(msg(1, '98'));
  assert.equal(edits11().length, n);
});

test('панель по /start приходит новым сообщением и тоже обновляется', async () => {
  await onMessage(msg(11, '/start'));
  const sentPanel = sent((c) => c.method === 'sendMessage' && c.chat_id === 11 && c.text?.includes('Alpha')).at(-1);
  assert.ok(sentPanel);
  const row = await db.get('SELECT * FROM panels WHERE chat_id = 11');
  assert.ok(row);
  await onCallback(cbm(1, `i:rate:${w.ex1}`));
  await onMessage(msg(1, '99'));
  const e = calls.filter((c) => c.method === 'editMessageText' && c.chat_id === 11 && c.message_id === row.message_id).at(-1);
  assert.ok(e, 'панель не обновилась');
  assert.match(e.text, /<b>99<\/b>/);
});

test('удаление обменника: подтверждение, скрытие без потери истории, восстановление', async () => {
  // в «Ещё» есть «Удалить», сотруднику команды экран подтверждения недоступен
  await onCallback(cbm(1, `m:exm:${w.ex1}`));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `m:exdc:${w.ex1}`));
  await onCallback(cbm(10, `m:exdc:${w.ex1}`));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Нет доступа.'));
  await onCallback(cbm(10, `a:exdel:${w.ex1}`));
  assert.equal((await db.get('SELECT deleted_at FROM exchangers WHERE id = :e', { ':e': w.ex1 })).deleted_at, null);

  // заявка в работе мешает удалению
  const id = await newOrder();
  assert.equal(await sv.takeOrder(id, w.a1, 11, -1001), 'ok');
  await onCallback(cbm(1, `m:exdc:${w.ex1}`));
  assert.match(lastEdit().text, new RegExp(`незавершённые заявки №${id}`));
  assert.ok(!buttons(lastEdit()).some((x) => x.callback_data === `a:exdel:${w.ex1}`));
  await db.run('UPDATE orders SET status = :s WHERE id = :id', { ':s': S.accepted, ':id': id });

  // подтверждение и удаление
  await onCallback(cbm(1, `m:exdc:${w.ex1}`));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `a:exdel:${w.ex1}`));
  await onCallback(cbm(1, `a:exdel:${w.ex1}`));
  const ex = await db.get('SELECT * FROM exchangers WHERE id = :e', { ':e': w.ex1 });
  assert.ok(ex.deleted_at);
  assert.equal(ex.active, 0);
  assert.equal(ex.chat_id, null);
  assert.equal((await db.get('SELECT active FROM payees WHERE id = :p', { ':p': w.p1 })).active, 0);
  assert.equal((await db.get('SELECT status FROM accounts WHERE id = :a', { ':a': w.a1 })).status, 'disabled');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM team_members WHERE exchanger_id = :e', { ':e': w.ex1 })).n, 0);
  assert.ok(await order(id), 'заявка сохранилась');
  assert.ok(sent((c) => c.chat_id === -1001 && c.text?.includes('удалён')).length);
  // в списке нет, есть «Удалённые»
  const list = buttons(lastEdit());
  assert.ok(!list.some((x) => x.callback_data === `m:ex:${w.ex1}`));
  assert.ok(list.some((x) => x.callback_data === 'm:exdl'));
  // новые заявки идут только в Beta
  calls.length = 0;
  await newOrder();
  assert.equal(sent((c) => c.chat_id === -1001).length, 0);
  assert.equal(sent((c) => c.chat_id === -1002 && c.text?.includes('Новая заявка')).length, 1);
  // бывший сотрудник не видит обменник
  await onCallback(cbm(10, `m:ex:${w.ex1}`));
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && c.text === 'Обменник удалён.'));

  // восстановление: выключен, без чата; получатель остаётся выключенным
  await onCallback(cbm(1, `m:ex:${w.ex1}`));
  assert.ok(buttons(lastEdit()).some((x) => x.callback_data === `a:exrs:${w.ex1}`));
  await onCallback(cbm(1, `a:exrs:${w.ex1}`));
  const back = await db.get('SELECT * FROM exchangers WHERE id = :e', { ':e': w.ex1 });
  assert.equal(back.deleted_at, null);
  assert.equal(back.active, 0);
  assert.equal((await db.get('SELECT active FROM payees WHERE id = :p', { ':p': w.p1 })).active, 0);
});
