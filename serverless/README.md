# steward-bot на Telegram Serverless

Та же логика этапа 1 (ТЗ v2), что и в Python-версии в корне репозитория, но
для платформы [Telegram Serverless](https://core.telegram.org/bots/serverless):
код на JavaScript выполняется на серверах Telegram, база — встроенная SQLite.

## Чем отличается от Python-версии

- **Таймеры.** На платформе нет фоновых задач и cron. Передача заявки через
  3 минуты и просрочка без чека проверяются в начале обработки каждого
  входящего обновления (сообщение, нажатие кнопки, изменение участников чата).
  Если в бот никто не пишет, заявка дождётся следующего обновления.
- **Разбор PDF** написан с нуля (`tgcloud/lib/pdf.js`), без npm-пакетов:
  FlateDecode, ASCII85, потоки объектов, ToUnicode, шрифты Type0 и простые.
  Проверен на PDF из ReportLab, Chrome и LibreOffice. На реальных чеках банков
  его нужно проверить до запуска.
- **Деньги** хранятся в копейках (целые числа), курс — строкой.
- **Настройки** (Telegram ID сотрудников, таймауты, допуск по сумме) лежат в
  `tgcloud/lib/config.js`: переменных окружения для кода платформа не даёт.

## Токены

- **Токен CLI** `app<id>:<secret>`: @BotFather → бот → Serverless → CLI Access.
  Нужен только для выкладки (`tgcloud push`, `migrate`). Хранить как секрет.
- **Токен Bot API** в коде не нужен: платформа сама вызывает Bot API от имени
  бота.

## Выкладка вручную

Нужен Node.js 18+.

```bash
cd serverless
npm install
# 1. Впишите Telegram ID сотрудников в tgcloud/lib/config.js (ADMIN_IDS)
npx tgcloud init        # создаёт .tgcloud/, существующие файлы не трогает
npx tgcloud login       # вставить токен CLI
npx tgcloud push        # выложить код
npx tgcloud migrate     # создать таблицы
npx tgcloud webhook     # проверить, что вебхук указывает на платформу
```

## Выкладка через GitHub Actions

1. В репозитории: Settings → Secrets and variables → Actions → секрет
   `TGCLOUD_TOKEN` с токеном CLI.
2. Actions → «Deploy to Telegram Serverless» → Run workflow.

Workflow прогоняет тесты, выкладывает код и применяет безопасные изменения
схемы (`migrate --safe`).

## Первичная настройка в Telegram

Сотрудник пишет боту `/help`. Порядок: `/bank_add` → `/exchanger_add` →
добавить бота в чат обменника и написать там `/bind <№>` → `/payee_add` →
`/member_add` (руководитель и саппорты).

Клиентом автоматически становится любой, кто пишет боту в личку и не является
сотрудником сети или участником команды. Отключить клиента: `/client_off <ID>`. Руководитель команды
добавляет счета сам: `/accounts`, `/account_add`.

## Тесты

```bash
npm test
```

Тесты подменяют модуль `sdk`: база — `node:sqlite`, Bot API — запись вызовов.
