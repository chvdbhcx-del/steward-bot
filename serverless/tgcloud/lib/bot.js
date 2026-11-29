// Маршрутизация входящих обновлений.
import { api } from 'sdk';
import { q, byId, audit } from './store.js';
import { S } from './status.js';
import { isAdmin, MAX_PDF_BYTES } from './config.js';
import { formatPhone, parseAmount, phone10 } from './normalize.js';
import * as sv from './services.js';
import * as ui from './ui.js';
import { adminCommand } from './admin.js';

function parseCommand(text) {
  const m = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text || '');
  return m ? { cmd: m[1].toLowerCase(), args: (m[2] || '').trim() } : null;
}

const parsePhoneBank = (s) => {
  const i = s.lastIndexOf(',');
  if (i < 0) return null;
  const p = phone10(s.slice(0, i));
  return p ? [p, s.slice(i + 1).trim()] : null;
};

async function leadCommand(cmd, args, msg) {
  const me = msg.from.id;
  if (cmd === 'accounts') {
    const exs = await sv.leadExchangers(me);
    if (!exs.length) return { text: 'Вы не руководитель команды ни одного обменника.' };
    const payees = await q.all(`SELECT * FROM payees WHERE active = 1 AND exchanger_id IN (${exs.map((e) => Number(e.id)).join(',')})`);
    for (const p of payees) {
      const accs = await q.all('SELECT a.*, b.name AS bank_name FROM accounts a JOIN banks b ON b.id = a.bank_id WHERE payee_id = :p ORDER BY a.id', { ':p': p.id });
      const lines = [`Получатель №${p.id}: ${p.receipt_name}`];
      const buttons = [];
      for (const a of accs) {
        lines.push(`  счёт №${a.id}: ${formatPhone(a.phone10)}, ${a.bank_name} — ${a.status}`);
        if (a.status === 'active') buttons.push({ text: `Отключить №${a.id}`, callback_data: `ac:${a.id}:0` });
        if (a.status === 'disabled') buttons.push({ text: `Включить №${a.id}`, callback_data: `ac:${a.id}:1` });
      }
      const rows = [];
      for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
      await ui.send(msg.chat.id, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
    }
    const banks = await q.all('SELECT name FROM banks ORDER BY name');
    return { text: 'Добавить счёт: /account_add <№ получателя> +7 912 345-67-89, Сбербанк\n' +
      'Изменить счёт: /account_edit <№ счёта> +7 912 345-67-89, Сбербанк\n' +
      `Банки: ${banks.map((b) => b.name).join(', ')}\nПолучателя (ЮЛ или ИП) меняет только сотрудник сети.` };
  }
  if (cmd === 'account_add' || cmd === 'account_edit') {
    const m = /^(\d+)\s+([\s\S]+)$/.exec(args);
    const pb = m ? parsePhoneBank(m[2]) : null;
    if (!pb) return { text: `Формат: /${cmd} <№ ${cmd === 'account_add' ? 'получателя' : 'счёта'}> +7 912 345-67-89, Сбербанк` };
    const bank = await sv.findBank(pb[1]);
    if (!bank) return { text: 'Не нашёл банк. Список банков: /accounts' };
    try {
      if (cmd === 'account_add') {
        const payee = await byId('payees', Number(m[1]));
        if (!payee) return { text: 'Получатель не найден.' };
        const id = await sv.addAccount(payee, pb[0], bank, me, { byAdmin: isAdmin(me) });
        await ui.toAdmins(`Добавлен счёт №${id}: ${formatPhone(pb[0])}, ${bank.name}, получатель «${payee.receipt_name}».`);
        return { text: `Счёт №${id} добавлен и активен.` };
      }
      const acc = await byId('accounts', Number(m[1]));
      if (!acc) return { text: 'Счёт не найден.' };
      await sv.editAccount(acc, pb[0], bank, me);
      await ui.toAdmins(`Счёт №${acc.id} изменён: ${formatPhone(pb[0])}, ${bank.name}.`);
      return { text: `Счёт №${acc.id} обновлён. Уже взятые заявки остаются на старых реквизитах.` };
    } catch (e) {
      if (e instanceof sv.UserError) return { text: e.message };
      throw e;
    }
  }
  return null;
}

/**
 * Клиент — любой, кто пишет боту в личку и не имеет другой роли
 * (не сотрудник сети и не участник команды обменника). Регистрируется
 * автоматически при первом сообщении. Отключённый через /client_off
 * автоматически не восстанавливается.
 */
async function resolveClient(from) {
  const existing = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': from.id });
  if (existing) return existing.active ? existing : null;
  if (isAdmin(from.id)) return null;
  if (await q.get('SELECT id FROM team_members WHERE tg_id = :t', { ':t': from.id })) return null;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || (from.username ? '@' + from.username : String(from.id));
  await q.run('INSERT INTO clients (tg_id, name, kind, active) VALUES (:t, :n, :k, 1) ON CONFLICT(tg_id) DO NOTHING', { ':t': from.id, ':n': name, ':k': 'own' });
  const client = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': from.id });
  await audit(from.id, 'client_auto_registered', 'client', client.id, { name, username: from.username || null });
  return client;
}

export async function onMessage(msg) {
  await sv.tick();
  if (!msg.from || msg.from.is_bot) return;
  const isPrivate = msg.chat.type === 'private';
  const c = parseCommand(msg.text);

  if (c && isAdmin(msg.from.id)) {
    const reply = await adminCommand(c.cmd, c.args, msg);
    if (reply !== null) return ui.send(msg.chat.id, reply);
  }
  if (!isPrivate) return; // в чатах обменников бот работает только кнопками

  if (c) {
    const r = await leadCommand(c.cmd, c.args, msg);
    if (r) return ui.send(msg.chat.id, r.text);
  }

  const client = await resolveClient(msg.from);
  if (c?.cmd === 'start') {
    if (client) return ui.send(msg.chat.id, 'Напишите сумму в рублях, например: 15000');
    const isMember = await q.get('SELECT id FROM team_members WHERE tg_id = :t', { ':t': msg.from.id });
    if (isMember) return ui.send(msg.chat.id, 'Вы в команде обменника. Счета: /accounts');
    return ui.send(msg.chat.id, 'Доступ к боту закрыт. Обратитесь к сотруднику сети.');
  }
  if (!client) return;

  if (msg.document) {
    const order = await sv.latestOpenOrder(client);
    if (!order) return ui.send(msg.chat.id, 'Нет заявки, которая ждёт чек.');
    const d = msg.document;
    if (d.mime_type !== 'application/pdf' || (d.file_size || 0) > MAX_PDF_BYTES) return ui.send(msg.chat.id, 'Пришлите чек в формате PDF (до 10 МБ).');
    const bytes = await api.getFileContent(d.file_id);
    await sv.handleReceipt(order, d.file_id, bytes);
    return;
  }

  if (msg.text && !c) {
    const amount = parseAmount(msg.text);
    if (amount === null) return ui.send(msg.chat.id, 'Не понял сумму. Напишите число, например: 15000');
    const busy = await q.get('SELECT * FROM orders WHERE client_id = :c AND status IN (:a, :b)', { ':c': client.id, ':a': S.awaiting, ':b': S.issued });
    if (busy) return ui.send(msg.chat.id, `У вас уже есть активная заявка №${busy.id} (${busy.status}).`);
    await ui.send(msg.chat.id, 'Создаю заявку, ищу реквизиты…');
    await sv.createOrder(client, amount);
  }
}

const TAKE_TEXT = {
  ok: 'Заявка ваша, реквизиты отправлены клиенту.',
  not_member: 'Вы не в команде этого обменника.',
  moved: 'Заявка уже передана другому обменнику.',
  taken: 'Заявку уже взяли.',
  bad_account: 'Этот счёт сейчас недоступен.',
};

export async function onCallback(cb) {
  await sv.tick();
  const [kind, x, y] = String(cb.data || '').split(':');
  const id = Number(x), flag = y === '1';
  const user = cb.from.id;

  if (kind === 'tk') {
    const r = await sv.takeOrder(id, Number(y), user, cb.message.chat.id);
    return ui.answer(cb, TAKE_TEXT[r], r !== 'ok');
  }
  if (kind === 'cf') {
    const order = await byId('orders', id);
    const err = order ? await sv.teamConfirm(order, user, flag) : 'Заявка не найдена.';
    if (err) return ui.answer(cb, err, true);
    await ui.dropButtons(cb.message);
    return ui.answer(cb, 'Записано.');
  }
  if (kind === 'rv') {
    if (!isAdmin(user)) return ui.answer(cb, 'Только для сотрудника сети.', true);
    const order = await byId('orders', id);
    const err = order ? await sv.adminDecide(order, user, flag) : 'Заявка не найдена.';
    if (err) return ui.answer(cb, err, true);
    await ui.dropButtons(cb.message);
    return ui.answer(cb, flag ? 'Принято.' : 'Отклонено.');
  }
  if (kind === 'ac') {
    const acc = await byId('accounts', id);
    if (!acc) return ui.answer(cb, 'Счёт не найден.', true);
    try {
      await sv.setAccountEnabled(acc, flag, user);
    } catch (e) {
      if (e instanceof sv.UserError) return ui.answer(cb, e.message, true);
      throw e;
    }
    await ui.toAdmins(`Счёт №${acc.id} ${flag ? 'включён' : 'отключён'} руководителем команды.`);
    return ui.answer(cb, 'Готово. Обновите список: /accounts');
  }
  return ui.answer(cb, '');
}

export async function onAnyUpdate() {
  await sv.tick();
}
