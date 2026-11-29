import asyncio
import logging
from datetime import timedelta

from aiogram import Bot, Dispatcher

from .config import settings
from .db import create_schema, make_sessionmaker
from .handlers import admin, client, team
from .middleware import DbSession
from .services import tick
from .telegram_notifier import TelegramNotifier

log = logging.getLogger("steward_bot")


async def timers(sm, notifier) -> None:
    offer_timeout = timedelta(seconds=settings.offer_timeout_sec)
    receipt_timeout = timedelta(minutes=settings.receipt_timeout_min)
    while True:
        try:
            async with sm() as s:
                await tick(s, notifier, offer_timeout, receipt_timeout)
                await s.commit()
        except Exception:
            log.exception("timer tick failed")
        await asyncio.sleep(settings.tick_sec)


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if not settings.bot_token:
        raise SystemExit("BOT_TOKEN не задан")
    sm = make_sessionmaker(settings.database_url)
    await create_schema(sm)
    bot = Bot(settings.bot_token)
    notifier = TelegramNotifier(bot, settings.admin_id_set)
    dp = Dispatcher()
    mw = DbSession(sm, notifier, settings)
    dp.message.outer_middleware(mw)
    dp.callback_query.outer_middleware(mw)
    dp.include_routers(admin.router, team.router, client.router)
    task = asyncio.create_task(timers(sm, notifier))
    try:
        await dp.start_polling(bot)
    finally:
        task.cancel()


if __name__ == "__main__":
    asyncio.run(main())
