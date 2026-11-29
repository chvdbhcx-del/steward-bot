from __future__ import annotations

import logging

from aiogram import Bot
from aiogram.utils.keyboard import InlineKeyboardBuilder

from .callbacks import ConfirmCb, ReviewCb, TakeCb
from .models import Account, Exchanger, Offer, Order, Payee, Receipt
from .normalize import format_phone

log = logging.getLogger(__name__)


def _mask(p10: str) -> str:
    return f"•••{p10[-4:]}"


class TelegramNotifier:
    def __init__(self, bot: Bot, admin_ids: set[int]):
        self.bot = bot
        self.admin_ids = admin_ids

    async def _send(self, chat_id: int, text: str, **kw) -> int | None:
        try:
            msg = await self.bot.send_message(chat_id, text, **kw)
            return msg.message_id
        except Exception:  # не роняем бизнес-логику из-за сбоя доставки
            log.exception("send_message to %s failed", chat_id)
            return None

    async def offer(self, order: Order, exchanger: Exchanger, accounts: list[Account]) -> int | None:
        kb = InlineKeyboardBuilder()
        for a in accounts:
            kb.button(
                text=f"Выдать: {a.bank.name} {_mask(a.phone10)}",
                callback_data=TakeCb(order_id=order.id, account_id=a.id),
            )
        kb.adjust(1)
        text = (
            f"Новая заявка №{order.id}\nСумма: {order.amount} ₽\nКурс: {exchanger.rate}\n"
            "Выберите счёт, чтобы взять заявку."
        )
        return await self._send(exchanger.chat_id, text, reply_markup=kb.as_markup())

    async def close_offer(self, offer: Offer, text: str) -> None:
        if offer.message_id is None:
            return
        try:
            await self.bot.edit_message_text(text, chat_id=offer.chat_id, message_id=offer.message_id)
        except Exception:
            log.exception("edit offer %s failed", offer.id)

    async def client(self, tg_id: int, text: str) -> None:
        await self._send(tg_id, text)

    async def requisites(self, tg_id: int, order: Order, account: Account, payee: Payee) -> None:
        await self._send(
            tg_id,
            f"Реквизиты по заявке №{order.id}\n"
            f"Сумма: {order.amount} ₽\n"
            f"Телефон (СБП): {format_phone(account.phone10)}\n"
            f"Банк: {account.bank.name}\n"
            f"Получатель: {payee.receipt_name}\n\n"
            "Проверьте имя получателя перед оплатой. После оплаты пришлите чек в PDF сюда.",
        )

    async def admins(self, text: str) -> None:
        for a in self.admin_ids:
            await self._send(a, text)

    async def admin_review(self, order: Order, receipt: Receipt | None, reason: str) -> None:
        kb = InlineKeyboardBuilder()
        kb.button(text="Принять", callback_data=ReviewCb(order_id=order.id, ok=True))
        kb.button(text="Отклонить", callback_data=ReviewCb(order_id=order.id, ok=False))
        caption = f"Заявка №{order.id} на {order.amount} ₽ на проверке.\nПричина: {reason}"
        for a in self.admin_ids:
            try:
                if receipt:
                    await self.bot.send_document(a, receipt.tg_file_id, caption=caption, reply_markup=kb.as_markup())
                else:
                    await self.bot.send_message(a, caption, reply_markup=kb.as_markup())
            except Exception:
                log.exception("admin_review to %s failed", a)

    async def team_confirm(self, chat_id: int, order: Order, receipt: Receipt) -> None:
        kb = InlineKeyboardBuilder()
        kb.button(text="Деньги поступили", callback_data=ConfirmCb(order_id=order.id, ok=True))
        kb.button(text="Не поступили", callback_data=ConfirmCb(order_id=order.id, ok=False))
        try:
            await self.bot.send_document(
                chat_id,
                receipt.tg_file_id,
                caption=f"Чек по заявке №{order.id} на {order.amount} ₽ сверен. Подтвердите поступление.",
                reply_markup=kb.as_markup(),
            )
        except Exception:
            log.exception("team_confirm to %s failed", chat_id)

    async def team(self, chat_id: int, text: str) -> None:
        await self._send(chat_id, text)
