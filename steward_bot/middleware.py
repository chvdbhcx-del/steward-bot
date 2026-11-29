from typing import Any, Awaitable, Callable

from aiogram import BaseMiddleware
from aiogram.types import TelegramObject


class DbSession(BaseMiddleware):
    """Открывает сессию БД на каждый апдейт и коммитит её после обработки."""

    def __init__(self, sm, notifier, settings):
        self.sm, self.notifier, self.settings = sm, notifier, settings

    async def __call__(self, handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]], event, data):
        async with self.sm() as s:
            data["s"] = s
            data["n"] = self.notifier
            data["cfg"] = self.settings
            result = await handler(event, data)
            await s.commit()
            return result
