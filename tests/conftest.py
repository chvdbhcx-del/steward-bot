from decimal import Decimal

import pytest
import pytest_asyncio

from steward_bot.db import create_schema, make_sessionmaker
from steward_bot.models import (
    Account,
    Bank,
    Client,
    Exchanger,
    MemberRole,
    Payee,
    TeamMember,
)


class FakeNotifier:
    def __init__(self):
        self.calls: list[tuple] = []
        self._mid = 1000

    def of(self, kind):
        return [c for c in self.calls if c[0] == kind]

    async def offer(self, order, exchanger, accounts):
        self._mid += 1
        self.calls.append(("offer", order.id, exchanger.id, [a.id for a in accounts]))
        return self._mid

    async def close_offer(self, offer, text):
        self.calls.append(("close_offer", offer.exchanger_id, text))

    async def client(self, tg_id, text):
        self.calls.append(("client", tg_id, text))

    async def requisites(self, tg_id, order, account, payee):
        self.calls.append(("requisites", tg_id, order.id, account.id))

    async def admins(self, text):
        self.calls.append(("admins", text))

    async def admin_review(self, order, receipt, reason):
        self.calls.append(("admin_review", order.id, reason))

    async def team_confirm(self, chat_id, order, receipt):
        self.calls.append(("team_confirm", chat_id, order.id))

    async def team(self, chat_id, text):
        self.calls.append(("team", chat_id, text))


@pytest_asyncio.fixture
async def sm():
    sm = make_sessionmaker("sqlite+aiosqlite:///:memory:")
    await create_schema(sm)
    return sm


@pytest.fixture
def n():
    return FakeNotifier()


@pytest_asyncio.fixture
async def world(sm):
    """Два обменника, у каждого по счёту, один клиент."""
    async with sm() as s:
        sber = Bank(name="Сбербанк", synonyms=["Сбер", "СберБанк Онлайн", "ПАО Сбербанк"])
        tbank = Bank(name="Т-Банк", synonyms=["Тинькофф", "АО ТБанк"])
        s.add_all([sber, tbank])
        ex1 = Exchanger(name="Alpha", chat_id=-1001, priority=1, rate=Decimal("95.50"))
        ex2 = Exchanger(name="Beta", chat_id=-1002, priority=2, rate=Decimal("96.00"))
        s.add_all([ex1, ex2])
        await s.flush()
        p1 = Payee(exchanger_id=ex1.id, receipt_name="ИП Иванов Иван Иванович", inn="770000000001")
        p2 = Payee(exchanger_id=ex2.id, receipt_name="ООО Бета", inn="7700000002")
        s.add_all([p1, p2])
        await s.flush()
        a1 = Account(payee_id=p1.id, phone10="9123456789", bank_id=sber.id)
        a2 = Account(payee_id=p2.id, phone10="9001112233", bank_id=tbank.id)
        s.add_all([a1, a2])
        s.add_all(
            [
                TeamMember(exchanger_id=ex1.id, tg_id=11, role=MemberRole.support),
                TeamMember(exchanger_id=ex1.id, tg_id=10, role=MemberRole.lead),
                TeamMember(exchanger_id=ex2.id, tg_id=21, role=MemberRole.support),
            ]
        )
        c = Client(tg_id=500, name="Клиент")
        s.add(c)
        await s.commit()
        return {"ex1": ex1.id, "ex2": ex2.id, "a1": a1.id, "a2": a2.id, "p1": p1.id, "client": c.id, "sber": sber.id, "tbank": tbank.id}
