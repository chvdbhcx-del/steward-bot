"""Прогон апдейтов через диспетчер aiogram с подменённым Bot API."""

from datetime import datetime, timezone

import pytest
from aiogram import Bot, Dispatcher
from aiogram.client.session.base import BaseSession
from aiogram.methods import EditMessageText, SendMessage
from aiogram.types import Chat, Message, Update, User

from steward_bot.config import Settings
from steward_bot.handlers import admin, client, team
from steward_bot.middleware import DbSession
from steward_bot.models import Order, OrderStatus
from steward_bot.telegram_notifier import TelegramNotifier

pytestmark = pytest.mark.asyncio


class FakeSession(BaseSession):
    def __init__(self):
        super().__init__()
        self.sent = []
        self._mid = 1

    async def make_request(self, bot, method, timeout=None):
        self.sent.append(method)
        if isinstance(method, (SendMessage, EditMessageText)):
            self._mid += 1
            return Message(
                message_id=self._mid,
                date=datetime.now(timezone.utc),
                chat=Chat(id=method.chat_id or 0, type="private"),
                text=method.text,
            )
        return True

    async def stream_content(self, *a, **kw):  # pragma: no cover
        yield b""

    async def close(self):
        pass


def _msg(uid, text, chat_id=None, chat_type="private", n=[0]):
    n[0] += 1
    return Update(
        update_id=n[0],
        message=Message(
            message_id=n[0],
            date=datetime.now(timezone.utc),
            chat=Chat(id=chat_id or uid, type=chat_type),
            from_user=User(id=uid, is_bot=False, first_name="u"),
            text=text,
        ),
    )


async def test_admin_setup_and_client_order(sm):
    fs = FakeSession()
    bot = Bot("42:TEST", session=fs)
    cfg = Settings(bot_token="x", admin_ids="1")
    notifier = TelegramNotifier(bot, cfg.admin_id_set)
    dp = Dispatcher()
    mw = DbSession(sm, notifier, cfg)
    dp.message.outer_middleware(mw)
    dp.callback_query.outer_middleware(mw)
    dp.include_routers(admin.router, team.router, client.router)

    for text in [
        "/bank_add Сбербанк | Сбер, СберБанк Онлайн",
        "/exchanger_add Alpha | 1 | 95.5",
        "/payee_add 1 | ИП Иванов Иван Иванович | 770000000001",
        "/member_add 1 10 lead",
        "/client_add 500 | Клиент | own",
    ]:
        await dp.feed_update(bot, _msg(1, text))
    await dp.feed_update(bot, _msg(1, "/bind 1", chat_id=-1001, chat_type="supergroup"))
    await dp.feed_update(bot, _msg(10, "/account_add 1 +7 912 345-67-89, Сбер"))
    # не руководитель не может добавить счёт
    await dp.feed_update(bot, _msg(77, "/account_add 1 +7 900 000-00-00, Сбер"))
    await dp.feed_update(bot, _msg(500, "1 000,00"))

    texts = [m.text for m in fs.sent if isinstance(m, SendMessage)]
    assert any("Счёт №1 добавлен" in t for t in texts)
    assert any("Только руководитель" in t or "только руководитель" in t for t in texts)
    offer = [m for m in fs.sent if isinstance(m, SendMessage) and m.chat_id == -1001 and "Новая заявка" in m.text]
    assert offer and offer[0].reply_markup is not None
    async with sm() as s:
        o = await s.get(Order, 1)
        assert o.status == OrderStatus.awaiting
