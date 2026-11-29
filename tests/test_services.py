from datetime import timedelta
from decimal import Decimal

import pytest

from steward_bot import services as sv
from steward_bot.models import Account, AccountStatus, Bank, Client, Offer, Order, OrderStatus, Payee, utcnow

from .pdfgen import make_image_only_pdf, receipt

pytestmark = pytest.mark.asyncio
T3 = timedelta(seconds=180)
T30 = timedelta(minutes=30)


async def _new_order(s, w, n, amount="1000"):
    client = await s.get(Client, w["client"])
    o = await sv.create_order(s, client, Decimal(amount), n)
    await s.commit()
    return o


async def _age_offers(s, seconds=200):
    for o in (await s.scalars(__import__("sqlalchemy").select(Offer))).all():
        o.sent_at = utcnow() - timedelta(seconds=seconds)
    await s.commit()


async def test_first_team_takes(sm, world, n):
    w = world
    async with sm() as s:
        o = await _new_order(s, w, n)
        assert n.of("offer")[0][2] == w["ex1"]  # наивысший приоритет
        res = await sv.take_order(s, o.id, w["a1"], 11, -1001, n)
        await s.commit()
        assert res == sv.TakeResult.ok
        o = await s.get(Order, o.id)
        assert o.status == OrderStatus.issued
        assert o.rate == Decimal("95.50") and o.issued_phone10 == "9123456789"
        assert n.of("requisites")
        # второй клик — уже взята
        assert await sv.take_order(s, o.id, w["a1"], 11, -1001, n) == sv.TakeResult.taken


async def test_outsider_and_foreign_account(sm, world, n):
    w = world
    async with sm() as s:
        o = await _new_order(s, w, n)
        assert await sv.take_order(s, o.id, w["a1"], 999, -1001, n) == sv.TakeResult.not_member
        assert await sv.take_order(s, o.id, w["a2"], 11, -1001, n) == sv.TakeResult.bad_account


async def test_timeout_moves_to_next_and_late_reply(sm, world, n):
    w = world
    async with sm() as s:
        o = await _new_order(s, w, n)
        await _age_offers(s)
        await sv.tick(s, n, T3, T30)
        await s.commit()
        assert [c[2] for c in n.of("offer")] == [w["ex1"], w["ex2"]]
        # запоздалый ответ первой команды
        assert await sv.take_order(s, o.id, w["a1"], 11, -1001, n) == sv.TakeResult.moved
        assert await sv.take_order(s, o.id, w["a2"], 21, -1002, n) == sv.TakeResult.ok


async def test_no_requisites_after_all(sm, world, n):
    w = world
    async with sm() as s:
        o = await _new_order(s, w, n)
        for _ in range(2):
            await _age_offers(s)
            await sv.tick(s, n, T3, T30)
            await s.commit()
        o = await s.get(Order, o.id)
        assert o.status == OrderStatus.no_requisites
        assert n.of("admins")


async def test_skips_exchanger_without_active_accounts(sm, world, n):
    w = world
    async with sm() as s:
        acc = await s.get(Account, w["a1"])
        acc.status = AccountStatus.disabled
        await s.commit()
        await _new_order(s, w, n)
        assert n.of("offer")[0][2] == w["ex2"]


async def _issued(s, w, n, amount="1000"):
    o = await _new_order(s, w, n, amount)
    await sv.take_order(s, o.id, w["a1"], 11, -1001, n)
    await s.commit()
    return await s.get(Order, o.id)


async def test_receipt_match_then_team_confirms(sm, world, n):
    w = world
    async with sm() as s:
        o = await _issued(s, w, n)
        await sv.handle_receipt(s, o, "file1", receipt(), n)
        await s.commit()
        assert o.status == OrderStatus.receipt_matched
        assert n.of("team_confirm")
        assert await sv.team_confirm(s, o, 11, True, n) is None
        assert o.status == OrderStatus.accepted


async def test_receipt_mismatch_goes_to_admin(sm, world, n):
    w = world
    async with sm() as s:
        o = await _issued(s, w, n)
        await sv.handle_receipt(s, o, "f", receipt(amount="900,00 ₽"), n)
        await s.commit()
        assert o.status == OrderStatus.admin_review
        assert "сумма" in n.of("admin_review")[0][2]
        assert await sv.admin_decide(s, o, 1, True, n) is None
        assert o.status == OrderStatus.accepted


async def test_no_text_layer_goes_to_admin(sm, world, n):
    w = world
    async with sm() as s:
        o = await _issued(s, w, n)
        await sv.handle_receipt(s, o, "f", make_image_only_pdf(), n)
        assert o.status == OrderStatus.admin_review
        await sv.admin_decide(s, o, 1, False, n)
        assert o.status == OrderStatus.rejected


async def test_other_payee_suspends_account(sm, world, n):
    w = world
    async with sm() as s:
        o = await _issued(s, w, n)
        await sv.handle_receipt(s, o, "f", receipt(payee="Сидоров Сидор С."), n)
        await s.commit()
        acc = await s.get(Account, w["a1"])
        assert acc.status == AccountStatus.suspended
        # руководитель не может сам возобновить
        with pytest.raises(sv.AccountError):
            await sv.set_account_enabled(s, acc, True, 10, )


async def test_duplicate_receipt(sm, world, n):
    w = world
    async with sm() as s:
        o1 = await _issued(s, w, n)
        await sv.handle_receipt(s, o1, "f", receipt(), n)
        await s.commit()
        o2 = await _issued(s, w, n)
        await sv.handle_receipt(s, o2, "f", receipt(), n)
        await s.commit()
        assert o2.status == OrderStatus.admin_review
        assert "уже присылали" in n.of("admin_review")[-1][2]


async def test_receipt_timeout(sm, world, n):
    w = world
    async with sm() as s:
        o = await _issued(s, w, n)
        o.issued_at = utcnow() - timedelta(minutes=31)
        await s.commit()
        await sv.tick(s, n, T3, T30)
        assert o.status == OrderStatus.expired


async def test_lead_edits_accounts(sm, world, n):
    w = world
    async with sm() as s:
        payee = await s.get(Payee, w["p1"])
        tbank = await s.get(Bank, w["tbank"])
        acc = await sv.add_account(s, payee, "9998887766", tbank, 10)
        await sv.edit_account(s, acc, "9998887700", tbank, 10)
        await sv.set_account_enabled(s, acc, False, 10)
        assert acc.phone10 == "9998887700" and acc.status == AccountStatus.disabled
        # саппорт и посторонний не могут
        with pytest.raises(sv.AccountError):
            await sv.add_account(s, payee, "9998887766", tbank, 11)
        with pytest.raises(sv.AccountError):
            await sv.edit_account(s, acc, "9998887766", tbank, 21)


async def test_edit_does_not_change_issued_order(sm, world, n):
    w = world
    async with sm() as s:
        o = await _issued(s, w, n)
        acc = await s.get(Account, w["a1"])
        tbank = await s.get(Bank, w["tbank"])
        await sv.edit_account(s, acc, "9000000000", tbank, 10)
        await s.commit()
        await sv.handle_receipt(s, o, "f", receipt(), n)
        assert o.status == OrderStatus.receipt_matched
