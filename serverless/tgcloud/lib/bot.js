// Маршрутизация входящих обновлений.
import { api } from 'sdk';
import { q, byId, audit, now } from './store.js';
import { S } from './status.js';
import { isAdmin, MAX_RECEIPT_BYTES } from './config.js';
import { formatAmount, formatPhone, parseRequest, phone10 } from './normalize.js';
import * as sv from './services.js';
import * as ui from './ui.js';
import * as menu from './menu.js';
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

/** Текстовые команды руководителя (остались для тех, кому так удобнее). */
async function leadCommand(cmd, args, msg) {
  const me = msg.from.id;
  if (cmd !== 'account_add' && cmd !== 'account_edit') return null;
  const m = /^(\d+)\s+([\s\S]+)$/.exec(args);
  const pb = m ? parsePhoneBank(m[2]) : null;
  if (!pb) return { text: `Формат: /${cmd} <№ ${cmd === 'account_add' ? 'получателя' : 'счёта'}> +7 912 345-67-89, Сбербанк\nПроще через меню: /menu → Счета.` };
  const bank = await sv.findBank(pb[1]);
  if (!bank) return { text: 'Не нашёл банк. Список банков — в меню, при добавлении счёта.' };
  try {
    if (cmd === 'account_add') {
      const payee = await byId('payees', Number(m[1]));
      if (!payee) return { text: 'Получатель не найден.' };
      const id = await sv.addAccount(payee, pb[0], bank, me);
      await ui.toAdmins(`💳 Добавлен счёт №${id}: ${ui.esc(formatPhone(pb[0]))}, ${ui.esc(bank.name)}, получатель ${ui.b(payee.receipt_name)}.`);
      return { text: `Счёт №${id} добавлен и активен.` };
    }
    const acc = await byId('accounts', Number(m[1]));
    if (!acc) return { text: 'Счёт не найден.' };
    await sv.editAccount(acc, pb[0], bank, me);
    await ui.toAdmins(`💳 Счёт №${acc.id} изменён: ${ui.esc(formatPhone(pb[0]))}, ${ui.esc(bank.name)}.`);
    return { text: `Счёт №${acc.id} обновлён. Уже взятые заявки остаются на старых реквизитах.` };
  } catch (e) {
    if (e instanceof sv.UserError) return { text: e.message };
    throw e;
  }
}

/**
 * Клиент — любой, кто пишет боту в личку и не имеет другой роли
 * (не сотрудник сети и не участник команды обменника). Регистрируется
 * автоматически при первом сообщении. Отключённый автоматически не восстанавливается.
 */
async function resolveClient(from) {
  const existing = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': from.id });
  if (existing) return existing.active ? existing : null;
  if (await menu.isStaff(from.id)) return null;
  const name = sv.displayName(from);
  await q.run('INSERT INTO clients (tg_id, name, kind, active) VALUES (:t, :n, :k, 1) ON CONFLICT(tg_id) DO NOTHING', { ':t': from.id, ':n': name, ':k': 'own' });
  const client = await q.get('SELECT * FROM clients WHERE tg_id = :t', { ':t': from.id });
  await audit(from.id, 'client_auto_registered', 'client', client.id, { name, username: from.username || null });
  return client;
}

const CLIENT_HELLO = `👋 Напишите сумму и банк, из которого будете платить:\n${ui.code('15000\nСбер')}`;

/** Приветствие клиента; профиль — кнопкой под сообщением (или /profile). */
const clientHello = (chatId, user, head = '') =>
  ui.html(chatId, `${head}${CLIENT_HELLO}`, { reply_markup: ui.kb([[ui.btn('🪪 Профиль', `m:pf:${user}`)]]) });

const MENU_HINT = 'Меню — кнопками под сообщением ниже. Открыть его заново: /menu';

async function staffWelcome(chatId, user, extra = '') {
  // Сообщение без кнопок: заодно убирает старую клавиатуру внизу экрана
  await ui.html(chatId, `${extra}${MENU_HINT}`);
  await menu.sendHome(chatId, user);
}

/** Нажата кнопка старой клавиатуры: убрать клавиатуру и объяснить, где теперь меню. */
const legacyTap = (chatId, client = false) =>
  ui.html(chatId, client ? 'Кнопка внизу экрана убрана. Профиль теперь открывается командой /profile.' : 'Кнопки внизу экрана убраны: всё есть в кнопках под сообщениями. Меню: /menu, профиль: /profile');

const HOW = 'Заявки приходят в чат команды: выберите сохранённый счёт или введите реквизиты вручную, а когда клиент пришлёт чек — проверьте поступление в банке и нажмите «Деньги поступили». В меню можно менять курс, заводить получателей (ООО/ИП) и счета и приглашать коллег.';

async function roleWelcome(chatId, user, list) {
  const head = list.map(({ ex }) => `🎉 ${ui.b(`Вы в команде «${ex.name}»`)}`).join('\n');
  await staffWelcome(chatId, user, `${head}\n\n${ui.esc(HOW)}\n\n`);
}

async function joinByCode(msg, code) {
  try {
    const { ex, role } = await sv.acceptInvite(code, msg.from);
    await staffWelcome(msg.chat.id, msg.from.id, `🎉 ${ui.b(`Добро пожаловать в команду «${ex.name}»!`)}\n\n${ui.esc(HOW)}\n\n`);
  } catch (e) {
    if (e instanceof sv.UserError) return ui.html(msg.chat.id, `⚠️ ${ui.esc(e.message)}`);
    throw e;
  }
}

/** Файл чека из сообщения: PDF или картинка документом, либо фото. */
function receiptFile(msg) {
  if (msg.photo?.length) {
    const p = msg.photo[msg.photo.length - 1];
    return { fileId: p.file_id, uniqueId: p.file_unique_id, kind: 'photo', size: p.file_size || 0, isPdf: false };
  }
  const d = msg.document;
  if (!d) return null;
  // Некоторые клиенты Telegram шлют PDF без mime_type или как octet-stream
  const isPdf = d.mime_type === 'application/pdf' || /\.pdf$/i.test(d.file_name || '');
  if (!isPdf && !String(d.mime_type || '').startsWith('image/')) return { bad: true };
  return { fileId: d.file_id, uniqueId: d.file_unique_id, kind: 'document', size: d.file_size || 0, isPdf };
}

// ---------- бот работает только в чатах команд обменников ----------

const GROUP_TYPES = ['group', 'supergroup', 'channel'];
const boundExchanger = (chatId) => q.get('SELECT * FROM exchangers WHERE chat_id = :c', { ':c': chatId });

/** Выйти из чата, который не привязан к обменнику, и сообщить сети. */
async function leaveForeignChat(chat, from) {
  await ui.html(chat.id, 'Этот бот работает только в чатах команд обменников, которые подключила сеть. Выхожу из чата.');
  try { await api.leaveChat({ chat_id: chat.id }); } catch (e) { console.error('leaveChat failed', e?.description || e?.message || e); }
  await audit(from?.id ?? null, 'left_foreign_chat', 'chat', null, { chat_id: chat.id, title: chat.title || null });
  const who = from ? ui.esc(sv.displayName(from)) + (from.username ? ` @${ui.esc(from.username)}` : '') + ` · ID ${ui.code(from.id)}` : 'неизвестно кто';
  await ui.toAdmins(`🚪 Бота добавили в посторонний чат «${ui.esc(chat.title || chat.id)}» (${who}). Бот вышел.`);
}

/** Бота добавили в чат или изменили его права. */
async function onMyChatMemberInner(upd) {
  await sv.tick();
  const chat = upd?.chat;
  if (!chat || !GROUP_TYPES.includes(chat.type)) return;
  const status = upd.new_chat_member?.status;
  if (!['member', 'administrator'].includes(status)) return; // бота удалили — ничего не делаем
  if (await boundExchanger(chat.id)) return;
  if (chat.type !== 'channel' && upd.from && isAdmin(upd.from.id)) {
    // Сотрудник сети добавил бота: ждём привязку (ссылка из меню присылает /start bind_<№> сама)
    return ui.html(chat.id, `Чат ещё не привязан к обменнику. Сотрудник сети: отправьте здесь ${ui.code('/bind <№ обменника>')} или откройте меню → обменник → «Привязать чат».`);
  }
  return leaveForeignChat(chat, upd.from);
}

const PANEL_CMDS = ['start', 'menu', 'accounts', 'requisites'];

async function onGroupMessage(msg, c) {
  if (msg.chat.type === 'channel') return leaveForeignChat(msg.chat, null);
  const admin = isAdmin(msg.from.id);
  const ex = await boundExchanger(msg.chat.id);
  // Посторонний чат (бот попал туда раньше или чат отвязали) — выходим
  if (!admin && !ex) return leaveForeignChat(msg.chat, msg.from);
  if (ex && !c && msg.reply_to_message?.message_id) {
    if (await sv.handleGroupRequisitesReply(msg, ex)) return;
  }
  if (!c) return;
  // Панель обменника: /start, /menu, /accounts в чате команды
  if (ex && PANEL_CMDS.includes(c.cmd) && !c.args && (admin || (await sv.memberRole(ex.id, msg.from.id)))) {
    return menu.groupPanel(msg.chat.id, ex);
  }
  if (!admin) return;
  // Ссылка «Добавить бота в чат» из меню присылает /start bind_<№>
  const bind = c.cmd === 'start' && /^bind_(\d+)$/.exec(c.args);
  const reply = bind ? await adminCommand('bind', bind[1], msg) : await adminCommand(c.cmd, c.args, msg);
  if (reply !== null) await ui.send(msg.chat.id, reply);
  // После привязки сразу показать команде панель
  if ((bind || c.cmd === 'bind') && !ex) {
    const now = await boundExchanger(msg.chat.id);
    if (now) await menu.groupPanel(msg.chat.id, now);
  }
}

async function onMessageInner(msg) {
  await sv.tick();
  if (msg.chat?.type === 'channel') return leaveForeignChat(msg.chat, null);
  if (!msg.from || msg.from.is_bot) return;
  const c = parseCommand(msg.text);
  if (msg.chat.type !== 'private') return onGroupMessage(msg, c);

  const me = msg.from.id;
  await sv.rememberPerson(msg.from);

  // Роль, выданная заранее по @username, включается при первом сообщении
  const activated = await sv.activatePendingRoles(msg.from);
  if (activated.length) return roleWelcome(msg.chat.id, msg.from.id, activated);

  // Приглашение в команду: ссылка t.me/<бот>?start=inv_<код> или /join <код>
  const inv = c?.cmd === 'start' ? /^inv_([a-z0-9]+)$/i.exec(c.args)?.[1] : c?.cmd === 'join' ? c.args : null;
  if (inv) return joinByCode(msg, inv);
  if (c?.cmd === 'join') return ui.html(msg.chat.id, 'Формат: /join <код приглашения>');

  if (c) await menu.clearDialog(me); // любая команда отменяет ввод в меню
  if (c?.cmd === 'cancel') return ui.html(msg.chat.id, 'Отменено.');

  const staff = await menu.isStaff(me);
  if (staff) {
    if (msg.text === menu.LEGACY_PROFILE_BUTTON) await legacyTap(msg.chat.id);
    if (msg.text === menu.LEGACY_PROFILE_BUTTON || c?.cmd === 'profile') return menu.sendProfile(msg.chat.id, me);
    // Кнопки из панели в чате команды: /start accs_1, team_1, ex_1
    if (c?.cmd === 'start' && (await menu.openDeepLink(msg.chat.id, me, c.args))) return;
    if (msg.text === menu.LEGACY_MENU_BUTTON) await legacyTap(msg.chat.id);
    if (msg.text === menu.LEGACY_MENU_BUTTON || c?.cmd === 'menu' || c?.cmd === 'start') {
      if (c?.cmd === 'start') return staffWelcome(msg.chat.id, me, isAdmin(me) ? `🛠 ${ui.b('Панель сотрудника сети')}\nНастраивать всё можно кнопками. Текстовые команды: /help\n\n` : '');
      return menu.sendHome(msg.chat.id, me);
    }
    if (!c && msg.text && (await menu.handleInput(msg))) return;
    // Скриншот/фото выплаты от сотрудника сети (шаг «Приложить скриншот» или «Другая сумма или хеш»)
    if (!c && !msg.text) {
      const file = receiptFile(msg);
      if (file && (await menu.handleMedia(msg, file))) return;
    }
    if (c && isAdmin(me)) {
      const reply = await adminCommand(c.cmd, c.args, msg);
      if (reply !== null) return ui.send(msg.chat.id, reply);
    }
    if (c) {
      const r = await leadCommand(c.cmd, c.args, msg);
      if (r) return ui.send(msg.chat.id, r.text);
      if (c.cmd === 'accounts' || c.cmd === 'team') return menu.sendHome(msg.chat.id, me);
    }
    return ui.html(msg.chat.id, 'Открыть меню: /menu');
  }

  const client = await resolveClient(msg.from);
  if (c?.cmd === 'start') {
    if (!client) return ui.html(msg.chat.id, 'Доступ к боту закрыт. Обратитесь к сотруднику сети.');
    // Перед началом работы клиент выбирает проект
    if (await sv.needsProject(client)) return askProject(msg.chat.id, '👋 Добро пожаловать!\n\n');
    return clientHello(msg.chat.id, me);
  }
  if (!client) return;
  if (msg.text === menu.LEGACY_PROFILE_BUTTON) await legacyTap(msg.chat.id, true);
  if (msg.text === menu.LEGACY_PROFILE_BUTTON || c?.cmd === 'profile') return menu.sendProfile(msg.chat.id, me);

  const file = receiptFile(msg);
  if (file) {
    const order = await sv.latestOpenOrder(client);
    if (!order) return ui.html(msg.chat.id, 'Сейчас нет заявки, которая ждёт чек. Чтобы создать заявку, напишите сумму.');
    if (file.bad || file.size > MAX_RECEIPT_BYTES) return ui.html(msg.chat.id, '📎 Пришлите чек как PDF, скриншот или фото (до 10 МБ).');
    let bytes = null;
    try { bytes = await api.getFileContent(file.fileId); } catch (e) { console.error('getFileContent failed', e?.message || e); }
    await sv.handleReceipt(order, file, bytes);
    return;
  }

  if (msg.text && !c) {
    if (await sv.needsProject(client)) return askProject(msg.chat.id);
    const req = parseRequest(msg.text);
    if (!req) return ui.html(msg.chat.id, `Не понял заявку. Напишите сумму и банк, из которого будете платить, например:\n${ui.code('15000\nСбер')}`);
    const bank = req.bank ? await sv.findBank(req.bank) : null;
    if (!bank) return askBank(msg.chat.id, req.amount, req.bank);
    // Банк известен, но счетов в нём сейчас нет ни у одного обменника — сразу предложить другие
    if (!(await sv.availableBanks()).some((x) => x.id === bank.id)) return askBank(msg.chat.id, req.amount, null, bank);
    return startOrder(msg.chat.id, client, req.amount, bank);
  }
}

/** Сумма без банка или банк не распознан: показать банки, где сейчас есть реквизиты. */
async function askBank(chatId, amount, raw, missing = null) {
  const banks = await sv.availableBanks();
  if (!banks.length) return ui.html(chatId, '😔 Сейчас нет свободных реквизитов. Попробуйте чуть позже.');
  const head = missing ? `В банке ${ui.b(missing.name)} сейчас нет реквизитов.` : raw ? `Не знаю банк «${ui.esc(raw)}».` : `Из какого банка будете платить ${ui.b(`${formatAmount(amount).replace(/,00$/, '')} ₽`)}?`;
  const rows = [];
  for (let i = 0; i < banks.length; i += 2) rows.push(banks.slice(i, i + 2).map((bk) => ui.btn(bk.name, `ob:${amount}:${bk.id}`)));
  return ui.html(chatId, `${head} Выберите банк кнопкой или напишите заявку так:\n${ui.code(`${Math.floor(amount / 100)}\n${banks[0].name}`)}`, { reply_markup: ui.kb(rows) });
}

/** Клиент без проекта (или с отключённым) сначала выбирает проект. */
async function askProject(chatId, head = '') {
  const scr = await menu.projectPicker(head);
  return ui.html(chatId, scr.text, { reply_markup: scr.markup });
}

async function startOrder(chatId, client, amount, bank) {
  if (await sv.needsProject(client)) return askProject(chatId);
  const busy = await q.get('SELECT * FROM orders WHERE client_id = :c AND status IN (:a, :b, :r)', { ':c': client.id, ':a': S.awaiting, ':b': S.issued, ':r': S.receiptReceived });
  if (busy) return ui.html(chatId, `У вас уже есть активная ${ui.b(`заявка №${busy.id}`)} (${ui.esc(busy.status.toLowerCase())}). Дождитесь её завершения.`);
  await ui.html(chatId, `⏳ Ищу реквизиты в банке ${ui.b(bank.name)}…`);
  await sv.createOrder(client, amount, bank.id);
}

/** Дописать итог к сообщению с кнопками и убрать кнопки. */
async function appendVerdict(m, line, markup) {
  const base = ui.esc(m.caption ?? m.text ?? '');
  if (m.caption !== undefined || m.document || m.photo) return ui.setCaption(m, `${base}\n\n${line}`, markup);
  return ui.edit(m.chat.id, m.message_id, `${base}\n\n${line}`, markup);
}

async function onCallbackInner(cb) {
  await sv.tick();
  if (cb.from) {
    await sv.rememberPerson(cb.from);
    const activated = await sv.activatePendingRoles(cb.from);
    if (activated.length) await roleWelcome(cb.from.id, cb.from.id, activated);
  }
  const parts = String(cb.data || '').split(':');
  const [kind, x, y] = parts;
  const id = Number(x), flag = y === '1';
  const user = cb.from.id;
  const who = sv.displayName(cb.from);

  if (['m', 'a', 'i', 'bk', 'x'].includes(kind)) return menu.onMenuCallback(cb, parts);

  if (kind === 'pj') {
    // Клиент выбрал проект кнопкой
    const client = await resolveClient(cb.from);
    if (!client) return ui.answer(cb, 'Доступ к боту закрыт.', true);
    try {
      const p = await sv.setClientProject(client, id, user);
      await ui.dropButtons(cb.message);
      await ui.answer(cb, `Проект: ${p.name}`);
      return clientHello(cb.message.chat.id, user, `📁 Ваш проект: ${ui.b(p.name)}.\n\n`);
    } catch (e) {
      if (e instanceof sv.UserError) return ui.answer(cb, e.message, true);
      throw e;
    }
  }

  if (kind === 'ob') {
    // Клиент выбрал банк кнопкой после суммы без банка
    const client = await resolveClient(cb.from);
    const bank = await byId('banks', Number(y));
    if (!client || !bank || !(id > 0)) return ui.answer(cb, 'Этот выбор уже не актуален.', true);
    await ui.dropButtons(cb.message);
    await ui.answer(cb, '');
    return startOrder(cb.message.chat.id, client, id, bank);
  }
  if (kind === 'tk') {
    const r = await sv.takeOrder(id, Number(y), user, cb.message.chat.id, who);
    return ui.answer(cb, sv.TAKE_TEXT[r], r !== 'ok');
  }
  if (kind === 'tkm') {
    const r = await sv.promptManualRequisites(id, user, cb.message.chat.id, who);
    return ui.answer(cb, r.text, r.alert);
  }
  if (kind === 'cf') {
    const order = await byId('orders', id);
    const err = order ? await sv.teamConfirm(order, user, flag) : 'Заявка не найдена.';
    if (err) return ui.answer(cb, err, true);
    const d = await sv.orderDetails(await byId('orders', id));
    const r = await sv.lastReceipt(id);
    const dupOf = r ? JSON.parse(r.checks || '{}').duplicateOf : null;
    const notes = dupOf ? [`⚠️ Этот чек уже присылали по заявке №${dupOf}.`] : [];
    const verdict = flag
      ? `✅ ${ui.b('Деньги поступили')} — ${ui.esc(who)}, ${ui.hhmm(now())}`
      : `❌ ${ui.b('Не поступили')} — ${ui.esc(who)}, ${ui.hhmm(now())}. Передано сотруднику сети.`;
    await ui.setCaption(cb.message, ui.receiptCaption(d, notes, verdict));
    return ui.answer(cb, flag ? 'Заявка принята.' : 'Передано сотруднику сети.');
  }
  if (kind === 'po') {
    if (!isAdmin(user)) return ui.answer(cb, 'Только для сотрудника сети.', true);
    const order = await byId('orders', id);
    if (!order) return ui.answer(cb, 'Заявка не найдена.', true);
    try {
      const r = await sv.confirmPayout(order, user);
      await appendVerdict(cb.message, `✅ ${ui.b(`Выплачено ${r.usdt} USDT`)} — ${ui.esc(who)}, ${ui.hhmm(now())}. Клиент уведомлён.\n📎 Можно приложить скриншот выплаты — он уйдёт клиенту.`,
        ui.kb(sv.proofButtons(await sv.payoutOf(order.id))));
      return ui.answer(cb, 'Выплата подтверждена, клиент уведомлён.');
    } catch (e) {
      if (e instanceof sv.UserError) return ui.answer(cb, e.message, true);
      throw e;
    }
  }
  if (kind === 'pps') {
    // Показать сотруднику сети сохранённый скриншот выплаты
    if (!isAdmin(user)) return ui.answer(cb, 'Только для сотрудника сети.', true);
    try {
      await sv.sendPayoutProof(cb.message.chat.id, id);
      return ui.answer(cb, '');
    } catch (e) {
      if (e instanceof sv.UserError) return ui.answer(cb, e.message, true);
      throw e;
    }
  }
  if (kind === 'rv') {
    if (!isAdmin(user)) return ui.answer(cb, 'Только для сотрудника сети.', true);
    const order = await byId('orders', id);
    const err = order ? await sv.adminDecide(order, user, flag) : 'Заявка не найдена.';
    if (err) return ui.answer(cb, err, true);
    await appendVerdict(cb.message, flag ? `✅ ${ui.b('Принято')} — ${ui.esc(who)}` : `⛔ ${ui.b('Отклонено')} — ${ui.esc(who)}`);
    return ui.answer(cb, flag ? 'Принято.' : 'Отклонено.');
  }
  if (kind === 'ac') {
    // Кнопки из старой версии списка счетов
    const acc = await byId('accounts', id);
    if (!acc) return ui.answer(cb, 'Счёт не найден.', true);
    try {
      await sv.setAccountEnabled(acc, flag, user);
    } catch (e) {
      if (e instanceof sv.UserError) return ui.answer(cb, e.message, true);
      throw e;
    }
    return ui.answer(cb, 'Готово. Откройте меню, чтобы увидеть счета.');
  }
  return ui.answer(cb, '');
}

export async function onAnyUpdate() {
  await sv.tick();
}


/** После каждого обновления — освежить открытые панели обменников (кнопки «Обновить» нет). */
const withPanels = (fn) => async (arg) => {
  try { return await fn(arg); } finally { await menu.refreshPanels(); }
};
export const onMyChatMember = withPanels(onMyChatMemberInner);
export const onMessage = withPanels(onMessageInner);
export const onCallback = withPanels(onCallbackInner);
