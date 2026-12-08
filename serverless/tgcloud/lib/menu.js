// Меню на кнопках для сотрудника сети и команд обменников.
// Экран — функция, возвращающая { text, markup }. Кнопки меняют экран в том же
// сообщении. Когда нужен ввод текста (курс, телефон, название), бот запоминает
// шаг в таблице dialogs и ждёт следующее сообщение пользователя.
import { api } from 'sdk';
import { q, byId, insert, now, audit } from './store.js';
import { S } from './status.js';
import { isAdmin, ADMIN_IDS, INVITE_TTL_HOURS, PENDING_ROLE_TTL_HOURS, MAX_RECEIPT_BYTES } from './config.js';
import { formatAmount, formatPhone, phone10, payeeKind, legalForm } from './normalize.js';
import * as sv from './services.js';
import { esc, b, code, kb, btn, urlBtn, botUsername } from './ui.js';
import * as ui from './ui.js';
import { allBanks } from './banks.js';

const back = (data, text = '⬅️ Назад') => [btn(text, data)];
const home = () => [btn('🏠 Главное меню', 'm:home')];
const rows2 = (buttons) => {
  const r = [];
  for (let i = 0; i < buttons.length; i += 2) r.push(buttons.slice(i, i + 2));
  return r;
};
const short = (s, n = 22) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));
const rateOk = (s) => /^\d+([.,]\d+)?$/.test(s || '') && Number(s.replace(',', '.')) > 0;
const todayStart = () => Math.floor(Date.now() / 86400000) * 86400;
const ROLE_ICON = { member: '👤', lead: '👤', support: '👤' };

class Denied extends Error {}
const need = (ok, text = 'Нет доступа.') => { if (!ok) throw new Denied(text); };

// ---------- экраны ----------

async function scrHome(user) {
  if (isAdmin(user)) {
    const exs = await q.all('SELECT * FROM exchangers WHERE deleted_at IS NULL');
    const today = await q.get('SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status = :acc THEN amount END), 0) AS sum FROM orders WHERE created_at >= :t', { ':t': todayStart(), ':acc': S.accepted });
    const review = await q.get('SELECT COUNT(*) AS n FROM orders WHERE status = :s', { ':s': S.adminReview });
    const waiting = await q.get('SELECT COUNT(*) AS n FROM orders WHERE status IN (:a, :b)', { ':a': S.receiptReceived, ':b': S.receiptMatched });
    const unpaid = (await sv.unpaidOrders()).length;
    return {
      text: [
        `🛠 ${b('Панель сотрудника сети')}`,
        '',
        `🏪 Обменников: ${exs.filter((e) => e.active).length} активных из ${exs.length}`,
        `📋 Заявок сегодня: ${today.n} · принято ${esc(ui.rub(today.sum))}`,
        `🧾 Чеков у команд на проверке: ${waiting.n}`,
        review.n ? `🛑 Ждут вашего решения: ${b(review.n)}` : '✅ Спорных заявок нет',
        unpaid ? `💸 Ждут выплаты USDT: ${b(unpaid)}` : '💸 Невыплаченных заявок нет',
      ].join('\n'),
      markup: kb([
        unpaid ? [btn('📋 Заявки', 'm:ord:today'), btn(`💸 К выплате (${unpaid})`, 'm:ord:payout')] : [btn('📋 Заявки', 'm:ord:today')],
        [btn('👤 Клиенты', 'm:cl'), btn('🏪 Обменники', 'm:exs')],
        [btn('📁 Проекты', 'm:pjs'), btn('👥 Сотрудники', 'm:stf')],
        [btn('🔎 Найти', 'i:find'), btn('🪪 Профиль', `m:pf:${user}`)],
      ]),
    };
  }
  const exs = await sv.memberExchangers(user);
  if (exs.length === 1) return scrExchanger(user, exs[0].id);
  if (exs.length > 1) {
    return {
      text: `🏪 ${b('Ваши обменники')}\n\nВыберите обменник:`,
      markup: kb([...exs.map((e) => [btn(`${e.active ? '🟢' : '⚪️'} ${e.name}`, `m:ex:${e.id}`)]), [btn('🪪 Мой профиль', `m:pf:${user}`)]]),
    };
  }
  return null;
}

async function scrExchangers(user) {
  need(isAdmin(user));
  const exs = await q.all('SELECT * FROM exchangers WHERE deleted_at IS NULL ORDER BY priority, id');
  const gone = await q.get('SELECT COUNT(*) AS n FROM exchangers WHERE deleted_at IS NOT NULL');
  return {
    text: `🏪 ${b('Обменники')}\n\nПорядок в списке — порядок, в котором обменники получают заявки.` + (exs.length ? '' : '\n\nПока ни одного. Добавьте первый.'),
    markup: kb([
      ...exs.map((e) => [btn(`${e.active ? '🟢' : '⚪️'} ${e.priority}. ${e.name} · ${e.rate}${e.chat_id ? '' : ' · нет чата'}`, `m:ex:${e.id}`)]),
      [btn('➕ Добавить обменник', 'i:exnew')],
      gone.n ? [btn(`🗑 Удалённые · ${gone.n}`, 'm:exdl')] : null,
      home(),
    ]),
  };
}

/** Удалённые обменники: история сохранена, можно вернуть. */
async function scrExchangersDeleted(user) {
  need(isAdmin(user));
  const exs = await q.all('SELECT * FROM exchangers WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC');
  return {
    text: `🗑 ${b('Удалённые обменники')}\n\nЗаявки, чеки и счета этих обменников сохранены. Откройте обменник, чтобы вернуть его.` + (exs.length ? '' : '\n\nУдалённых нет.'),
    markup: kb([
      ...exs.map((e) => [btn(`🗑 ${e.name} · удалён ${ui.dateTime(e.deleted_at)}`, `m:ex:${e.id}`)]),
      back('m:exs', '⬅️ К обменникам'),
    ]),
  };
}

/** Удалённый обменник: только сотруднику сети, с кнопкой «Восстановить». */
function scrExchangerDeleted(ex) {
  return {
    text: [
      `🗑 ${b(ex.name)} · удалён ${esc(ui.dateTime(ex.deleted_at))}`,
      '',
      'Заявки в него не уходят, команды и чата нет, получатели и счета выключены.',
      'История заявок и чеков сохранена.',
    ].join('\n'),
    markup: kb([
      [btn('♻️ Восстановить', `a:exrs:${ex.id}`)],
      back('m:exdl', '⬅️ К удалённым'),
    ]),
  };
}

async function scrExchanger(user, exId) {
  const ex = await byId('exchangers', exId);
  need(ex, 'Обменник не найден.');
  const admin = isAdmin(user);
  if (ex.deleted_at) { need(admin, 'Обменник удалён.'); return scrExchangerDeleted(ex); }
  const role = await sv.memberRole(ex.id, user);
  need(admin || role);
  const manage = admin || !!role;
  const team = await sv.teamOf(ex.id);
  const accs = await q.get("SELECT COUNT(*) AS n FROM accounts a JOIN payees p ON p.id = a.payee_id WHERE p.exchanger_id = :e AND p.active = 1 AND a.status = 'active'", { ':e': ex.id });
  const today = await q.get('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS sum FROM orders WHERE exchanger_id = :e AND status = :s AND created_at >= :t', { ':e': ex.id, ':s': S.accepted, ':t': todayStart() });
  const todayLine = today.n ? ` · сегодня ${today.n} на ${esc(ui.rub(today.sum).replace(',00 ₽', ' ₽'))}` : '';
  const text = [
    `🏪 ${b(ex.name)} · ${b(ex.rate)} ₽/USDT`,
    `${ex.active ? '🟢 принимает заявки' : '⚪️ отключён'}${todayLine}`,
    ex.chat_id ? null : '⚠️ Чат команды не привязан',
  ].filter((x) => x !== null).join('\n');
  const rows = [];
  if (admin && !ex.chat_id) rows.push([btn('🔗 Привязать чат команды', `m:bind:${ex.id}`)]);
  rows.push([btn(`💳 Счета · ${accs.n}`, `m:accs:${ex.id}`), btn(`👥 Команда · ${team.length}`, `m:team:${ex.id}`)]);
  if (admin) {
    rows.push([btn('📈 Курс', `i:rate:${ex.id}`), btn('⚙️ Ещё', `m:exm:${ex.id}`)]);
    rows.push(back('m:exs', '⬅️ К обменникам'));
  } else {
    // Кнопки «Обновить» нет: открытая панель обновляется сама (refreshPanels)
    const n = (await sv.memberExchangers(user)).length;
    const nav = n > 1 ? btn('⬅️ К обменникам', 'm:home') : btn('🪪 Профиль', `m:pf:${user}`);
    rows.push(manage ? [btn('📈 Курс', `i:rate:${ex.id}`), nav] : [nav]);
  }
  return { text, markup: kb(rows), panel: ex.id };
}

/** Редкие настройки обменника — только сотрудник сети. */
async function scrExchangerMore(user, exId) {
  need(isAdmin(user));
  const ex = await byId('exchangers', exId);
  need(ex && !ex.deleted_at, 'Обменник не найден.');
  return {
    text: `⚙️ ${b(ex.name)} · №${ex.id}\nМесто в очереди: ${ex.priority}`,
    markup: kb([
      [btn('↕️ Очередь', `i:prio:${ex.id}`), btn(ex.active ? '⏸ Отключить' : '▶️ Включить', `a:exon:${ex.id}`)],
      ex.chat_id ? [btn('🔗 Перепривязать чат', `m:bind:${ex.id}`)] : null,
      [btn('🗑 Удалить обменник', `m:exdc:${ex.id}`)],
      back(`m:ex:${ex.id}`),
    ]),
  };
}

/** Подтверждение удаления: что произойдёт и что мешает. */
async function scrExchangerDeleteConfirm(user, exId) {
  need(isAdmin(user));
  const ex = await byId('exchangers', exId);
  need(ex && !ex.deleted_at, 'Обменник уже удалён.');
  const bl = await sv.exchangerBlockers(ex.id);
  const team = await sv.teamOf(ex.id);
  const accs = await q.get('SELECT COUNT(*) AS n FROM accounts a JOIN payees p ON p.id = a.payee_id WHERE p.exchanger_id = :e', { ':e': ex.id });
  const head = `🗑 ${b(`Удалить обменник «${ex.name}»?`)}`;
  if (bl.orders.length || bl.offers.length) {
    return {
      text: [
        head,
        '',
        bl.orders.length ? `⛔ Сейчас нельзя: незавершённые заявки ${esc(bl.orders.map((n) => `№${n}`).join(', '))}. Сначала завершите их.` : null,
        bl.offers.length ? `⛔ Сейчас нельзя: обменнику предложена заявка ${esc(bl.offers.map((n) => `№${n}`).join(', '))}. Подождите, пока её возьмут или она уйдёт дальше.` : null,
        '',
        'Если нужно просто остановить заявки — нажмите «⏸ Отключить» в «Ещё».',
      ].filter((x) => x !== null).join('\n'),
      markup: kb([back(`m:exm:${ex.id}`)]),
    };
  }
  return {
    text: [
      head,
      '',
      '• обменник пропадёт из списков и перестанет получать заявки;',
      ex.chat_id ? '• чат команды отвяжется, его можно будет привязать к другому обменнику;' : null,
      `• команда (${team.length}) потеряет доступ, неиспользованные приглашения сгорят;`,
      `• получатели и счета (${accs.n}) выключатся;`,
      '• заявки, чеки и журнал сохранятся — обменник можно вернуть из «🗑 Удалённые».',
    ].filter((x) => x !== null).join('\n'),
    markup: kb([[btn('🗑 Да, удалить', `a:exdel:${ex.id}`), btn('Отмена', `m:exm:${ex.id}`)]]),
  };
}

async function scrBind(user, exId) {
  need(isAdmin(user));
  const ex = await byId('exchangers', exId);
  need(ex && !ex.deleted_at, 'Обменник не найден.');
  const name = await botUsername();
  const rows = [];
  if (name) rows.push([urlBtn('➕ Добавить бота в чат команды', `https://t.me/${name}?startgroup=bind_${ex.id}`)]);
  rows.push(back(`m:ex:${ex.id}`));
  return {
    text: [
      `🔗 ${b(`Привязка чата «${ex.name}»`)}`,
      '',
      name ? '1. Нажмите кнопку ниже и выберите чат команды.' : '1. Добавьте бота в чат команды.',
      `2. Если чат не привязался сам, отправьте в нём: ${code(`/bind ${ex.id}`)}`,
      '',
      'В этот чат будут приходить заявки и чеки.',
    ].join('\n'),
    markup: kb(rows),
  };
}

async function scrTeam(user, exId) {
  const ex = await byId('exchangers', exId);
  need(ex && !ex.deleted_at, 'Обменник не найден.');
  const admin = isAdmin(user);
  const role = await sv.memberRole(ex.id, user);
  need(admin || role);
  const team = await sv.teamOf(ex.id);
  const lines = [];
  const rm = [];
  for (const m of team) {
    const name = await sv.personName(m.tg_id);
    lines.push(`👤 ${esc(name)}${m.tg_id === user ? ' (вы)' : ''}`);
    // Удаление сотрудника — в его профиле («✖ Убрать из …»), отдельной кнопки здесь нет
  }
  const manage = admin || !!role;
  const pending = await sv.pendingOf(ex.id);
  if (pending.length) lines.push('', '⏳ Ждут первого сообщения боту:');
  for (const p of pending) {
    lines.push(`⏳ @${esc(p.username)}`);
    if (manage) rm.push(btn(`✖ @${short(p.username, 17)}`, `a:pdel:${p.id}`));
  }
  const rows = manage ? rows2(await Promise.all(team.filter((m) => m.tg_id !== user).map(async (m) => btn(`🪪 ${short(await sv.personName(m.tg_id), 18)}`, `m:pf:${m.tg_id}`)))) : [];
  rows.push(...rows2(rm));
  if (manage) rows.push([btn('➕ По @username', `i:mbr:${ex.id}`), btn('🔗 Ссылкой', `a:inv:${ex.id}`)]);
  rows.push(back(`m:ex:${ex.id}`));
  return {
    text: [
      `👥 ${b(`Команда «${ex.name}»`)}`,
      '',
      ...(lines.length ? lines : ['Пока никого.']),
      '',
      manage
        ? `Добавить человека можно по @username (или Telegram ID) либо одноразовой ссылкой на ${INVITE_TTL_HOURS} ч. Если человек ещё не писал боту, роль включится, когда он напишет. Убрать сотрудника из команды можно в его профиле.`
        : '',
    ].join('\n'),
    markup: kb(rows),
  };
}

async function scrRemoveConfirm(user, memberId) {
  const m = await byId('team_members', memberId);
  need(m, 'Сотрудник уже удалён.');
  need(await sv.canManage(user, m.exchanger_id));
  const name = await sv.personName(m.tg_id);
  return {
    text: `Удалить ${b(name)} из команды?\n\nОн перестанет видеть заявки и нажимать кнопки в чате.`,
    markup: kb([[btn('🗑 Да, удалить', `a:rm:${m.id}`), btn('Отмена', `m:team:${m.exchanger_id}`)]]),
  };
}

async function scrInvite(user, exId) {
  const role = sv.MEMBER;
  const ex = await byId('exchangers', exId);
  need(ex && !ex.deleted_at, 'Обменник не найден.');
  const c = await sv.createInvite(ex.id, role, user);
  const name = await botUsername();
  const link = name ? `https://t.me/${name}?start=inv_${c}` : null;
  const rows = [];
  if (link) {
    const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(`Приглашение в команду «${ex.name}»`)}`;
    rows.push([urlBtn('📤 Переслать приглашение', share)]);
  }
  rows.push([btn('➕ Ещё одно', `a:inv:${ex.id}`)]);
  rows.push(back(`m:team:${ex.id}`, '⬅️ К команде'));
  return {
    text: [
      `✉️ ${b(`Приглашение в команду «${ex.name}»`)}`,
      '',
      link ? `Ссылка: ${esc(link)}` : null,
      `Или пусть человек отправит боту: ${code(`/join ${c}`)}`,
      '',
      `Ссылка одноразовая и действует ${INVITE_TTL_HOURS} ч. Когда человек её откроет, он появится в команде, а вы получите уведомление.`,
    ].filter((x) => x !== null).join('\n'),
    markup: kb(rows),
  };
}

async function scrAccounts(user, exId) {
  const ex = await byId('exchangers', exId);
  need(ex && !ex.deleted_at, 'Обменник не найден.');
  const admin = isAdmin(user);
  const role = await sv.memberRole(ex.id, user);
  need(admin || role);
  const manage = admin || !!role;
  const payees = await q.all('SELECT * FROM payees WHERE exchanger_id = :e ORDER BY active DESC, id', { ':e': ex.id });
  const lines = [`💳 ${b(`Счета «${ex.name}»`)}`];
  const rows = [];
  for (const p of payees) {
    const accs = await q.all('SELECT a.*, bk.name AS bank_name FROM accounts a JOIN banks bk ON bk.id = a.bank_id WHERE a.payee_id = :p ORDER BY a.id', { ':p': p.id });
    lines.push('', `🏢 ${b(p.receipt_name)}${p.active ? '' : ' · ⛔ отключён'}`, `ИНН ${code(p.inn || '—')}`);
    if (!accs.length) lines.push('  счетов нет');
    for (const a of accs) {
      lines.push(`  ${sv.ACC_STATUS[a.status].split(' ')[0]} ${esc(a.bank_name)}, ${esc(formatPhone(a.phone10))}`);
      if (manage) rows.push([btn(`${sv.ACC_STATUS[a.status].split(' ')[0]} ${a.bank_name} ${formatPhone(a.phone10)}`, `m:ac:${a.id}`)]);
    }
    if (manage && p.active) rows.push([btn(`➕ Счёт для ${short(p.receipt_name)}`, `i:accadd:${p.id}`)]);
    if (manage) rows.push([btn(`⚙️ ${short(p.receipt_name, 28)}`, `m:py:${p.id}`)]);
  }
  if (!payees.length) lines.push('', 'Получателей пока нет. Добавьте юрлицо или ИП обменника, на которое принимаете оплату.');
  if (manage) rows.push([btn('➕ Получатель (ООО / ИП)', `i:payee:${ex.id}`)]);
  lines.push('', '🟢 выдаётся · ⚪️ выключен · 🔴 приостановлен сетью');
  lines.push('Получатель — только ООО, АО или ИП с верным ИНН. Частные лица не принимаются.');
  rows.push(back(`m:ex:${ex.id}`));
  return { text: lines.join('\n'), markup: kb(rows) };
}

async function scrAccount(user, accId) {
  const a = await sv.accountWithNames(accId);
  need(a, 'Счёт не найден.');
  const admin = isAdmin(user);
  need(await sv.canManage(user, a.exchanger_id));
  const rows = [];
  if (a.status !== 'suspended') {
    rows.push([btn(a.status === 'active' ? '⚪️ Выключить' : '🟢 Включить', `a:acon:${a.id}`), btn('✏️ Телефон и банк', `i:accedit:${a.id}`)]);
  }
  if (admin) rows.push([btn(a.status === 'suspended' ? '▶️ Снять приостановку' : '🔴 Приостановить', `a:susp:${a.id}`)]);
  rows.push(back(`m:accs:${a.exchanger_id}`, '⬅️ К счетам'));
  return {
    text: [
      `💳 ${b(`Счёт №${a.id}`)}`,
      '',
      `Телефон (СБП): ${code(formatPhone(a.phone10))}`,
      `Банк: ${esc(a.bank_name)}`,
      `Получатель: ${ui.payeeLine(a.payee_name, a.payee_inn)}`,
      `Статус: ${sv.ACC_STATUS[a.status]}`,
      a.status === 'suspended' && !admin ? '\nСнять приостановку может только сотрудник сети.' : null,
      '\nУже выданные заявки остаются на тех реквизитах, что были выданы.',
    ].filter((x) => x !== null).join('\n'),
    markup: kb(rows),
  };
}

async function scrPayee(user, payeeId) {
  const p = await byId('payees', payeeId);
  need(p, 'Получатель не найден.');
  const admin = isAdmin(user);
  need(await sv.canManage(user, p.exchanger_id));
  const k = payeeKind(p.receipt_name, p.inn);
  return {
    text: [
      `🏢 ${b(p.receipt_name)}`,
      '',
      `ИНН: ${code(p.inn || '—')}`,
      `Тип: ${k.kind ?? '⚠️ не проходит проверку ЮЛ/ИП — отключите и заведите заново'}`,
      `Статус: ${p.active ? '🟢 счета выдаются' : '⛔ отключён, счета не выдаются'}`,
      !p.active && !admin ? '\nВключить его снова может сотрудник сети.' : null,
    ].filter((x) => x !== null).join('\n'),
    markup: kb([
      p.active || admin ? [btn(p.active ? '⛔ Отключить получателя' : '✅ Включить получателя', `a:pyon:${p.id}`)] : null,
      back(`m:accs:${p.exchanger_id}`, '⬅️ К счетам'),
    ]),
  };
}

const ORDER_FILTERS = {
  today: { title: 'Сегодня', where: 'o.created_at >= :t', params: () => ({ ':t': todayStart() }) },
  review: { title: 'Ждут вас', where: 'o.status = :s', params: () => ({ ':s': S.adminReview }) },
  team: { title: 'Чек у команды', where: 'o.status IN (:a, :b)', params: () => ({ ':a': S.receiptReceived, ':b': S.receiptMatched }) },
  open: { title: 'В работе', where: 'o.status IN (:a, :b)', params: () => ({ ':a': S.awaiting, ':b': S.issued }) },
  payout: { title: 'К выплате', where: 'o.status = :s AND o.id NOT IN (SELECT order_id FROM payouts)', params: () => ({ ':s': S.accepted }) },
};
const STATUS_ICON = {
  [S.awaiting]: '🕐', [S.issued]: '💳', [S.receiptReceived]: '🧾', [S.receiptMatched]: '🧾',
  [S.adminReview]: '🛑', [S.accepted]: '✅', [S.rejected]: '⛔', [S.noRequisites]: '😔', [S.expired]: '⌛',
};

async function scrOrders(user, f = 'today') {
  need(isAdmin(user));
  const flt = ORDER_FILTERS[f] || ORDER_FILTERS.today;
  const rows = await q.all(`SELECT o.*, e.name AS ex_name FROM orders o LEFT JOIN exchangers e ON e.id = o.exchanger_id WHERE ${flt.where} ORDER BY o.id DESC LIMIT 30`, flt.params());
  const lines = [`📋 ${b(`Заявки · ${flt.title}`)}`, ''];
  for (const o of rows) lines.push(`${STATUS_ICON[o.status] || '•'} №${o.id} · ${esc(formatAmount(o.amount))} ₽ · ${esc(o.status)}${o.ex_name ? ` · ${esc(o.ex_name)}` : ''}`);
  if (!rows.length) lines.push('Заявок нет.');
  return {
    text: lines.join('\n'),
    markup: kb([
      Object.entries(ORDER_FILTERS).slice(0, 2).map(([k, v]) => btn(`${k === f ? '• ' : ''}${v.title}`, `m:ord:${k}`)),
      Object.entries(ORDER_FILTERS).slice(2).map(([k, v]) => btn(`${k === f ? '• ' : ''}${v.title}`, `m:ord:${k}`)),
      ...(f === 'payout' ? rows2(rows.slice(0, 10).map((o) => btn(`💸 №${o.id} · ${formatAmount(o.amount)} ₽`, `m:po:${o.id}`))) : []),
      home(),
    ]),
  };
}

export const CLIENTS_PAGE = 20;
export const STAFF_PAGE = 15;

// Telegram ID сотрудников сети одной строкой для SQL (только числа из config.js)
const adminIdsSql = () => ADMIN_IDS.map(Number).filter(Number.isFinite).join(', ') || '0';
// Клиент — тот, кто есть в clients, но не в команде обменника и не сотрудник сети
const CLIENT_ONLY = () => `c.tg_id NOT IN (SELECT tg_id FROM team_members) AND c.tg_id NOT IN (${adminIdsSql()})`;

/** Клиенты по условию, недавние первыми. */
const clientRows = (where, params = {}) => q.all(
  `SELECT c.tg_id, c.name, c.active, c.project_id FROM clients c
   LEFT JOIN people p ON p.tg_id = c.tg_id
   WHERE ${where} AND ${CLIENT_ONLY()}
   ORDER BY COALESCE(p.seen_at, 0) DESC, c.id DESC`,
  params,
);

/**
 * Папки списка клиентов: ключ в callback_data → заголовок, кнопка «назад» и выборка.
 * p<id> — проект, p0 — без проекта, off — отключённые, all — все активные по активности.
 */
async function clientFolder(key) {
  if (key === 'off') return { title: '⛔ Отключённые', icon: '⛔', empty: 'Отключённых клиентов нет.', rows: await clientRows('c.active = 0') };
  if (key === 'all') return { title: '🕒 Все клиенты', icon: '🟢', empty: 'Активных клиентов пока нет. Клиентом становится любой, кто пишет боту в личку.', rows: await clientRows('c.active = 1') };
  const id = Number(String(key).replace(/^p/, ''));
  if (!id) return { title: '❔ Без проекта', icon: '🟢', note: 'Бот попросит выбрать проект при следующей заявке.', empty: 'Все клиенты с проектом.', rows: await clientRows('c.active = 1 AND c.project_id IS NULL') };
  const p = await byId('projects', id);
  need(p, 'Проект не найден.');
  return { title: `📁 ${p.name}`, icon: '🟢', empty: 'В этом проекте пока нет активных клиентов.', rows: await clientRows('c.active = 1 AND c.project_id = :p', { ':p': id }) };
}

/** Кнопки листания: ◀️ N / M ▶️ (только если страниц больше одной). */
function pager(prefix, page, pages) {
  if (pages <= 1) return [];
  return [[
    btn(page > 0 ? '◀️' : '·', `${prefix}:${page > 0 ? page - 1 : page}`),
    btn(`${page + 1} / ${pages}`, `${prefix}:${page}`),
    btn(page < pages - 1 ? '▶️' : '·', `${prefix}:${page < pages - 1 ? page + 1 : page}`),
  ]];
}
const clampPage = (arg, pages) => Math.min(Math.max(0, Math.floor(Number(arg)) || 0), pages - 1);
const plural = (n, one, few, many) => {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
};

/**
 * «Клиенты» для сотрудника сети: папки по проектам со счётчиками, плюс
 * «Без проекта», «Отключённые» и общий список по активности. Только клиенты —
 * сотрудники обменников и сети на экране «Сотрудники».
 */
async function scrClients(user) {
  need(isAdmin(user));
  const active = await clientRows('c.active = 1');
  const off = await clientRows('c.active = 0');
  const byProject = new Map();
  for (const r of active) byProject.set(r.project_id ?? 0, (byProject.get(r.project_id ?? 0) || 0) + 1);
  const projects = (await sv.allProjects()).filter((p) => p.active || byProject.get(p.id));
  const folders = projects.map((p) => btn(`📁 ${short(p.name, 16)} · ${byProject.get(p.id) || 0}`, `m:clf:p${p.id}:0`));
  const extra = [];
  if (byProject.get(0)) extra.push(btn(`❔ Без проекта · ${byProject.get(0)}`, 'm:clf:p0:0'));
  if (off.length) extra.push(btn(`⛔ Отключённые · ${off.length}`, 'm:clf:off:0'));
  const total = active.length + off.length;
  return {
    text: [
      `👤 ${b('Клиенты')}`,
      total ? `${total} всего · ${active.length} ${plural(active.length, 'активный', 'активных', 'активных')}${off.length ? ` · ${off.length} отключено` : ''}` : 'Клиентов пока нет. Клиентом становится любой, кто пишет боту в личку.',
    ].join('\n'),
    markup: kb([
      ...rows2(folders),
      ...rows2(extra),
      ...(active.length ? [[btn(`🕒 Все по активности · ${active.length}`, 'm:clf:all:0')]] : []),
      [btn('🔎 Поиск', 'i:find'), btn('🏠 Меню', 'm:home')],
    ]),
  };
}

/** Клиенты одной папки: только кнопки, по 2 в ряд, постранично по CLIENTS_PAGE. */
async function scrClientFolder(user, key, pageArg) {
  need(isAdmin(user));
  const f = await clientFolder(key);
  const pages = Math.max(1, Math.ceil(f.rows.length / CLIENTS_PAGE));
  const page = clampPage(pageArg, pages);
  const list = f.rows.slice(page * CLIENTS_PAGE, (page + 1) * CLIENTS_PAGE);
  return {
    text: [
      `${b(f.title)} · ${f.rows.length} ${plural(f.rows.length, 'клиент', 'клиента', 'клиентов')}`,
      f.rows.length ? `сначала недавние${pages > 1 ? ` · стр. ${page + 1} из ${pages}` : ''}` : f.empty,
      f.rows.length && f.note ? f.note : null,
    ].filter((x) => x !== null).join('\n'),
    markup: kb([
      ...rows2(list.map((r) => btn(`${f.icon} ${short(r.name, 18)}`, `m:pf:${r.tg_id}`))),
      ...pager(`m:clf:${key}`, page, pages),
      [btn('⬅️ Проекты', 'm:cl'), btn('🔎 Поиск', 'i:find')],
    ]),
  };
}

/** «Сотрудники»: команды обменников и сеть — отдельно от клиентов. */
async function scrStaff(user) {
  need(isAdmin(user));
  const team = await q.get('SELECT COUNT(DISTINCT tg_id) AS n FROM team_members');
  return {
    text: `👥 ${b('Сотрудники')}\nКоманды обменников и сеть — отдельно от клиентов.`,
    markup: kb([
      [btn(`🏪 Команды обменников · ${team.n}`, 'm:stx:0')],
      [btn(`🛠 Сотрудники сети · ${ADMIN_IDS.length}`, 'm:stn:0')],
      [btn('➕ Пригласить в команду', 'm:exs')],
      back('m:home', '⬅️ Главная'),
    ]),
  };
}

const STAFF_LISTS = {
  stx: {
    title: '🏪 Команды обменников',
    empty: 'В командах обменников пока никого нет.',
    rows: async () => {
      const rows = await q.all(
        `SELECT m.tg_id, e.name AS ex, COALESCE(p.name, c.name, 'ID ' || m.tg_id) AS name
         FROM team_members m
         JOIN exchangers e ON e.id = m.exchanger_id
         LEFT JOIN people p ON p.tg_id = m.tg_id
         LEFT JOIN clients c ON c.tg_id = m.tg_id
         ORDER BY e.priority, e.id, m.tg_id`,
      );
      return rows.map((r) => ({ tg_id: r.tg_id, label: `🏪 ${short(r.ex, 14)} · ${short(r.name, 18)}` }));
    },
  },
  stn: {
    title: '🛠 Сотрудники сети',
    empty: 'Список сотрудников сети пуст (ADMIN_IDS в config.js).',
    rows: async () => {
      const people = new Map((await q.all(`SELECT tg_id, name FROM people WHERE tg_id IN (${adminIdsSql()})`)).map((r) => [r.tg_id, r]));
      return ADMIN_IDS.map((id) => ({ tg_id: id, label: `🛠 ${short(people.get(id)?.name || `ID ${id}`, 24)}${people.has(id) ? '' : ' · не писал боту'}` }));
    },
  },
};

/** Список сотрудников: кнопка на человека (открывает профиль), по одной в ряд. */
async function scrStaffList(user, key, pageArg) {
  need(isAdmin(user));
  const l = STAFF_LISTS[key];
  const all = await l.rows();
  const pages = Math.max(1, Math.ceil(all.length / STAFF_PAGE));
  const page = clampPage(pageArg, pages);
  const list = all.slice(page * STAFF_PAGE, (page + 1) * STAFF_PAGE);
  return {
    text: `${b(l.title)}${all.length ? ` · ${all.length}` : `\n\n${l.empty}`}`,
    markup: kb([
      ...list.map((r) => [btn(r.label, `m:pf:${r.tg_id}`)]),
      ...pager(`m:${key}`, page, pages),
      back('m:stf', '⬅️ Сотрудники'),
    ]),
  };
}

/** Последние заявки клиента — для сотрудника сети из профиля. */
async function scrClientOrders(user, tgId) {
  need(isAdmin(user));
  const client = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': tgId });
  need(client, 'Клиент не найден.');
  const last = await q.all('SELECT * FROM orders WHERE client_id = :c ORDER BY id DESC LIMIT 10', { ':c': client.id });
  const paid = new Set((await q.all('SELECT order_id FROM payouts WHERE client_id = :c', { ':c': client.id })).map((r) => r.order_id));
  return {
    text: [`📋 ${b(`Заявки · ${esc(client.name)}`)}`, '', ...(last.length
      ? last.map((o) => ORDER_SHORT(o) + (paid.has(o.id) ? ' · 💸 выплачено' : o.status === S.accepted ? ' · ждёт выплаты' : ''))
      : ['Заявок пока нет.'])].join('\n'),
    markup: kb([back(`m:pf:${tgId}`, '⬅️ Профиль')]),
  };
}

// ---------- профиль ----------

const ORDER_SHORT = (o) => `${STATUS_ICON[o.status] || '•'} №${o.id} · ${esc(formatAmount(o.amount))} ₽ · ${esc(o.status)} · ${esc(ui.dateTime(o.created_at).slice(0, 10))}`;

const myClient = (user) => q.get('SELECT * FROM clients WHERE tg_id = :t AND active = 1', { ':t': user });

/** Короткий профиль клиента: итог, ожидающая выплата, проект. Подробности за кнопками. */
async function scrClientProfile(user, client) {
  const person = await q.get('SELECT name FROM people WHERE tg_id = :t', { ':t': user });
  const sum = await q.get('SELECT COALESCE(SUM(amount), 0) AS s FROM orders WHERE client_id = :c AND status = :acc', { ':c': client.id, ':acc': S.accepted });
  const got = await sv.usdtReceived(client.id);
  const unpaid = (await sv.unpaidOrders(client.id)).reduce((x, o) => x + Number(sv.usdtDue(o) || 0), 0);
  const p = await sv.projectOf(client);
  const pick = !p || !p.active;
  const rub = `${formatAmount(sum.s).replace(/,00$/, '')} ₽`;
  return {
    text: [
      `🪪 ${b(person?.name || client.name)}`,
      '',
      `Обменяно: ${b(rub)} · получено ${b(`${got.toFixed(2)} USDT`)}`,
      unpaid > 0 ? `💸 Ждёт выплаты: ${esc(unpaid.toFixed(2))} USDT` : null,
      pick ? '📁 Проект не выбран — выберите, чтобы создавать заявки' : `📁 Проект: ${b(p.name)} · сменить может сотрудник сети`,
    ].filter((x) => x !== null).join('\n'),
    markup: kb([[btn('📋 Заявки', 'm:my'), ...(pick ? [btn('📁 Выбрать проект', 'm:pjme')] : [])]]),
  };
}

async function scrMyOrders(user) {
  const client = await myClient(user);
  need(client);
  const last = await q.all('SELECT * FROM orders WHERE client_id = :c ORDER BY id DESC LIMIT 10', { ':c': client.id });
  const paid = new Map((await q.all('SELECT order_id, usdt FROM payouts WHERE client_id = :c', { ':c': client.id })).map((r) => [r.order_id, r.usdt]));
  const line = (o) => `№${o.id} · ${esc(formatAmount(o.amount).replace(/,00$/, ''))} ₽ · ${paid.has(o.id) ? `💸 ${esc(paid.get(o.id))} USDT` : o.status === S.accepted ? 'ждёт выплаты' : esc(o.status.toLowerCase())}`;
  return {
    text: [`📋 ${b('Последние заявки')}`, '', ...(last.length ? last.map(line) : ['Заявок пока нет.'])].join('\n'),
    markup: kb([back(`m:pf:${user}`)]),
  };
}

/**
 * Выбор проекта клиентом (кнопки pj:<id>, обрабатывает bot.js). Показывается,
 * пока проект не выбран или отключён сетью.
 */
export async function projectPicker(head = '') {
  const list = await sv.activeProjects();
  if (!list.length) return { text: `${head}📁 Проектов пока нет. Обратитесь к сотруднику сети.`, markup: kb([]) };
  return {
    text: `${head}📁 ${b('Выберите проект')}\n\nПроект нужен, чтобы пользоваться ботом. Сменить его потом может только сотрудник сети.`,
    markup: kb(rows2(list.map((p) => btn(p.name, `pj:${p.id}`)))),
  };
}

async function scrMyProject(user) {
  const client = await myClient(user);
  need(client);
  if (await sv.needsProject(client)) return projectPicker();
  return scrClientProfile(user, client);
}

// ---------- проекты (сотрудник сети) ----------

async function scrProjects(user) {
  need(isAdmin(user));
  const list = await sv.allProjects();
  const counts = new Map((await q.all('SELECT project_id, COUNT(*) AS n FROM clients WHERE project_id IS NOT NULL GROUP BY project_id')).map((r) => [r.project_id, r.n]));
  const none = await q.get('SELECT COUNT(*) AS n FROM clients WHERE project_id IS NULL AND active = 1');
  return {
    text: [
      `📁 ${b('Проекты')}`,
      '',
      'Клиент выбирает проект перед началом работы; проект виден в карточке выплаты.',
      list.length ? '' : 'Проектов нет. Добавьте первый.',
      ...list.map((p) => `${p.active ? '🟢' : '⚪️'} ${esc(p.name)} · клиентов: ${counts.get(p.id) || 0}`),
      none.n ? `\n⚠️ Клиентов без проекта: ${none.n} (бот попросит выбрать при следующей заявке)` : null,
    ].filter((x) => x !== null).join('\n'),
    markup: kb([
      ...rows2(list.map((p) => btn(`${p.active ? '🟢' : '⚪️'} ${short(p.name, 18)}`, `m:pj:${p.id}`))),
      [btn('➕ Добавить проект', 'i:pjnew')],
      home(),
    ]),
  };
}

async function scrProject(user, id) {
  need(isAdmin(user));
  const p = await byId('projects', id);
  need(p, 'Проект не найден.');
  const n = await sv.projectClients(p.id);
  return {
    text: [
      `📁 ${b(p.name)}`,
      p.active ? '🟢 доступен для выбора' : '⚪️ отключён: новые клиенты его не видят, его клиенты выберут другой перед новой заявкой',
      `👤 Клиентов: ${n}`,
    ].join('\n'),
    markup: kb([
      [btn('✏️ Переименовать', `i:pjren:${p.id}`), btn(p.active ? '⏸ Отключить' : '▶️ Включить', `a:pjon:${p.id}`)],
      ...(n ? [] : [[btn('🗑 Удалить', `a:pjdel:${p.id}`)]]),
      back('m:pjs', '⬅️ К проектам'),
    ]),
  };
}

/** Сотрудник сети меняет проект клиента. */
async function scrClientProjectPick(user, tgId) {
  need(isAdmin(user));
  const c = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': tgId });
  need(c, 'Клиент не найден.');
  const cur = await sv.projectOf(c);
  const list = await sv.activeProjects();
  return {
    text: `📁 ${b(`Проект клиента ${c.name}`)}\n\nСейчас: ${cur ? b(cur.name) : 'не выбран'}\nВыберите новый проект. Клиенту придёт уведомление.`,
    markup: kb([
      ...rows2(list.map((p) => btn(`${cur?.id === p.id ? '✅ ' : ''}${p.name}`, `a:pjset:${tgId}:${p.id}`))),
      back(`m:pf:${tgId}`, '⬅️ К профилю'),
    ]),
  };
}

/** Профиль пользователя. Свой видит каждый, чужой — сотрудник сети и руководитель своего саппорта. */
export async function scrProfile(viewer, tgId) {
  const admin = isAdmin(viewer);
  const self = viewer === tgId;
  if (self && !admin && !(await isStaff(tgId))) {
    const c = await myClient(tgId);
    if (c) return scrClientProfile(tgId, c);
  }
  let clientUnpaid = [];
  let project = null;
  const memberships = await q.all('SELECT m.*, e.name AS ex_name FROM team_members m JOIN exchangers e ON e.id = m.exchanger_id WHERE m.tg_id = :t ORDER BY e.priority, e.id', { ':t': tgId });
  // Коллеги по команде видят профили друг друга
  let leadOf = [];
  if (!admin && !self) {
    for (const m of memberships) if (await sv.memberRole(m.exchanger_id, viewer)) leadOf.push(m);
    need(leadOf.length);
  }
  const person = await q.get('SELECT * FROM people WHERE tg_id = :t', { ':t': tgId });
  const client = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': tgId });
  need(person || client || memberships.length || isAdmin(tgId), 'Пользователь не найден.');
  const name = person?.name || client?.name || `ID ${tgId}`;
  const lines = [
    `🪪 ${b(self ? 'Мой профиль' : 'Профиль')}`,
    '',
    // Имя — ссылка на пользователя в Telegram (кликабельна, если позволяют его настройки приватности)
    `👤 ${self ? b(name) : `<a href="tg://user?id=${Number(tgId)}">${b(name)}</a>`}${person?.username ? ` · @${esc(person.username)}` : ''}`,
    `🆔 Telegram ID: ${code(tgId)}`,
    person ? `🕒 Последняя активность: ${esc(ui.dateTime(person.seen_at))}` : null,
    '',
  ];
  const roles = [];
  if (isAdmin(tgId)) roles.push('🛠 сотрудник сети');
  for (const m of memberships) roles.push(`👤 ${sv.ROLE[m.role]} · ${esc(m.ex_name)}`);
  if (client && !memberships.length && !isAdmin(tgId)) roles.push(client.active ? '🟢 клиент' : '⛔ клиент, доступ отключён');
  if (roles.length <= 1) lines.push(`${b('Роль')}: ${roles[0] ?? 'нет'}`);
  else lines.push(`${b('Роли')}:`, ...roles.map((r) => `  ${r}`));

  if (memberships.length) {
    const st = await q.get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status = :acc THEN 1 END), 0) AS ok,
              COALESCE(SUM(CASE WHEN status = :acc THEN amount END), 0) AS sum,
              COALESCE(SUM(CASE WHEN created_at >= :t THEN 1 END), 0) AS today
         FROM orders WHERE support_tg_id = :u`,
      { ':u': tgId, ':acc': S.accepted, ':t': todayStart() },
    );
    const conf = await q.get("SELECT COUNT(*) AS n FROM receipts WHERE decided_by = :u AND decision IN ('team_received', 'team_not_received')", { ':u': tgId });
    lines.push('', b('Работа в команде'),
      `📥 Взял заявок: ${st.n} (сегодня ${st.today})`,
      `✅ Из них принято: ${st.ok} на ${esc(ui.rub(st.sum))}`,
      `🧾 Проверил чеков: ${conf.n}`);
  }
  if (client) {
    const st = await q.get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status = :acc THEN 1 END), 0) AS ok,
              COALESCE(SUM(CASE WHEN status = :acc THEN amount END), 0) AS sum, MIN(created_at) AS first
         FROM orders WHERE client_id = :c`,
      { ':c': client.id, ':acc': S.accepted },
    );
    const active = await q.get('SELECT * FROM orders WHERE client_id = :c AND status IN (:a, :b, :r, :v) ORDER BY id DESC', { ':c': client.id, ':a': S.awaiting, ':b': S.issued, ':r': S.receiptReceived, ':v': S.adminReview });
    const last = await q.all('SELECT * FROM orders WHERE client_id = :c ORDER BY id DESC LIMIT 5', { ':c': client.id });
    const usdtGot = await sv.usdtReceived(client.id);
    project = await sv.projectOf(client);
    const unpaid = await sv.unpaidOrders(client.id);
    const unpaidUsdt = unpaid.reduce((x, o) => x + Number(sv.usdtDue(o) || 0), 0);
    lines.push('', b('Обмены'),
      `📋 Заявок: ${st.n}, успешных: ${st.ok}`,
      `💰 Обменяно: ${b(ui.rub(st.sum))}`,
      `🪙 Получено USDT: ${b(usdtGot.toFixed(2))}`,
      project ? `📁 Проект: ${b(project.name)}${project.active ? '' : ' (отключён)'}` : `📁 Проект: ${b('не выбран')}`,
      unpaid.length ? `💸 Ждёт выплаты: ${unpaid.length} ${unpaid.length === 1 ? 'заявка' : 'заявки'} · ≈ ${esc(unpaidUsdt.toFixed(2))} USDT` : null,
      st.first ? `📅 Первая заявка: ${esc(ui.dateTime(st.first).slice(0, 10))}` : null,
      active ? `⏳ Сейчас: ${b(`заявка №${active.id}`)} · ${esc(active.status.toLowerCase())}` : null);
    const paid = new Set((await q.all('SELECT order_id FROM payouts WHERE client_id = :c', { ':c': client.id })).map((r) => r.order_id));
    // Сотруднику сети последние заявки — отдельной кнопкой «📋 Заявки», карточка остаётся короткой
    if (last.length && !admin) lines.push('', b('Последние заявки'), ...last.map((o) => ORDER_SHORT(o) + (paid.has(o.id) ? ' · 💸 выплачено' : o.status === S.accepted ? ' · ждёт выплаты' : '')));
    if (admin) clientUnpaid = unpaid;
  }

  const rows = [];
  const clientCard = admin && client && !memberships.length;
  if (clientCard) rows.push([btn('📋 Заявки', `m:clord:${tgId}`), btn(project ? '📁 Сменить проект' : '📁 Выбрать проект', `m:pjc:${tgId}`)]);
  if (admin) rows.push(...rows2(clientUnpaid.slice(0, 4).map((o) => btn(`💸 Выплата №${o.id} · ${sv.usdtDue(o)} USDT`, `m:po:${o.id}`))));
  for (const m of memberships) {
    const canRm = !self && (admin || leadOf.some((x) => x.id === m.id));
    if (canRm) rows.push([btn(`✖ Убрать из «${short(m.ex_name, 18)}»`, `m:rmc:${m.id}`)]);
  }
  // Кнопка-ссылка только по @username: ссылка tg://user в кнопке может не пройти из-за приватности
  const write = !self && person?.username ? ui.urlBtn('💬 Написать', `https://t.me/${person.username}`) : null;
  if (clientCard && !self) {
    rows.push([write, btn(client.active ? '⛔ Отключить' : '✅ Включить', `a:clt:${tgId}`)].filter(Boolean));
    // Назад — в папку, где клиент в списке: его проект, «Без проекта» или «Отключённые»
    const folder = !client.active ? 'off' : `p${project && client.project_id ? client.project_id : 0}`;
    rows.push([btn(`⬅️ ${!client.active ? 'Отключённые' : project ? short(project.name, 16) : 'Без проекта'}`, `m:clf:${folder}:0`), ...home()]);
    return { text: lines.filter((x) => x !== null).join('\n'), markup: kb(rows) };
  }
  if (write) rows.push([write]);
  // «Обновить» в профиле нужна только сотруднику сети: у сотрудника команды и клиента данные профиля не меняются, пока он его смотрит
  if (admin) rows.push([btn('🔄 Обновить', `m:pf:${tgId}`)]);
  if (admin && !self) rows.push([btn('⬅️ Сотрудники', 'm:stf'), ...home()]);
  else if (!self && leadOf.length) rows.push(back(`m:team:${leadOf[0].exchanger_id}`, '⬅️ К команде'));
  else if (memberships.length || admin) rows.push(home());
  return { text: lines.filter((x) => x !== null).join('\n'), markup: kb(rows) };
}

async function scrPayout(user, orderId) {
  need(isAdmin(user));
  const o = await byId('orders', orderId);
  need(o, 'Заявка не найдена.');
  const done = await sv.payoutOf(o.id);
  if (done) {
    return {
      text: `💸 ${b(`Заявка №${o.id}`)}\n\nВыплата подтверждена: ${b(`${done.usdt} USDT`)}${done.project ? `\nПроект: ${b(done.project)}` : done.wallet ? `\nКошелёк: ${code(done.wallet)}` : ''}${done.tx ? `\nХеш: ${code(done.tx)}` : ''}\n${esc(ui.dateTime(done.confirmed_at))}\n${done.proof_file_id ? `🖼 Скриншот выплаты приложен ${esc(ui.dateTime(done.proof_at))}` : '📎 Скриншот выплаты не приложен'}`,
      markup: kb([...sv.proofButtons(done), [btn('🪪 Профиль клиента', `m:pfo:${o.id}`)], home()]),
    };
  }
  return { text: await sv.payoutText(o), markup: sv.payoutButtons(o) };
}

/** Найти Telegram ID по «123456» или «@username». */
async function findUser(raw) {
  const t = String(raw).trim();
  if (/^\d{1,15}$/.test(t)) return Number(t);
  const u = sv.normUsername(t);
  if (!u) return null;
  const p = await q.get('SELECT tg_id FROM people WHERE LOWER(username) = :u ORDER BY seen_at DESC', { ':u': u });
  return p?.tg_id ?? null;
}

// ---------- ввод текста ----------

const PROMPTS = {
  rate: 'Пришлите новый курс, ₽ за 1 USDT. Например: 95,50',
  prio: 'Пришлите место в очереди (число). 1 — получает заявки первым.',
  exnew: 'Пришлите название нового обменника.',
  exnew_rate: 'Теперь курс, ₽ за 1 USDT. Например: 95,50',
  payee: 'Пришлите имя получателя так, как оно написано в чеке. Только юрлицо или ИП, например:\nООО «Альфа»\nИП Иванов Иван Иванович',
  payee_inn: 'Теперь ИНН получателя: 10 цифр для юрлица, 12 для ИП.',
  accadd: 'Пришлите номер телефона для СБП. Например: +7 912 345-67-89',
  accedit: 'Пришлите новый номер телефона для СБП. Например: +7 912 345-67-89',
  order_req: 'Пришлите реквизиты для клиента любым текстом (номер карты, СБП, банк, получатель, комментарий).',
  pjnew: `Пришлите название нового проекта (до ${sv.PROJECT_NAME_MAX} символов).`,
  pjren: `Пришлите новое название проекта (до ${sv.PROJECT_NAME_MAX} символов).`,
  po: 'Пришлите сумму USDT и, если есть, хеш транзакции через пробел. Например:\n157.07 0x3f2a…\n\nМожно сразу приложить скриншот выплаты: пришлите картинку с этим текстом в подписи (без подписи — сумма по курсу).',
  pp: 'Пришлите скриншот или фото выплаты: картинкой или файлом (PNG, JPG, до 10 МБ). Он уйдёт клиенту.',
  find: 'Пришлите @username или Telegram ID пользователя.',
  mbr: 'Пришлите @username нового сотрудника команды (или его Telegram ID).',
  cloff: 'Пришлите Telegram ID клиента, которого нужно отключить.',
  clon: 'Пришлите Telegram ID клиента, которого нужно включить.',
};

async function startInput(cb, kind, data) {
  const user = cb.from.id;
  // Проверка прав до запроса ввода
  if (['rate', 'mbr', 'payee'].includes(kind)) need(await sv.canManage(user, data.ex));
  if (['prio', 'exnew', 'cloff', 'clon', 'mbrl', 'find', 'po', 'pp', 'pjnew', 'pjren'].includes(kind)) need(isAdmin(user));
  if (kind === 'accadd') { const p = await byId('payees', data.payee); need(p && (await sv.canManage(user, p.exchanger_id))); }
  if (kind === 'accedit') { const a = await sv.accountWithNames(data.acc); need(a && (await sv.canManage(user, a.exchanger_id))); }
  await saveDialog(user, kind, data, cb.message.message_id);
  await ui.edit(cb.message.chat.id, cb.message.message_id, `✍️ ${esc(PROMPTS[kind])}`, kb([[btn('✖ Отмена', 'x')]]));
}

async function saveDialog(user, kind, data, messageId) {
  await q.run('DELETE FROM dialogs WHERE tg_id = :t', { ':t': user });
  await insert('dialogs', { tg_id: user, kind, data: JSON.stringify(data || {}), message_id: messageId, created_at: now() });
}
const getDialog = (user) => q.get('SELECT * FROM dialogs WHERE tg_id = :t', { ':t': user });
export const clearDialog = (user) => q.run('DELETE FROM dialogs WHERE tg_id = :t', { ':t': user });

/** Показать экран: заменить сообщение с вопросом или прислать новое. */
async function show(chatId, messageId, scr) {
  let shown = messageId && (await ui.edit(chatId, messageId, scr.text, scr.markup)) ? messageId : null;
  if (!shown) shown = await ui.html(chatId, scr.text, { reply_markup: scr.markup });
  await trackPanel(chatId, messageId, shown, scr);
}

// ---------- самообновление панели обменника ----------

const PANEL_TTL_SEC = 3 * 86400; // старые панели не трогаем
const PANEL_MAX = 100;
const panelBody = (scr) => scr.text + '\n' + JSON.stringify(scr.markup || null);

/**
 * Запомнить панель обменника, показанную в личке, или забыть её, если на месте
 * панели теперь другой экран (иначе обновление затёрло бы этот экран).
 */
async function trackPanel(chatId, oldMessageId, messageId, scr) {
  if (scr.panel && messageId && chatId > 0) {
    const row = { message_id: messageId, tg_id: chatId, exchanger_id: scr.panel, body: panelBody(scr), shown_at: now() };
    const cur = await q.get('SELECT id FROM panels WHERE chat_id = :c', { ':c': chatId });
    if (cur) await q.run('UPDATE panels SET message_id = :message_id, tg_id = :tg_id, exchanger_id = :exchanger_id, body = :body, shown_at = :shown_at WHERE id = :id', { ...Object.fromEntries(Object.entries(row).map(([k, v]) => [`:${k}`, v])), ':id': cur.id });
    else await insert('panels', { chat_id: chatId, ...row });
    return;
  }
  for (const m of new Set([oldMessageId, messageId].filter(Boolean))) {
    await q.run('DELETE FROM panels WHERE chat_id = :c AND message_id = :m', { ':c': chatId, ':m': m });
  }
}

/**
 * Обновить открытые панели обменников. Вызывается после каждого входящего
 * обновления (фоновых задач на платформе нет): панель перерисовывается, и
 * сообщение редактируется, только если текст или кнопки изменились — так нет
 * лишних запросов к Telegram. Смена суток тоже подхватывается при первом
 * обновлении после полуночи.
 */
export async function refreshPanels() {
  let rows;
  try {
    rows = await q.all('SELECT * FROM panels WHERE shown_at >= :t ORDER BY shown_at DESC LIMIT :n', { ':t': now() - PANEL_TTL_SEC, ':n': PANEL_MAX });
  } catch (e) {
    console.error('panels: read failed', e?.message || e);
    return;
  }
  for (const p of rows) {
    try {
      let scr = null;
      try { scr = await scrExchanger(p.tg_id, p.exchanger_id); } catch (e) { if (!(e instanceof Denied)) throw e; }
      if (!scr) { await q.run('DELETE FROM panels WHERE id = :id', { ':id': p.id }); continue; }
      const body = panelBody(scr);
      if (body === p.body) continue;
      if (await ui.edit(p.chat_id, p.message_id, scr.text, scr.markup)) {
        await q.run('UPDATE panels SET body = :b WHERE id = :id', { ':b': body, ':id': p.id });
      } else {
        await q.run('DELETE FROM panels WHERE id = :id', { ':id': p.id }); // сообщение удалено или недоступно
      }
    } catch (e) {
      console.error('panels: refresh failed', e?.message || e);
    }
  }
}

const retry = async (chatId, d, problem) => {
  await ui.html(chatId, `⚠️ ${esc(problem)}\n\n✍️ ${esc(PROMPTS[d.kind])}`, { reply_markup: kb([[btn('✖ Отмена', 'x')]]) });
  return true;
};

async function bankPicker(chatId, messageId, title) {
  const banks = await allBanks();
  return show(chatId, null, {
    text: `🏦 ${esc(title)}\n\nВыберите банк:`,
    markup: kb([...rows2(banks.map((bk) => btn(bk.name, `bk:${bk.id}`))), [btn('✖ Отмена', 'x')]]),
  });
}

/** Обработать текст, если пользователь в шаге ввода. Возвращает true, если текст обработан. */
export async function handleInput(msg) {
  const user = msg.from.id;
  const d = await getDialog(user);
  if (!d) return false;
  const text = String(msg.text || '').trim();
  const chat = msg.chat.id;
  const data = JSON.parse(d.data || '{}');
  if (!text) return retry(chat, d, 'Нужен текст.');
  try {
    switch (d.kind) {
      case 'rate': {
        if (!rateOk(text)) return retry(chat, d, 'Не похоже на курс.');
        const ex = await byId('exchangers', data.ex);
        await sv.changeRate(ex, text.replace(',', '.'), user);
        await clearDialog(user);
        await ui.html(chat, `✅ Курс «${esc(ex.name)}»: ${b(text.replace(',', '.'))}`);
        return show(chat, null, await scrExchanger(user, ex.id)).then(() => true);
      }
      case 'prio': {
        need(isAdmin(user));
        if (!/^\d+$/.test(text)) return retry(chat, d, 'Нужно число.');
        await q.run('UPDATE exchangers SET priority = :p WHERE id = :id', { ':p': Number(text), ':id': data.ex });
        await audit(user, 'priority_changed', 'exchanger', data.ex, { new: Number(text) });
        await clearDialog(user);
        return show(chat, null, await scrExchanger(user, data.ex)).then(() => true);
      }
      case 'exnew': {
        await saveDialog(user, 'exnew_rate', { name: text }, null);
        await ui.html(chat, `✍️ ${esc(PROMPTS.exnew_rate)}`, { reply_markup: kb([[btn('✖ Отмена', 'x')]]) });
        return true;
      }
      case 'exnew_rate': {
        need(isAdmin(user));
        if (!rateOk(text)) return retry(chat, d, 'Не похоже на курс.');
        const id = await sv.addExchanger(data.name, text.replace(',', '.'), user);
        await clearDialog(user);
        return show(chat, null, await scrExchanger(user, id)).then(() => true);
      }
      case 'payee': {
        if (!legalForm(text)) return retry(chat, d, 'Получателем может быть только юрлицо или ИП. Имя должно начинаться с ООО, АО, ПАО или ИП.');
        await saveDialog(user, 'payee_inn', { ex: data.ex, name: text }, null);
        await ui.html(chat, `✍️ ${esc(PROMPTS.payee_inn)}`, { reply_markup: kb([[btn('✖ Отмена', 'x')]]) });
        return true;
      }
      case 'payee_inn': {
        const id = await sv.addPayee(data.ex, data.name, text, user);
        await clearDialog(user);
        await ui.html(chat, `✅ Получатель №${id} ${b(data.name)} добавлен. Теперь добавьте ему счета: телефон СБП и банк.`);
        return show(chat, null, await scrAccounts(user, data.ex)).then(() => true);
      }
      case 'accadd':
      case 'accedit': {
        const p10 = phone10(text);
        if (!p10) return retry(chat, d, 'Не понял номер. Нужен мобильный номер РФ.');
        await saveDialog(user, `${d.kind}_bank`, { ...data, phone: p10 }, null);
        await bankPicker(chat, null, `Телефон ${formatPhone(p10)}`);
        return true;
      }
      case 'order_req': {
        if (text.length > sv.MAX_MANUAL_REQUISITES_LEN) {
          return retry(chat, d, `Реквизиты слишком длинные (максимум ${sv.MAX_MANUAL_REQUISITES_LEN} символов). Пришлите короче.`);
        }
        const r = await sv.takeOrderManual(data.order, text, user, data.chat, sv.displayName(msg.from));
        await clearDialog(user);
        if (r === sv.TAKE.ok) {
          await ui.html(chat, `✅ Реквизиты по ${b(`заявке №${data.order}`)} отправлены клиенту.`);
        } else {
          await ui.html(chat, `⚠️ ${esc(sv.TAKE_TEXT[r] || 'Не удалось выдать реквизиты.')}`);
        }
        return true;
      }
      case 'pjnew': {
        const id = await sv.addProject(text, user);
        await clearDialog(user);
        return show(chat, null, await scrProject(user, id)).then(() => true);
      }
      case 'pjren': {
        const p = await byId('projects', data.pj);
        need(p, 'Проект не найден.');
        await sv.renameProject(p, text, user);
        await clearDialog(user);
        return show(chat, null, await scrProject(user, p.id)).then(() => true);
      }
      case 'po': {
        const [amount, ...rest] = text.split(/\s+/);
        const o = await byId('orders', data.order);
        need(o, 'Заявка не найдена.');
        const r = await sv.confirmPayout(o, user, amount, rest.join(' ') || null);
        await clearDialog(user);
        await ui.html(chat, `✅ Выплата по заявке №${o.id} подтверждена: ${b(`${r.usdt} USDT`)}. Клиент уведомлён.\n📎 Можно приложить скриншот выплаты — он уйдёт клиенту.`,
          { reply_markup: kb(sv.proofButtons(await sv.payoutOf(o.id))) });
        return show(chat, null, await scrProfile(user, (await byId('clients', o.client_id)).tg_id)).then(() => true);
      }
      case 'pp':
        return retry(chat, d, 'Нужна картинка, а не текст.');
      case 'find': {
        const id = await findUser(text);
        if (!id) return retry(chat, d, 'Не нашёл. По @username находятся только те, кто уже писал боту.');
        await clearDialog(user);
        return show(chat, null, await scrProfile(user, id)).then(() => true);
      }
      case 'mbr':
      case 'mbrl': {
        const r = await sv.grantRole(data.ex, text, sv.MEMBER, user);
        await clearDialog(user);
        if (r.status === 'added') await ui.html(chat, `✅ ${b(await sv.personName(r.tgId))} добавлен в команду.`);
        else await ui.html(chat, `⏳ @${esc(r.username)} ещё не писал боту. Роль включится, как только он напишет боту что угодно (ждём ${PENDING_ROLE_TTL_HOURS} ч).\n\nЧтобы было быстрее, попросите его открыть бота и нажать «Старт».`);
        return show(chat, null, await scrTeam(user, data.ex)).then(() => true);
      }
      case 'cloff':
      case 'clon': {
        if (!/^\d+$/.test(text)) return retry(chat, d, 'Нужен числовой Telegram ID.');
        const c = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': Number(text) });
        if (!c) return retry(chat, d, 'Клиент с таким ID не найден.');
        await q.run('UPDATE clients SET active = :a WHERE id = :id', { ':a': d.kind === 'clon' ? 1 : 0, ':id': c.id });
        await audit(user, d.kind === 'clon' ? 'client_on' : 'client_off', 'client', c.id);
        await clearDialog(user);
        await ui.html(chat, `${d.kind === 'clon' ? '✅' : '⛔'} Клиент ${b(c.name)} ${d.kind === 'clon' ? 'включён' : 'отключён'}.`);
        return show(chat, null, await scrClients(user)).then(() => true);
      }
      default:
        // Шаг ждёт кнопку (выбор банка), а пришёл текст
        if (d.kind.endsWith('_bank')) { await bankPicker(chat, null, 'Выберите банк кнопкой ниже.'); return true; }
        await clearDialog(user);
        return false;
    }
  } catch (e) {
    if (e instanceof sv.UserError) return retry(chat, d, e.message);
    if (e instanceof Denied) { await clearDialog(user); await ui.html(chat, `⛔ ${esc(e.message)}`); return true; }
    throw e;
  }
}

/**
 * Картинка от сотрудника сети в шаге ввода: скриншот выплаты.
 * «pp» — приложить к подтверждённой выплате; «po» — подтвердить выплату
 * (сумма и хеш в подписи, без подписи — по курсу) и сразу приложить.
 * Возвращает true, если сообщение обработано.
 */
export async function handleMedia(msg, file) {
  const user = msg.from.id;
  const d = await getDialog(user);
  if (!d || !['po', 'pp'].includes(d.kind)) return false;
  const chat = msg.chat.id;
  const data = JSON.parse(d.data || '{}');
  try {
    need(isAdmin(user));
    if (file.size > MAX_RECEIPT_BYTES) return retry(chat, d, 'Файл больше 10 МБ.');
    if (!sv.isImageFile(file)) return retry(chat, d, 'Нужна картинка: скриншот или фото (можно файлом PNG/JPG).');
    const o = await byId('orders', data.order);
    need(o, 'Заявка не найдена.');
    let head = '';
    if (d.kind === 'po') {
      const [amount, ...rest] = String(msg.caption || '').trim().split(/\s+/).filter(Boolean);
      const r = await sv.confirmPayout(o, user, amount || null, rest.join(' ') || null);
      head = `✅ Выплата по заявке №${o.id} подтверждена: ${b(`${r.usdt} USDT`)}. Клиент уведомлён.\n`;
    }
    const { replaced } = await sv.attachPayoutProof(o, user, file);
    await clearDialog(user);
    await ui.html(chat, `${head}🖼 Скриншот выплаты по заявке №${o.id} ${replaced ? 'заменён' : 'приложен'} и отправлен клиенту.`);
    return show(chat, null, await scrPayout(user, o.id)).then(() => true);
  } catch (e) {
    if (e instanceof sv.UserError) return retry(chat, d, e.message);
    if (e instanceof Denied) { await clearDialog(user); await ui.html(chat, `⛔ ${esc(e.message)}`); return true; }
    throw e;
  }
}

async function pickBank(cb, bankId) {
  const user = cb.from.id;
  const d = await getDialog(user);
  if (!d || !d.kind.endsWith('_bank')) return ui.answer(cb, 'Этот выбор уже не актуален.', true);
  const data = JSON.parse(d.data || '{}');
  const bank = await byId('banks', bankId);
  need(bank, 'Банк не найден.');
  let exId;
  if (d.kind === 'accadd_bank') {
    const payee = await byId('payees', data.payee);
    const id = await sv.addAccount(payee, data.phone, bank, user);
    exId = payee.exchanger_id;
    await ui.toAdmins(`💳 Добавлен счёт №${id}: ${esc(formatPhone(data.phone))}, ${esc(bank.name)}, получатель ${b(payee.receipt_name)} (${esc(await sv.personName(user))}).`);
  } else {
    const acc = await byId('accounts', data.acc);
    await sv.editAccount(acc, data.phone, bank, user);
    exId = (await byId('payees', acc.payee_id)).exchanger_id;
    await ui.toAdmins(`💳 Счёт №${acc.id} изменён: ${esc(formatPhone(data.phone))}, ${esc(bank.name)} (${esc(await sv.personName(user))}).`);
  }
  await clearDialog(user);
  await ui.answer(cb, 'Сохранено.');
  return show(cb.message.chat.id, cb.message.message_id, await scrAccounts(user, exId));
}

// ---------- кнопки ----------

async function action(cb, name, x, y) {
  const user = cb.from.id;
  switch (name) {
    case 'exdel': {
      need(isAdmin(user));
      const ex = await byId('exchangers', x);
      need(ex && !ex.deleted_at, 'Обменник уже удалён.');
      await sv.deleteExchanger(ex, user);
      await ui.answer(cb, 'Обменник удалён.');
      return scrExchangers(user);
    }
    case 'exrs': {
      need(isAdmin(user));
      const ex = await byId('exchangers', x);
      need(ex, 'Обменник не найден.');
      await sv.restoreExchanger(ex, user);
      return scrExchanger(user, ex.id);
    }
    case 'exon': {
      need(isAdmin(user));
      const ex = await byId('exchangers', x);
      need(ex && !ex.deleted_at, 'Обменник удалён.');
      await q.run('UPDATE exchangers SET active = :a WHERE id = :id', { ':a': ex.active ? 0 : 1, ':id': ex.id });
      await audit(user, ex.active ? 'exchanger_off' : 'exchanger_on', 'exchanger', ex.id);
      return scrExchanger(user, ex.id);
    }
    case 'inv':
      return scrInvite(user, x, y);
    case 'rm': {
      const m = await byId('team_members', x);
      need(m, 'Сотрудник уже удалён.');
      await sv.removeMember(m, user);
      const ex = await byId('exchangers', m.exchanger_id);
      if (ex?.chat_id) await ui.toChat(ex.chat_id, `👋 ${b(await sv.personName(m.tg_id))} больше не в команде.`);
      return scrTeam(user, m.exchanger_id);
    }
    case 'clt': {
      need(isAdmin(user));
      const c = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': x });
      need(c, 'Клиент не найден.');
      await q.run('UPDATE clients SET active = :a WHERE id = :id', { ':a': c.active ? 0 : 1, ':id': c.id });
      await audit(user, c.active ? 'client_off' : 'client_on', 'client', c.id);
      return scrProfile(user, x);
    }
    case 'pdel': {
      const p = await byId('pending_roles', x);
      need(p && !p.used_by, 'Уже неактуально.');
      await sv.cancelPending(p, user);
      return scrTeam(user, p.exchanger_id);
    }
    case 'acon': {
      const acc = await byId('accounts', x);
      need(acc, 'Счёт не найден.');
      await sv.setAccountEnabled(acc, acc.status !== 'active', user);
      return scrAccount(user, acc.id);
    }
    case 'susp': {
      const acc = await byId('accounts', x);
      need(acc, 'Счёт не найден.');
      await sv.setAccountSuspended(acc, acc.status !== 'suspended', user);
      return scrAccount(user, acc.id);
    }
    case 'pyon': {
      const p = await byId('payees', x);
      need(p, 'Получатель не найден.');
      if (!p.active && payeeKind(p.receipt_name, p.inn).error) throw new sv.UserError('Получатель не проходит проверку ЮЛ/ИП. Заведите его заново с верным именем и ИНН.');
      await sv.setPayeeActive(p, !p.active, user);
      return scrPayee(user, p.id);
    }
    case 'pjon': {
      const p = await byId('projects', x);
      need(p, 'Проект не найден.');
      await sv.setProjectActive(p, !p.active, user);
      return scrProject(user, p.id);
    }
    case 'pjdel': {
      const p = await byId('projects', x);
      need(p, 'Проект уже удалён.');
      await sv.deleteProject(p, user);
      return scrProjects(user);
    }
    case 'pjset': {
      need(isAdmin(user));
      const c = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': x });
      need(c, 'Клиент не найден.');
      await sv.setClientProject(c, Number(y), user);
      return scrProfile(user, x);
    }
    default:
      return null;
  }
}

async function screen(user, name, x, y) {
  switch (name) {
    case 'home': return scrHome(user);
    case 'exs': return scrExchangers(user);
    case 'exm': return scrExchangerMore(user, Number(x));
    case 'exdc': return scrExchangerDeleteConfirm(user, Number(x));
    case 'exdl': return scrExchangersDeleted(user);
    case 'ex': return scrExchanger(user, Number(x));
    case 'bind': return scrBind(user, Number(x));
    case 'team': return scrTeam(user, Number(x));
    case 'rmc': return scrRemoveConfirm(user, Number(x));
    case 'accs': return scrAccounts(user, Number(x));
    case 'ac': return scrAccount(user, Number(x));
    case 'py': return scrPayee(user, Number(x));
    case 'ord': return scrOrders(user, x);
    case 'cl': return scrClients(user);
    case 'clf': return scrClientFolder(user, x, y);
    case 'clord': return scrClientOrders(user, Number(x));
    case 'stf': return scrStaff(user);
    case 'stx':
    case 'stn': return scrStaffList(user, name, x);
    case 'pf': return scrProfile(user, Number(x));
    case 'pfo': {
      const o = await byId('orders', Number(x));
      need(o, 'Заявка не найдена.');
      return scrProfile(user, (await byId('clients', o.client_id)).tg_id);
    }
    case 'po': return scrPayout(user, Number(x));
    case 'my': return scrMyOrders(user);
    case 'pjme': return scrMyProject(user);
    case 'pjs': return scrProjects(user);
    case 'pj': return scrProject(user, Number(x));
    case 'pjc': return scrClientProjectPick(user, Number(x));
    default: return null;
  }
}

const INPUT_KEYS = { po: 'order', pp: 'order', mbr: 'ex', mbrl: 'ex', rate: 'ex', prio: 'ex', payee: 'ex', accadd: 'payee', accedit: 'acc', pjren: 'pj' };

/** Кнопки меню: m:… (экран), a:… (действие), i:… (ввод), bk:… (банк), x (отмена). */
export async function onMenuCallback(cb, parts) {
  const [kind, name, x, y] = parts;
  const user = cb.from.id;
  const chat = cb.message.chat.id;
  try {
    if (kind === 'x') {
      await clearDialog(user);
      await ui.answer(cb, 'Отменено.');
      const scr = await scrHome(user);
      if (scr) await show(chat, cb.message.message_id, scr);
      return true;
    }
    if (kind === 'bk') { await pickBank(cb, Number(name)); return true; }
    if (kind === 'i') {
      const key = INPUT_KEYS[name];
      await startInput(cb, name, key ? { [key]: Number(x) } : {});
      await ui.answer(cb, '');
      return true;
    }
    await clearDialog(user);
    const scr = kind === 'm' ? await screen(user, name, x, y) : await action(cb, name, Number(x), y);
    if (!scr) { await ui.answer(cb, 'Нет доступа.', true); return true; }
    await show(chat, cb.message.message_id, scr);
    await ui.answer(cb, '');
  } catch (e) {
    if (e instanceof sv.UserError || e instanceof Denied) { await ui.answer(cb, e.message, true); return true; }
    throw e;
  }
  return true;
}

/** Отправить главное меню новым сообщением. Возвращает false, если меню нет (клиент). */
/**
 * Панель обменника в чате команды. Ввод реквизитов (имя получателя, ИНН,
 * телефон) идёт в личке с ботом — кнопки открывают нужный экран там.
 */
export async function groupPanel(chatId, ex) {
  const name = await botUsername();
  const accs = await q.get("SELECT COUNT(*) AS n FROM accounts a JOIN payees p ON p.id = a.payee_id WHERE p.exchanger_id = :e AND p.active = 1 AND a.status = 'active'", { ':e': ex.id });
  const text = [
    `🏪 ${b(ex.name)} · ${b(ex.rate)} ₽/USDT`,
    accs.n ? `💳 Выдаётся сохранённых счетов: ${accs.n} (также можно вводить вручную)` : '💳 Сохранённых счетов нет — реквизиты можно вводить вручную по каждой заявке',
    '',
    'Реквизиты, курс и коллег настраивают в личке с ботом — кнопка откроет нужный экран.',
  ].join('\n');
  const link = (p) => `https://t.me/${name}?start=${p}_${ex.id}`;
  const markup = name
    ? kb([[urlBtn('💳 Реквизиты', link('accs')), urlBtn('👥 Команда', link('team'))], [urlBtn('📈 Курс и настройки', link('ex'))]])
    : kb([]);
  await ui.html(chatId, text, { reply_markup: markup });
}

const DEEP = { accs: 'accs', team: 'team', ex: 'ex' };
/** Открыть экран по ссылке из чата команды: /start accs_1 или ввод реквизитов /start req_1. true, если ссылка распознана. */
export async function openDeepLink(chatId, user, arg) {
  const req = /^req_(\d+)$/.exec(arg || '');
  if (req) {
    const orderId = Number(req[1]);
    const offer = await q.get(
      `SELECT o.* FROM offers o
         JOIN team_members m ON m.exchanger_id = o.exchanger_id
        WHERE o.order_id = :ord AND o.open = 1 AND m.tg_id = :u
        ORDER BY o.id DESC`,
      { ':ord': orderId, ':u': user },
    );
    const order = await byId('orders', orderId);
    if (!offer || !order || order.status !== S.awaiting) {
      const msg = order && order.status !== S.awaiting
        ? `⚠️ Заявка №${orderId} уже взята или закрыта.`
        : `⚠️ Заявка №${orderId} недоступна для вашей команды или уже передана дальше.`;
      await ui.html(chatId, msg);
      return true;
    }
    const bank = await sv.orderBank(order.id);
    await saveDialog(user, 'order_req', { order: order.id, chat: offer.chat_id }, null);
    await ui.html(
      chatId,
      [
        `✍️ ${b(`Реквизиты по заявке №${order.id}`)}`,
        `💰 Сумма: ${b(ui.rub(order.amount))}${bank ? ` · ${esc(bank.name)}` : ''}`,
        '',
        esc(PROMPTS.order_req),
      ].join('\n'),
      { reply_markup: kb([[btn('✖ Отмена', 'x')]]) },
    );
    return true;
  }
  const m = /^(accs|team|ex)_(\d+)$/.exec(arg || '');
  if (!m) return false;
  try {
    await show(chatId, null, await screen(user, DEEP[m[1]], m[2]));
  } catch (e) {
    if (e instanceof Denied) { await ui.html(chatId, `⛔ ${esc(e.message)}`); return true; }
    throw e;
  }
  return true;
}

export async function sendHome(chatId, user) {
  const scr = await scrHome(user);
  if (!scr) return false;
  await show(chatId, null, scr);
  return true;
}

export async function isStaff(user) {
  return isAdmin(user) || !!(await q.get('SELECT id FROM team_members WHERE tg_id = :t', { ':t': user }));
}

/**
 * Тексты кнопок старой постоянной клавиатуры внизу экрана. Клавиатуры больше нет,
 * но у кого она ещё не убралась, нажатие по-прежнему открывает меню или профиль.
 */
export const LEGACY_MENU_BUTTON = '☰ Меню';
export const LEGACY_PROFILE_BUTTON = '🪪 Профиль';

/** Прислать профиль новым сообщением. */
export async function sendProfile(chatId, user) {
  const scr = await scrProfile(user, user);
  await ui.html(chatId, scr.text, { reply_markup: scr.markup });
}
