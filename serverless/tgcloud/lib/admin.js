// Команды сотрудника сети.
import { q, insert, update, byId, audit, now } from './store.js';
import { S, ALL_STATUSES } from './status.js';
import { formatAmount, formatPhone } from './normalize.js';
import * as sv from './services.js';
import { PENDING_ROLE_TTL_HOURS } from './config.js';

export const HELP = `Текстовые команды сотрудника сети
Всё то же самое есть в меню на кнопках: /menu или кнопка «☰ Меню».

Обменники
/exchanger_add Название | приоритет | курс
/exchangers — список
/exchanger <№> priority <n> | rate <курс> | on | off
/bind <№> — отправить в чате обменника, чтобы привязать чат
/invite <№ обменника> lead|support — ссылка-приглашение
/member_add <№ обменника> <Telegram ID или @username> lead|support
/member_del <№ обменника> <Telegram ID>

Получатели и счета
/payee_add <№ обменника> | Имя как в чеке | ИНН — только ООО/АО/ИП
/payee_off <№ получателя>
/account_add <№ получателя> +7 912 345-67-89, Сбербанк
/account_resume <№ счёта> — снять приостановку

Клиенты
/client_add <Telegram ID> | Имя | own или foreign
/client_off <Telegram ID>

Банки
/bank_add Название | синоним1, синоним2
/bank_syn Название | синоним1, синоним2 — заменить синонимы
/banks

Заявки
/orders — за сегодня (UTC)
/orders status <статус> | client <Telegram ID> | exchanger <№>`;

const pipe = (args, n) => {
  const p = (args || '').split('|').map((x) => x.trim());
  return p.length === n && p.slice(0, n - 1).every(Boolean) ? p : null;
};
const isInt = (s) => /^\d+$/.test(s || '');
const rateOk = (s) => /^\d+([.,]\d+)?$/.test(s || '') && Number(s.replace(',', '.')) > 0;
const syns = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

/** Возвращает текст ответа или null, если команда не админская. */
export async function adminCommand(cmd, args, msg) {
  const me = msg.from.id;
  const chat = msg.chat;
  const a = (args || '').split(/\s+/).filter(Boolean);
  switch (cmd) {
    case 'help':
      return HELP;

    case 'invite': {
      if (a.length !== 2 || !isInt(a[0]) || !['lead', 'support'].includes(a[1])) return 'Формат: /invite <№ обменника> lead|support';
      if (!(await byId('exchangers', Number(a[0])))) return 'Обменник не найден.';
      const c = await sv.createInvite(Number(a[0]), a[1], me);
      return `Приглашение создано. Человек должен отправить боту:\n/join ${c}\nИли откройте меню → Обменники → Команда, там есть готовая ссылка.`;
    }

    case 'exchanger_add': {
      const p = pipe(args, 3);
      if (!p || !isInt(p[1]) || !rateOk(p[2])) return 'Формат: /exchanger_add Название | приоритет | курс';
      const rate = p[2].replace(',', '.');
      const id = await insert('exchangers', { name: p[0], priority: Number(p[1]), rate, active: 1, created_at: now() });
      await insert('rate_history', { exchanger_id: id, rate, changed_by: me, changed_at: now() });
      await audit(me, 'exchanger_added', 'exchanger', id, { name: p[0] });
      return `Обменник №${id} добавлен. Добавьте бота в чат обменника и отправьте там /bind ${id}`;
    }
    case 'bind': {
      if (chat.type !== 'group' && chat.type !== 'supergroup') return 'Команду /bind нужно отправить в чате обменника.';
      const ex = isInt(a[0]) ? await byId('exchangers', Number(a[0])) : null;
      if (!ex) return 'Формат: /bind <№ обменника>';
      await update('exchangers', ex.id, { chat_id: chat.id });
      await audit(me, 'chat_bound', 'exchanger', ex.id, { chat_id: chat.id });
      return `Чат привязан к обменнику «${ex.name}».`;
    }
    case 'exchangers': {
      const rows = await q.all('SELECT * FROM exchangers ORDER BY priority, id');
      return rows.map((e) => `№${e.id} ${e.name}: приоритет ${e.priority}, курс ${e.rate}, ${e.active ? 'активен' : 'отключён'}, чат ${e.chat_id ? 'привязан' : 'не привязан'}`).join('\n') || 'Обменников нет.';
    }
    case 'exchanger': {
      const ex = isInt(a[0]) ? await byId('exchangers', Number(a[0])) : null;
      if (!ex || a.length < 2) return 'Формат: /exchanger <№> priority <n> | rate <курс> | on | off';
      if (a[1] === 'priority' && isInt(a[2])) {
        await update('exchangers', ex.id, { priority: Number(a[2]) });
        await audit(me, 'priority_changed', 'exchanger', ex.id, { old: ex.priority, new: Number(a[2]) });
      } else if (a[1] === 'rate' && rateOk(a[2])) {
        await sv.setRate(ex, a[2].replace(',', '.'), me);
      } else if (a[1] === 'on' || a[1] === 'off') {
        await update('exchangers', ex.id, { active: a[1] === 'on' ? 1 : 0 });
        await audit(me, `exchanger_${a[1]}`, 'exchanger', ex.id);
      } else return 'Не понял параметр.';
      const e = await byId('exchangers', ex.id);
      return `Готово: №${e.id} ${e.name}, приоритет ${e.priority}, курс ${e.rate}, ${e.active ? 'активен' : 'отключён'}.`;
    }
    case 'member_add': {
      if (a.length !== 3 || !isInt(a[0]) || !['lead', 'support'].includes(a[2])) return 'Формат: /member_add <№ обменника> <Telegram ID или @username> lead|support';
      try {
        const r = await sv.grantRole(Number(a[0]), a[1], a[2], me);
        return r.status === 'added'
          ? 'Готово.'
          : `@${r.username} ещё не писал боту. Роль включится, как только он напишет боту (ждём ${PENDING_ROLE_TTL_HOURS} ч).`;
      } catch (e) {
        if (e instanceof sv.UserError) return e.message;
        throw e;
      }
    }
    case 'member_del': {
      if (a.length !== 2 || !isInt(a[0]) || !isInt(a[1])) return 'Формат: /member_del <№ обменника> <Telegram ID>';
      await q.run('DELETE FROM team_members WHERE exchanger_id = :e AND tg_id = :t', { ':e': Number(a[0]), ':t': Number(a[1]) });
      await audit(me, 'member_removed', 'exchanger', Number(a[0]), { tg_id: Number(a[1]) });
      return 'Готово.';
    }
    case 'payee_add': {
      const p = pipe(args, 3);
      if (!p || !isInt(p[0]) || !p[2] || !(await byId('exchangers', Number(p[0])))) return 'Формат: /payee_add <№ обменника> | Имя как в чеке | ИНН';
      try {
        const id = await sv.addPayee(Number(p[0]), p[1], p[2], me);
        return `Получатель №${id} «${p[1]}» добавлен.`;
      } catch (e) {
        if (e instanceof sv.UserError) return e.message;
        throw e;
      }
    }
    case 'payee_off': {
      const p = isInt(a[0]) ? await byId('payees', Number(a[0])) : null;
      if (!p) return 'Формат: /payee_off <№ получателя>';
      await update('payees', p.id, { active: 0 });
      await audit(me, 'payee_off', 'payee', p.id);
      return 'Получатель отключён, его счета больше не выдаются.';
    }
    case 'account_resume': {
      const acc = isInt(a[0]) ? await byId('accounts', Number(a[0])) : null;
      if (!acc) return 'Формат: /account_resume <№ счёта>';
      await sv.setAccountSuspended(acc, false, me);
      return `Счёт №${acc.id} снова активен.`;
    }
    case 'client_add': {
      const p = pipe(args, 3);
      const kind = p ? p[2] || 'own' : null;
      if (!p || !isInt(p[0]) || !['own', 'foreign'].includes(kind)) return 'Формат: /client_add <Telegram ID> | Имя | own или foreign';
      const tg = Number(p[0]);
      const c = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': tg });
      if (c) await update('clients', c.id, { name: p[1], kind, active: 1 });
      const id = c ? c.id : await insert('clients', { tg_id: tg, name: p[1], kind, active: 1 });
      await audit(me, 'client_set', 'client', id, { tg_id: tg, kind });
      return `Клиент «${p[1]}» сохранён.`;
    }
    case 'client_off': {
      const c = isInt(a[0]) ? await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': Number(a[0]) }) : null;
      if (!c) return 'Формат: /client_off <Telegram ID>';
      await update('clients', c.id, { active: 0 });
      await audit(me, 'client_off', 'client', c.id);
      return 'Клиент отключён.';
    }
    case 'bank_add': {
      const p = pipe(args, 2);
      if (!p) return 'Формат: /bank_add Название | синоним1, синоним2';
      if (await q.get('SELECT id FROM banks WHERE name = :n', { ':n': p[0] })) return 'Такой банк уже есть. Синонимы: /bank_syn';
      const id = await insert('banks', { name: p[0], synonyms: JSON.stringify(syns(p[1])) });
      await audit(me, 'bank_added', 'bank', id, { name: p[0] });
      return `Банк «${p[0]}» добавлен.`;
    }
    case 'bank_syn': {
      const p = pipe(args, 2);
      const b = p ? await q.get('SELECT * FROM banks WHERE name = :n', { ':n': p[0] }) : null;
      if (!b) return 'Формат: /bank_syn Название | синоним1, синоним2';
      await update('banks', b.id, { synonyms: JSON.stringify(syns(p[1])) });
      await audit(me, 'bank_synonyms', 'bank', b.id, { old: b.synonyms, new: syns(p[1]) });
      return 'Синонимы обновлены.';
    }
    case 'orders': {
      let where = 'created_at >= :since', params = { ':since': Math.floor(Date.now() / 86400000) * 86400 };
      if (a[0] === 'status' && a.length >= 2) {
        const st = a.slice(1).join(' ');
        if (!ALL_STATUSES.includes(st)) return 'Статусы: ' + ALL_STATUSES.join(', ');
        where = 'status = :s'; params = { ':s': st };
      } else if (a[0] === 'client' && isInt(a[1])) {
        where = 'client_id = (SELECT id FROM clients WHERE tg_id = :t)'; params = { ':t': Number(a[1]) };
      } else if (a[0] === 'exchanger' && isInt(a[1])) {
        where = 'exchanger_id = :e'; params = { ':e': Number(a[1]) };
      } else if (a.length) return 'Формат: /orders [status <статус> | client <Telegram ID> | exchanger <№>]';
      const rows = await q.all(`SELECT * FROM orders WHERE ${where} ORDER BY id DESC LIMIT 50`, params);
      return rows.map((o) => `№${o.id} ${formatAmount(o.amount)} ₽ — ${o.status}` + (o.issued_phone10 ? `, обменник №${o.exchanger_id}, ${formatPhone(o.issued_phone10)}` : '')).join('\n') || 'Заявок нет.';
    }
    default:
      return null;
  }
}

export { S };
