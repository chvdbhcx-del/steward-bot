// Меню на кнопках для сотрудника сети и команд обменников.
// Экран — функция, возвращающая { text, markup }. Кнопки меняют экран в том же
// сообщении. Когда нужен ввод текста (курс, телефон, название), бот запоминает
// шаг в таблице dialogs и ждёт следующее сообщение пользователя.
import { api } from 'sdk';
import { q, byId, insert, now, audit } from './store.js';
import { S } from './status.js';
import { isAdmin, BOT_USERNAME, INVITE_TTL_HOURS, PENDING_ROLE_TTL_HOURS } from './config.js';
import { formatAmount, formatPhone, phone10, payeeKind, legalForm, parseAmount } from './normalize.js';
import * as sv from './services.js';
import { esc, b, code, kb, btn, urlBtn } from './ui.js';
import * as ui from './ui.js';
<<<<<<< HEAD
import { allBanks } from './banks.js';
=======
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1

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

let cachedUsername = BOT_USERNAME || null;
async function botUsername() {
  if (cachedUsername) return cachedUsername;
  try {
    const me = await api.getMe();
    if (me && typeof me === 'object' && me.username) cachedUsername = me.username;
  } catch (e) { console.error('getMe failed', e?.message || e); }
  return cachedUsername;
}

class Denied extends Error {}
const need = (ok, text = 'Нет доступа.') => { if (!ok) throw new Denied(text); };

// ---------- экраны ----------

async function scrHome(user) {
  if (isAdmin(user)) {
    const exs = await q.all('SELECT * FROM exchangers');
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
        [btn('🏪 Обменники', 'm:exs'), btn('📋 Заявки', 'm:ord:today')],
        ...(unpaid ? [[btn(`💸 К выплате (${unpaid})`, 'm:ord:payout')]] : []),
<<<<<<< HEAD
        [btn('👤 Клиенты', 'm:cl'), btn('🔎 Найти пользователя', 'i:find')],
        [btn('🪪 Мой профиль', `m:pf:${user}`)],
=======
        [btn('🏦 Банки', 'm:banks'), btn('👤 Клиенты', 'm:cl')],
        [btn('🔎 Найти пользователя', 'i:find'), btn('🪪 Мой профиль', `m:pf:${user}`)],
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
        [btn('🔄 Обновить', 'm:home')],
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
  const exs = await q.all('SELECT * FROM exchangers ORDER BY priority, id');
  return {
    text: `🏪 ${b('Обменники')}\n\nПорядок в списке — порядок, в котором обменники получают заявки.` + (exs.length ? '' : '\n\nПока ни одного. Добавьте первый.'),
    markup: kb([
      ...exs.map((e) => [btn(`${e.active ? '🟢' : '⚪️'} ${e.priority}. ${e.name} · ${e.rate}${e.chat_id ? '' : ' · нет чата'}`, `m:ex:${e.id}`)]),
      [btn('➕ Добавить обменник', 'i:exnew')],
      home(),
    ]),
  };
}

async function scrExchanger(user, exId) {
  const ex = await byId('exchangers', exId);
  need(ex, 'Обменник не найден.');
  const role = await sv.memberRole(ex.id, user);
  const admin = isAdmin(user);
  need(admin || role);
  const manage = admin || !!role;
  const team = await sv.teamOf(ex.id);
  const accs = await q.get("SELECT COUNT(*) AS n FROM accounts a JOIN payees p ON p.id = a.payee_id WHERE p.exchanger_id = :e AND p.active = 1 AND a.status = 'active'", { ':e': ex.id });
  const today = await q.get('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS sum FROM orders WHERE exchanger_id = :e AND status = :s AND created_at >= :t', { ':e': ex.id, ':s': S.accepted, ':t': todayStart() });
  const text = [
    `🏪 ${b(ex.name)}${admin ? ` · №${ex.id}` : ''}`,
    '',
    `${ex.active ? '🟢 Принимает заявки' : '⚪️ Отключён'}`,
    `📈 Курс: ${b(ex.rate)} ₽/USDT`,
    admin ? `↕️ Очередь: ${ex.priority}` : null,
    `💬 Чат команды: ${ex.chat_id ? 'привязан' : '⚠️ не привязан'}`,
    `💳 Счетов выдаётся: ${accs.n}`,
    `👥 В команде: ${team.length}`,
    `✅ Сегодня принято: ${today.n} на ${esc(ui.rub(today.sum))}`,
    role ? `\nВы — ${sv.ROLE[role]}` : null,
  ].filter((x) => x !== null).join('\n');
  const rows = [
    [btn('💳 Счета', `m:accs:${ex.id}`), btn('👥 Команда', `m:team:${ex.id}`)],
  ];
  if (manage) rows.push([btn('📈 Изменить курс', `i:rate:${ex.id}`)]);
  if (admin) {
    rows.push([btn('↕️ Очередь', `i:prio:${ex.id}`), btn(ex.active ? '⏸ Отключить' : '▶️ Включить', `a:exon:${ex.id}`)]);
    rows.push([btn(ex.chat_id ? '🔗 Перепривязать чат' : '🔗 Привязать чат', `m:bind:${ex.id}`)]);
    rows.push(back('m:exs', '⬅️ К обменникам'));
  } else {
    const n = (await sv.memberExchangers(user)).length;
    rows.push(n > 1 ? back('m:home', '⬅️ К обменникам') : [btn('🪪 Мой профиль', `m:pf:${user}`), btn('🔄 Обновить', `m:ex:${ex.id}`)]);
  }
  return { text, markup: kb(rows) };
}

async function scrBind(user, exId) {
  need(isAdmin(user));
  const ex = await byId('exchangers', exId);
  need(ex, 'Обменник не найден.');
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
  need(ex, 'Обменник не найден.');
  const admin = isAdmin(user);
  const role = await sv.memberRole(ex.id, user);
  need(admin || role);
  const team = await sv.teamOf(ex.id);
  const lines = [];
  const rm = [];
  for (const m of team) {
    const name = await sv.personName(m.tg_id);
    lines.push(`👤 ${esc(name)}${m.tg_id === user ? ' (вы)' : ''}`);
    const canRemove = m.tg_id !== user && (admin || !!role);
    if (canRemove) rm.push(btn(`✖ ${short(name, 18)}`, `m:rmc:${m.id}`));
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
        ? `Добавить человека можно по @username (или Telegram ID) либо одноразовой ссылкой на ${INVITE_TTL_HOURS} ч. Если человек ещё не писал боту, роль включится, когда он напишет.`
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
  need(ex, 'Обменник не найден.');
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
  need(ex, 'Обменник не найден.');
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

<<<<<<< HEAD
=======
async function scrBanks(user) {
  need(isAdmin(user));
  const banks = await q.all('SELECT * FROM banks ORDER BY name');
  const lines = [`🏦 ${b('Банки')}`, ''];
  for (const bk of banks) {
    const syn = JSON.parse(bk.synonyms || '[]');
    lines.push(`• ${b(bk.name)}${syn.length ? ` — ${esc(syn.join(', '))}` : ''}`);
  }
  if (!banks.length) lines.push('Банков пока нет.');
  lines.push('', 'Синонимы — как банк могут назвать руководители команд при вводе счёта.');
  return {
    text: lines.join('\n'),
    markup: kb([
      ...rows2(banks.map((bk) => btn(`✏️ ${short(bk.name, 16)}`, `i:banksyn:${bk.id}`))),
      [btn('➕ Добавить банк', 'i:banknew')],
      home(),
    ]),
  };
}

>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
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

async function scrClients(user) {
  need(isAdmin(user));
  const tot = await q.get('SELECT COUNT(*) AS n, COALESCE(SUM(active), 0) AS a FROM clients');
  const last = await q.all('SELECT * FROM clients ORDER BY id DESC LIMIT 10');
  return {
    text: [
      `👤 ${b('Клиенты')}`,
      '',
      `Всего: ${tot.n}, активных: ${tot.a}`,
      'Клиентом автоматически становится любой, кто пишет боту в личку.',
      '',
      'Последние:',
      ...last.map((c) => `${c.active ? '🟢' : '⛔'} ${esc(c.name)} · ID ${code(c.tg_id)}`),
      '',
      'Нажмите на клиента, чтобы открыть профиль.',
    ].join('\n'),
    markup: kb([
      ...rows2(last.map((c) => btn(`${c.active ? '🟢' : '⛔'} ${short(c.name, 18)}`, `m:pf:${c.tg_id}`))),
      [btn('🔎 Найти по @username или ID', 'i:find')],
      home(),
    ]),
  };
}

// ---------- профиль ----------

const ORDER_SHORT = (o) => `${STATUS_ICON[o.status] || '•'} №${o.id} · ${esc(formatAmount(o.amount))} ₽ · ${esc(o.status)} · ${esc(ui.dateTime(o.created_at).slice(0, 10))}`;

const myClient = (user) => q.get('SELECT * FROM clients WHERE tg_id = :t AND active = 1', { ':t': user });

/** Короткий профиль клиента: итог, ожидающая выплата, кошелёк. Подробности за кнопками. */
async function scrClientProfile(user, client) {
  const person = await q.get('SELECT name FROM people WHERE tg_id = :t', { ':t': user });
  const sum = await q.get('SELECT COALESCE(SUM(amount), 0) AS s FROM orders WHERE client_id = :c AND status = :acc', { ':c': client.id, ':acc': S.accepted });
  const got = await sv.usdtReceived(client.id);
  const unpaid = (await sv.unpaidOrders(client.id)).reduce((x, o) => x + Number(sv.usdtDue(o) || 0), 0);
  const w = await sv.walletOf(client.id);
  const rub = `${formatAmount(sum.s).replace(/,00$/, '')} ₽`;
  return {
    text: [
      `🪪 ${b(person?.name || client.name)}`,
      '',
      `Обменяно: ${b(rub)} · получено ${b(`${got.toFixed(2)} USDT`)}`,
      unpaid > 0 ? `💸 Ждёт выплаты: ${esc(unpaid.toFixed(2))} USDT` : null,
      w ? `👛 ${sv.walletShort(w)}${w.label ? ` · ${esc(w.network)}` : ''}` : '👛 Кошелёк не указан — укажите, чтобы получать USDT',
    ].filter((x) => x !== null).join('\n'),
    markup: kb([[btn('📋 Заявки', 'm:my'), btn(w ? '👛 Кошелёк' : '👛 Указать кошелёк', w ? 'm:mw' : 'i:wal')]]),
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

async function scrMyWallet(user) {
  const client = await myClient(user);
  need(client);
  const w = await sv.walletOf(client.id);
  if (!w) return { text: '👛 Кошелёк не указан.', markup: kb([[btn('👛 Указать кошелёк USDT', 'i:wal')], back(`m:pf:${user}`)]) };
  return {
    text: `👛 ${b(w.label || 'Кошелёк')} · ${esc(w.network)}\n${code(w.address)}`,
    markup: kb([[btn('✏️ Изменить', 'i:wal'), btn('🏷 Название', 'i:walname')], back(`m:pf:${user}`)]),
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
  let wallet = null;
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
    wallet = await sv.walletOf(client.id);
    const unpaid = await sv.unpaidOrders(client.id);
    const unpaidUsdt = unpaid.reduce((x, o) => x + Number(sv.usdtDue(o) || 0), 0);
    lines.push('', b('Обмены'),
      `📋 Заявок: ${st.n}, успешных: ${st.ok}`,
      `💰 Обменяно: ${b(ui.rub(st.sum))}`,
      `🪙 Получено USDT: ${b(usdtGot.toFixed(2))}`,
      wallet ? `👛 Кошелёк для выплат: ${wallet.label ? `«${esc(wallet.label)}» · ` : ''}${b(wallet.network)}\n${code(wallet.address)}` : `👛 Кошелёк для выплат: ${b('не указан')}${self ? ' — укажите, чтобы получать USDT' : ''}`,
      unpaid.length ? `💸 Ждёт выплаты: ${unpaid.length} ${unpaid.length === 1 ? 'заявка' : 'заявки'} · ≈ ${esc(unpaidUsdt.toFixed(2))} USDT` : null,
      st.first ? `📅 Первая заявка: ${esc(ui.dateTime(st.first).slice(0, 10))}` : null,
      active ? `⏳ Сейчас: ${b(`заявка №${active.id}`)} · ${esc(active.status.toLowerCase())}` : null);
    const paid = new Set((await q.all('SELECT order_id FROM payouts WHERE client_id = :c', { ':c': client.id })).map((r) => r.order_id));
    if (last.length) lines.push('', b('Последние заявки'), ...last.map((o) => ORDER_SHORT(o) + (paid.has(o.id) ? ' · 💸 выплачено' : o.status === S.accepted ? ' · ждёт выплаты' : '')));
    if (admin) clientUnpaid = unpaid;
  }

  const rows = [];
  if (self && client && !memberships.length && !isAdmin(tgId)) rows.push([btn(wallet ? '✏️ Изменить кошелёк' : '👛 Указать кошелёк USDT', 'i:wal'), wallet ? btn('🏷 Название', 'i:walname') : null].filter(Boolean));
  if (admin) rows.push(...rows2(clientUnpaid.slice(0, 4).map((o) => btn(`💸 Выплата №${o.id} · ${sv.usdtDue(o)} USDT`, `m:po:${o.id}`))));
  if (admin && client && !memberships.length) rows.push([btn(client.active ? '⛔ Отключить клиента' : '✅ Включить клиента', `a:clt:${tgId}`)]);
  for (const m of memberships) {
    const canRm = !self && (admin || leadOf.some((x) => x.id === m.id));
    if (canRm) rows.push([btn(`✖ Убрать из «${short(m.ex_name, 18)}»`, `m:rmc:${m.id}`)]);
  }
  // Кнопка-ссылка только по @username: ссылка tg://user в кнопке может не пройти из-за приватности
  if (!self && person?.username) rows.push([ui.urlBtn('💬 Написать в Telegram', `https://t.me/${person.username}`)]);
  rows.push([btn('🔄 Обновить', `m:pf:${tgId}`)]);
  if (admin && !self) rows.push([btn('⬅️ К клиентам', 'm:cl'), ...home()]);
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
      text: `💸 ${b(`Заявка №${o.id}`)}\n\nВыплата подтверждена: ${b(`${done.usdt} USDT`)}${done.wallet ? `\nКошелёк: ${code(done.wallet)}` : ''}${done.tx ? `\nХеш: ${code(done.tx)}` : ''}\n${esc(ui.dateTime(done.confirmed_at))}`,
      markup: kb([[btn('🪪 Профиль клиента', `m:pfo:${o.id}`)], home()]),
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
<<<<<<< HEAD
=======
  banknew: 'Пришлите название банка. Синонимы можно добавить через «|», например:\nСбербанк | Сбер, СберБанк Онлайн',
  banksyn: 'Пришлите синонимы через запятую, например: Сбер, СберБанк Онлайн',
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
  wal: 'Пришлите адрес кошелька USDT для выплат.\nTRC20 (TRON) начинается с T, ERC20 и BEP20 — с 0x.',
  walname: 'Как назвать кошелёк? До 32 символов, например: Binance, Основной, Trust Wallet.',
  po: 'Пришлите сумму USDT и, если есть, хеш транзакции через пробел. Например:\n157.07 0x3f2a…',
  find: 'Пришлите @username или Telegram ID пользователя.',
  mbr: 'Пришлите @username нового сотрудника команды (или его Telegram ID).',
  cloff: 'Пришлите Telegram ID клиента, которого нужно отключить.',
  clon: 'Пришлите Telegram ID клиента, которого нужно включить.',
};

async function startInput(cb, kind, data) {
  const user = cb.from.id;
  // Проверка прав до запроса ввода
  if (['rate', 'mbr', 'payee'].includes(kind)) need(await sv.canManage(user, data.ex));
<<<<<<< HEAD
  if (['prio', 'exnew', 'cloff', 'clon', 'mbrl', 'find', 'po'].includes(kind)) need(isAdmin(user));
=======
  if (['prio', 'exnew', 'banknew', 'banksyn', 'cloff', 'clon', 'mbrl', 'find', 'po'].includes(kind)) need(isAdmin(user));
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
  if (kind === 'accadd') { const p = await byId('payees', data.payee); need(p && (await sv.canManage(user, p.exchanger_id))); }
  if (kind === 'accedit') { const a = await sv.accountWithNames(data.acc); need(a && (await sv.canManage(user, a.exchanger_id))); }
  if (kind === 'wal' || kind === 'walname') need(await q.get('SELECT id FROM clients WHERE tg_id = :t AND active = 1', { ':t': user }));
  await saveDialog(user, kind, data, cb.message.message_id);
  await ui.edit(cb.message.chat.id, cb.message.message_id, `✍️ ${esc(PROMPTS[kind])}`, kb([[btn('✖ Отмена', 'x')]]));
}

/** После сохранения адреса предложить назвать кошелёк. */
async function askWalletName(chat, user, head, messageId = null) {
  await saveDialog(user, 'walname', {}, null);
  const text = `${head}\n\n✍️ ${esc(PROMPTS.walname)}`;
  const markup = kb([[btn('Без названия', `m:pf:${user}`)]]);
  if (messageId) await ui.edit(chat, messageId, text, markup);
  else await ui.html(chat, text, { reply_markup: markup });
}

async function saveDialog(user, kind, data, messageId) {
  await q.run('DELETE FROM dialogs WHERE tg_id = :t', { ':t': user });
  await insert('dialogs', { tg_id: user, kind, data: JSON.stringify(data || {}), message_id: messageId, created_at: now() });
}
const getDialog = (user) => q.get('SELECT * FROM dialogs WHERE tg_id = :t', { ':t': user });
export const clearDialog = (user) => q.run('DELETE FROM dialogs WHERE tg_id = :t', { ':t': user });

/** Показать экран: заменить сообщение с вопросом или прислать новое. */
async function show(chatId, messageId, scr) {
  if (messageId && (await ui.edit(chatId, messageId, scr.text, scr.markup))) return;
  await ui.html(chatId, scr.text, { reply_markup: scr.markup });
}

const retry = async (chatId, d, problem) => {
  await ui.html(chatId, `⚠️ ${esc(problem)}\n\n✍️ ${esc(PROMPTS[d.kind])}`, { reply_markup: kb([[btn('✖ Отмена', 'x')]]) });
  return true;
};

async function bankPicker(chatId, messageId, title) {
<<<<<<< HEAD
  const banks = await allBanks();
=======
  const banks = await q.all('SELECT * FROM banks ORDER BY name');
  if (!banks.length) return show(chatId, messageId, { text: '⚠️ В справочнике нет банков. Попросите сотрудника сети добавить банк.', markup: kb([home()]) });
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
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
        await ui.html(chat, `✅ Обменник ${b(data.name)} добавлен. Дальше: привяжите чат команды, заведите получателя и пригласите руководителя.`);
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
<<<<<<< HEAD
=======
      case 'banknew': {
        const [name, syn = ''] = text.split('|').map((x) => x.trim());
        if (!name) return retry(chat, d, 'Нужно название.');
        if (await q.get('SELECT id FROM banks WHERE name = :n', { ':n': name })) return retry(chat, d, 'Такой банк уже есть.');
        const id = await insert('banks', { name, synonyms: JSON.stringify(syn.split(',').map((x) => x.trim()).filter(Boolean)) });
        await audit(user, 'bank_added', 'bank', id, { name });
        await clearDialog(user);
        return show(chat, null, await scrBanks(user)).then(() => true);
      }
      case 'banksyn': {
        const list = text.split(',').map((x) => x.trim()).filter(Boolean);
        await q.run('UPDATE banks SET synonyms = :s WHERE id = :id', { ':s': JSON.stringify(list), ':id': data.bank });
        await audit(user, 'bank_synonyms', 'bank', data.bank, { new: list });
        await clearDialog(user);
        return show(chat, null, await scrBanks(user)).then(() => true);
      }
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
      case 'wal': {
        const client = await q.get('SELECT * FROM clients WHERE tg_id = :t AND active = 1', { ':t': user });
        need(client);
        const p = sv.parseWallet(text);
        if (!p) return retry(chat, d, 'Не похоже на адрес USDT. Проверьте и пришлите ещё раз.');
        if (p.network) {
          await sv.setWallet(client, p.network, p.address);
          await askWalletName(chat, user, `✅ Кошелёк сохранён: ${b(p.network)} ${code(p.address)}`);
          return true;
        }
        await saveDialog(user, 'wal_net', { address: p.address }, null);
        await ui.html(chat, `Адрес ${code(p.address)} подходит для двух сетей. В какой сети отправлять USDT?`, {
          reply_markup: kb([[btn('ERC20 (Ethereum)', 'wn:ERC20'), btn('BEP20 (BNB Chain)', 'wn:BEP20')], [btn('✖ Отмена', 'x')]]),
        });
        return true;
      }
      case 'walname': {
        // Клиент не стал называть кошелёк и сразу пишет заявку
        if (parseAmount(text.split('\n')[0].trim()) !== null || /^\d/.test(text.trim())) { await clearDialog(user); return false; }
        const client = await q.get('SELECT * FROM clients WHERE tg_id = :t AND active = 1', { ':t': user });
        need(client);
        const label = await sv.setWalletLabel(client, text);
        await clearDialog(user);
        await ui.html(chat, label ? `🏷 Кошелёк назван ${b(`«${label}»`)}.` : '🏷 Название убрано.');
        return show(chat, null, await scrProfile(user, user)).then(() => true);
      }
      case 'po': {
        const [amount, ...rest] = text.split(/\s+/);
        const o = await byId('orders', data.order);
        need(o, 'Заявка не найдена.');
        const r = await sv.confirmPayout(o, user, amount, rest.join(' ') || null);
        await clearDialog(user);
        await ui.html(chat, `✅ Выплата по заявке №${o.id} подтверждена: ${b(`${r.usdt} USDT`)}. Клиент уведомлён.`);
        return show(chat, null, await scrProfile(user, (await byId('clients', o.client_id)).tg_id)).then(() => true);
      }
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
        // Шаг ждёт кнопку (выбор банка или сети), а пришёл текст
        if (d.kind.endsWith('_bank')) { await bankPicker(chat, null, 'Выберите банк кнопкой ниже.'); return true; }
        if (d.kind === 'wal_net') { await ui.html(chat, 'Выберите сеть кнопкой выше или нажмите «Отмена».'); return true; }
        await clearDialog(user);
        return false;
    }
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
    case 'exon': {
      need(isAdmin(user));
      const ex = await byId('exchangers', x);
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
    default:
      return null;
  }
}

async function screen(user, name, x) {
  switch (name) {
    case 'home': return scrHome(user);
    case 'exs': return scrExchangers(user);
    case 'ex': return scrExchanger(user, Number(x));
    case 'bind': return scrBind(user, Number(x));
    case 'team': return scrTeam(user, Number(x));
    case 'rmc': return scrRemoveConfirm(user, Number(x));
    case 'accs': return scrAccounts(user, Number(x));
    case 'ac': return scrAccount(user, Number(x));
    case 'py': return scrPayee(user, Number(x));
<<<<<<< HEAD
=======
    case 'banks': return scrBanks(user);
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1
    case 'ord': return scrOrders(user, x);
    case 'cl': return scrClients(user);
    case 'pf': return scrProfile(user, Number(x));
    case 'pfo': {
      const o = await byId('orders', Number(x));
      need(o, 'Заявка не найдена.');
      return scrProfile(user, (await byId('clients', o.client_id)).tg_id);
    }
    case 'po': return scrPayout(user, Number(x));
    case 'my': return scrMyOrders(user);
    case 'mw': return scrMyWallet(user);
    default: return null;
  }
}

<<<<<<< HEAD
const INPUT_KEYS = { po: 'order', mbr: 'ex', mbrl: 'ex', rate: 'ex', prio: 'ex', payee: 'ex', accadd: 'payee', accedit: 'acc' };
=======
const INPUT_KEYS = { po: 'order', mbr: 'ex', mbrl: 'ex', rate: 'ex', prio: 'ex', payee: 'ex', accadd: 'payee', accedit: 'acc', banksyn: 'bank' };
>>>>>>> 7d4cdcf02d505a018e3c0395b55c25c15dc314f1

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
    if (kind === 'wn') {
      const d = await getDialog(user);
      if (!d || d.kind !== 'wal_net') { await ui.answer(cb, 'Этот выбор уже не актуален.', true); return true; }
      const client = await q.get('SELECT * FROM clients WHERE tg_id = :t AND active = 1', { ':t': user });
      need(client);
      const { address } = JSON.parse(d.data || '{}');
      await sv.setWallet(client, name, address);
      await ui.answer(cb, 'Кошелёк сохранён.');
      await askWalletName(chat, user, `✅ Кошелёк сохранён: ${b(name)} ${code(address)}`, cb.message.message_id);
      return true;
    }
    if (kind === 'i') {
      const key = INPUT_KEYS[name];
      await startInput(cb, name, key ? { [key]: Number(x) } : {});
      await ui.answer(cb, '');
      return true;
    }
    await clearDialog(user);
    const scr = kind === 'm' ? await screen(user, name, x) : await action(cb, name, Number(x), y);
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
export async function sendHome(chatId, user) {
  const scr = await scrHome(user);
  if (!scr) return false;
  await ui.html(chatId, scr.text, { reply_markup: scr.markup });
  return true;
}

export async function isStaff(user) {
  return isAdmin(user) || !!(await q.get('SELECT id FROM team_members WHERE tg_id = :t', { ':t': user }));
}

/** Постоянная кнопка «Меню» внизу экрана для сотрудников. */
export const MENU_BUTTON = '☰ Меню';
export const PROFILE_BUTTON = '🪪 Профиль';
export const menuKeyboard = { keyboard: [[{ text: MENU_BUTTON }, { text: PROFILE_BUTTON }]], resize_keyboard: true, is_persistent: true };
export const clientKeyboard = { keyboard: [[{ text: PROFILE_BUTTON }]], resize_keyboard: true, is_persistent: true };

/** Прислать профиль новым сообщением. */
export async function sendProfile(chatId, user) {
  const scr = await scrProfile(user, user);
  await ui.html(chatId, scr.text, { reply_markup: scr.markup });
}
