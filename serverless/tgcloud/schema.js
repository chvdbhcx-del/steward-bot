// Схема БД (SQLite на платформе Telegram Serverless).
// Внешних ключей нет (платформа их не поддерживает) — целостность в коде.
// Деньги — в копейках (integer), время — unix-секунды.

import { table, integer, text, index, uniqueIndex } from 'sdk/db';

export const exchangers = table('exchangers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  chatId: integer('chat_id').unique(),
  priority: integer('priority').notNull().default(100), // меньше = выше
  rate: text('rate').notNull(), // RUB за 1 USDT, строкой (без потери точности)
  active: integer('active').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  // Удалён сотрудником сети: скрыт из списков, заявки не получает. Строка и вся
  // история (заявки, чеки, счета, журнал) остаются; восстановить может сеть.
  deletedAt: integer('deleted_at'),
});

export const rateHistory = table('rate_history', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exchangerId: integer('exchanger_id').notNull(),
  rate: text('rate').notNull(),
  changedBy: integer('changed_by').notNull(),
  changedAt: integer('changed_at').notNull(),
});

// Получатель платежей: ЮЛ или ИП обменника. Заводит только сотрудник сети.
export const payees = table('payees', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exchangerId: integer('exchanger_id').notNull(),
  receiptName: text('receipt_name').notNull(), // как получатель выглядит в чеке
  inn: text('inn'),
  active: integer('active').notNull().default(1),
});

// Счёт СБП. Телефон и банк меняет руководитель команды, получатель неизменен.
export const accounts = table('accounts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  payeeId: integer('payee_id').notNull(),
  phone10: text('phone10').notNull(),
  bankId: integer('bank_id').notNull(),
  status: text('status').notNull().default('active'), // active | disabled | suspended
  maxAmount: integer('max_amount'),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({ payeeIdx: index('idx_accounts_payee').on(t.payeeId) }));

export const teamMembers = table('team_members', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exchangerId: integer('exchanger_id').notNull(),
  tgId: integer('tg_id').notNull(),
  role: text('role').notNull(), // support | lead
}, (t) => ({ uniq: uniqueIndex('uidx_team_member').on(t.exchangerId, t.tgId) }));

export const banks = table('banks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  synonyms: text('synonyms').notNull().default('[]'), // JSON-массив строк
});

export const clients = table('clients', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull().unique(),
  name: text('name').notNull(),
  kind: text('kind').notNull().default('own'), // own | foreign (задел на будущее)
  active: integer('active').notNull().default(1),
  projectId: integer('project_id'), // выбранный проект (projects.id); пусто — бот попросит выбрать
});

// Проект, в который идёт выплата клиента (вместо кошелька USDT).
// Клиент выбирает проект перед началом работы, перечень ведёт сотрудник сети.
// Начальный перечень (DEP MIDL, DEP BLK, MIDL, BLK) бот записывает сам при первом обращении.
export const projects = table('projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  active: integer('active').notNull().default(1),
  sort: integer('sort').notNull().default(100),
  createdAt: integer('created_at').notNull(),
});

export const orders = table('orders', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientId: integer('client_id').notNull(),
  amount: integer('amount').notNull(), // копейки
  status: text('status').notNull(),
  exchangerId: integer('exchanger_id'),
  accountId: integer('account_id'),
  supportTgId: integer('support_tg_id'),
  rate: text('rate'), // курс на момент выдачи
  issuedPhone10: text('issued_phone10'), // снимок реквизитов на момент выдачи
  issuedBankId: integer('issued_bank_id'),
  issuedPayeeId: integer('issued_payee_id'),
  issuedText: text('issued_text'), // произвольные реквизиты, введённые командой вручную
  statusTimes: text('status_times').notNull().default('{}'),
  createdAt: integer('created_at').notNull(),
  issuedAt: integer('issued_at'),
}, (t) => ({
  statusIdx: index('idx_orders_status').on(t.status),
  clientIdx: index('idx_orders_client').on(t.clientId),
}));

export const offers = table('offers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  orderId: integer('order_id').notNull(),
  exchangerId: integer('exchanger_id').notNull(),
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id'),
  sentAt: integer('sent_at').notNull(),
  open: integer('open').notNull().default(1),
}, (t) => ({ openIdx: index('idx_offers_open').on(t.open, t.sentAt) }));

export const receipts = table('receipts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  orderId: integer('order_id').notNull(),
  fileId: text('file_id').notNull(),
  sha256: text('sha256').notNull(),
  sbpOperationId: text('sbp_operation_id'),
  text: text('text').notNull().default(''),
  checks: text('checks').notNull().default('{}'),
  decision: text('decision'),
  decidedBy: integer('decided_by'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  shaIdx: index('idx_receipts_sha').on(t.sha256),
  sbpIdx: index('idx_receipts_sbp').on(t.sbpOperationId),
}));

// Журнал всех действий. Код только добавляет записи.
export const auditLog = table('audit_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: integer('at').notNull(),
  actor: integer('actor'),
  action: text('action').notNull(),
  entity: text('entity'),
  entityId: integer('entity_id'),
  data: text('data').notNull().default('{}'),
});

// Одноразовые приглашения в команду обменника (ссылка t.me/<бот>?start=inv_<код>)
export const invites = table('invites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  code: text('code').notNull().unique(),
  exchangerId: integer('exchanger_id').notNull(),
  role: text('role').notNull(), // support | lead
  createdBy: integer('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  usedBy: integer('used_by'),
  usedAt: integer('used_at'),
});

// Имена пользователей Telegram для списков (команда, клиенты)
export const people = table('people', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull().unique(),
  name: text('name').notNull(),
  username: text('username'),
  seenAt: integer('seen_at').notNull(),
});

// Шаг меню, который ждёт ввода текста (курс, телефон, название…)
export const dialogs = table('dialogs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tgId: integer('tg_id').notNull().unique(),
  kind: text('kind').notNull(),
  data: text('data').notNull().default('{}'),
  messageId: integer('message_id'),
  createdAt: integer('created_at').notNull(),
});

// Роль, выданная по @username человеку, который ещё не писал боту.
// Включается, когда человек с этим username впервые напишет боту.
export const pendingRoles = table('pending_roles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  username: text('username').notNull(), // без @, в нижнем регистре
  exchangerId: integer('exchanger_id').notNull(),
  role: text('role').notNull(), // support | lead
  createdBy: integer('created_by').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  usedBy: integer('used_by'),
  usedAt: integer('used_at'),
}, (t) => ({ userIdx: index('idx_pending_roles_username').on(t.username) }));

// Выплата USDT клиенту по принятой заявке. Подтверждает сотрудник сети
// после того, как USDT отправлены; клиенту уходит уведомление.
// К выплате можно приложить скриншот перевода — он уходит клиенту.
export const payouts = table('payouts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  orderId: integer('order_id').notNull().unique(),
  clientId: integer('client_id').notNull(),
  usdt: text('usdt').notNull(), // строкой, «157.07»
  tx: text('tx'), // хеш транзакции, если указан
  wallet: text('wallet'), // кошелёк клиента на момент выплаты (старые выплаты, до проектов)
  project: text('project'), // название проекта клиента на момент выплаты
  confirmedBy: integer('confirmed_by').notNull(),
  confirmedAt: integer('confirmed_at').notNull(),
  // Скриншот или фото выплаты (необязательно): file_id Telegram и как его слать
  proofFileId: text('proof_file_id'),
  proofKind: text('proof_kind'), // photo | document
  proofBy: integer('proof_by'),
  proofAt: integer('proof_at'),
}, (t) => ({ clientIdx: index('idx_payouts_client').on(t.clientId) }));

// Кошелёк USDT клиента — больше не используется (заменён проектом). Таблица
// оставлена, чтобы не терять сохранённые адреса.
export const wallets = table('wallets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientId: integer('client_id').notNull().unique(),
  network: text('network').notNull(), // TRC20 | ERC20 | BEP20
  address: text('address').notNull(),
  label: text('label'), // название кошелька от клиента, «Binance», «Основной»
  updatedAt: integer('updated_at').notNull(),
});

// Банк, из которого клиент будет платить: вторая строка заявки («15000\nСбер»).
// Заявка уходит только тем обменникам, у кого есть счёт в этом банке.
export const orderBanks = table('order_banks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  orderId: integer('order_id').notNull().unique(),
  bankId: integer('bank_id').notNull(),
});

// Запросы на ввод произвольных реквизитов ответом на сообщение бота в чате команды.
export const reqPrompts = table('req_prompts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  orderId: integer('order_id').notNull(),
  exchangerId: integer('exchanger_id').notNull(),
  tgId: integer('tg_id').notNull(),
  open: integer('open').notNull().default(1),
  createdAt: integer('created_at').notNull(),
}, (t) => ({ msgIdx: index('idx_req_prompts_msg').on(t.chatId, t.messageId) }));

// Открытая панель обменника в личке сотрудника: бот сам обновляет её текст и
// кнопки, когда меняются данные (заявки, курс, счета, команда), вместо кнопки
// «Обновить». В каждом чате следим только за последней панелью.
export const panels = table('panels', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: integer('chat_id').notNull().unique(),
  messageId: integer('message_id').notNull(),
  tgId: integer('tg_id').notNull(),
  exchangerId: integer('exchanger_id').notNull(),
  body: text('body').notNull(), // текст и кнопки, показанные сейчас
  shownAt: integer('shown_at').notNull(),
});
