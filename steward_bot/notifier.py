"""Интерфейс уведомлений. Сервисы вызывают его, не зная про Telegram,
поэтому логику можно тестировать без бота (см. tests/fakes.py)."""

from __future__ import annotations

from typing import Protocol

from .models import Account, Exchanger, Offer, Order, Payee, Receipt


class Notifier(Protocol):
    async def offer(self, order: Order, exchanger: Exchanger, accounts: list[Account]) -> int | None:
        """Отправить заявку в чат обменника с кнопками счетов. Вернуть message_id."""

    async def close_offer(self, offer: Offer, text: str) -> None: ...

    async def client(self, tg_id: int, text: str) -> None: ...

    async def requisites(self, tg_id: int, order: Order, account: Account, payee: Payee) -> None: ...

    async def admins(self, text: str) -> None: ...

    async def admin_review(self, order: Order, receipt: Receipt, reason: str) -> None: ...

    async def team_confirm(self, chat_id: int, order: Order, receipt: Receipt) -> None: ...

    async def team(self, chat_id: int, text: str) -> None: ...
