"""Бизнес-логика этапа 1. Не зависит от Telegram: всё общение через Notifier."""

from __future__ import annotations

import enum
from datetime import timedelta
from decimal import Decimal

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from . import receipt as rc
from .models import (
    Account,
    AccountStatus,
    AuditLog,
    Bank,
    Client,
    Exchanger,
    MemberRole,
    Offer,
    Order,
    OrderStatus,
    Payee,
    RateHistory,
    Receipt,
    TeamMember,
    utcnow,
)
from .normalize import format_phone, norm_text
from .notifier import Notifier


async def audit(
    s: AsyncSession,
    actor: int | None,
    action: str,
    entity: str | None = None,
    entity_id: int | None = None,
    **data,
) -> None:
    s.add(AuditLog(actor_tg_id=actor, action=action, entity=entity, entity_id=entity_id, data=data))


# ---------- справочники ----------


async def find_bank(s: AsyncSession, raw: str) -> Bank | None:
    """Банк по названию или синониму."""
    key = norm_text(raw)
    for bank in (await s.scalars(select(Bank))).all():
        names = [bank.name, *(bank.synonyms or [])]
        if any(norm_text(n) == key for n in names):
            return bank
    return None


def bank_names(bank: Bank) -> list[str]:
    return [bank.name, *(bank.synonyms or [])]


async def set_rate(s: AsyncSession, ex: Exchanger, rate: Decimal, actor: int) -> None:
    old = ex.rate
    ex.rate = rate
    s.add(RateHistory(exchanger_id=ex.id, rate=rate, changed_by=actor))
    await audit(s, actor, "rate_changed", "exchanger", ex.id, old=str(old), new=str(rate))


async def member_role(s: AsyncSession, exchanger_id: int, tg_id: int) -> MemberRole | None:
    m = await s.scalar(
        select(TeamMember).where(TeamMember.exchanger_id == exchanger_id, TeamMember.tg_id == tg_id)
    )
    return m.role if m else None


async def lead_exchangers(s: AsyncSession, tg_id: int) -> list[Exchanger]:
    q = (
        select(Exchanger)
        .join(TeamMember)
        .where(TeamMember.tg_id == tg_id, TeamMember.role == MemberRole.lead)
    )
    return list((await s.scalars(q)).all())


# ---------- счета (механизм руководителя команды) ----------


class AccountError(Exception):
    pass


async def _check_lead(s: AsyncSession, payee: Payee, tg_id: int) -> None:
    if await member_role(s, payee.exchanger_id, tg_id) != MemberRole.lead:
        raise AccountError("Править счета может только руководитель этой команды.")


async def add_account(
    s: AsyncSession, payee: Payee, p10: str, bank: Bank, actor: int, *, by_admin: bool = False
) -> Account:
    if not by_admin:
        await _check_lead(s, payee, actor)
    if not payee.active:
        raise AccountError("Получатель отключён сотрудником сети.")
    acc = Account(payee_id=payee.id, phone10=p10, bank_id=bank.id, status=AccountStatus.active)
    s.add(acc)
    await s.flush()
    await audit(s, actor, "account_added", "account", acc.id, payee_id=payee.id, phone=p10, bank=bank.name)
    return acc


async def edit_account(s: AsyncSession, acc: Account, p10: str, bank: Bank, actor: int) -> None:
    payee = await s.get(Payee, acc.payee_id)
    await _check_lead(s, payee, actor)
    if acc.status == AccountStatus.suspended:
        raise AccountError("Счёт приостановлен. Возобновить его может только сотрудник сети.")
    old = {"phone": acc.phone10, "bank_id": acc.bank_id}
    acc.phone10, acc.bank_id, acc.updated_at = p10, bank.id, utcnow()
    await audit(s, actor, "account_edited", "account", acc.id, old=old, new={"phone": p10, "bank_id": bank.id})


async def set_account_enabled(s: AsyncSession, acc: Account, enabled: bool, actor: int) -> None:
    payee = await s.get(Payee, acc.payee_id)
    await _check_lead(s, payee, actor)
    if acc.status == AccountStatus.suspended:
        raise AccountError("Счёт приостановлен. Возобновить его может только сотрудник сети.")
    acc.status = AccountStatus.active if enabled else AccountStatus.disabled
    acc.updated_at = utcnow()
    await audit(s, actor, "account_enabled" if enabled else "account_disabled", "account", acc.id)


# ---------- заявки и маршрутизация ----------


async def create_order(s: AsyncSession, client: Client, amount: Decimal, n: Notifier) -> Order:
    order = Order(client_id=client.id, amount=amount)
    order.set_status(OrderStatus.awaiting)
    s.add(order)
    await s.flush()
    await audit(s, client.tg_id, "order_created", "order", order.id, amount=str(amount))
    await route_next(s, order, n)
    return order


async def _active_accounts(s: AsyncSession, exchanger_id: int, amount: Decimal) -> list[Account]:
    q = (
        select(Account)
        .join(Payee)
        .where(
            Payee.exchanger_id == exchanger_id,
            Payee.active.is_(True),
            Account.status == AccountStatus.active,
        )
        .options(selectinload(Account.bank), selectinload(Account.payee))
        .order_by(Account.id)
    )
    return [a for a in (await s.scalars(q)).all() if a.max_amount is None or a.max_amount >= amount]


async def route_next(s: AsyncSession, order: Order, n: Notifier) -> Offer | None:
    """Отправить заявку следующему по приоритету обменнику, где её ещё не было."""
    tried = set(
        (await s.scalars(select(Offer.exchanger_id).where(Offer.order_id == order.id))).all()
    )
    exchangers = (
        await s.scalars(
            select(Exchanger)
            .where(Exchanger.active.is_(True), Exchanger.chat_id.is_not(None))
            .order_by(Exchanger.priority, Exchanger.id)
        )
    ).all()
    for ex in exchangers:
        if ex.id in tried:
            continue
        accounts = await _active_accounts(s, ex.id, order.amount)
        if not accounts:
            continue
        offer = Offer(order_id=order.id, exchanger_id=ex.id, chat_id=ex.chat_id)
        s.add(offer)
        await s.flush()
        offer.message_id = await n.offer(order, ex, accounts)
        await audit(s, None, "order_offered", "order", order.id, exchanger_id=ex.id)
        return offer

    order.set_status(OrderStatus.no_requisites)
    await audit(s, None, "order_no_requisites", "order", order.id)
    client = await s.get(Client, order.client_id)
    await n.client(client.tg_id, f"Заявка №{order.id}: сейчас нет свободных реквизитов. Попробуйте позже.")
    await n.admins(f"Заявка №{order.id} на {order.amount} ₽: ни один обменник не выдал реквизиты.")
    return None


class TakeResult(enum.Enum):
    ok = "ok"
    not_member = "not_member"
    moved = "moved"  # заявка уже ушла другому обменнику
    taken = "taken"  # уже взята
    bad_account = "bad_account"


async def take_order(
    s: AsyncSession, order_id: int, account_id: int, tg_id: int, chat_id: int, n: Notifier
) -> TakeResult:
    offer = await s.scalar(
        select(Offer).where(Offer.order_id == order_id, Offer.chat_id == chat_id).order_by(Offer.id.desc())
    )
    if offer is None:
        return TakeResult.moved
    if await member_role(s, offer.exchanger_id, tg_id) is None:
        return TakeResult.not_member
    if not offer.open:
        order = await s.get(Order, order_id)
        return TakeResult.moved if order.status == OrderStatus.awaiting else TakeResult.taken

    acc = await s.get(Account, account_id, options=[selectinload(Account.payee), selectinload(Account.bank)])
    if acc is None or acc.payee.exchanger_id != offer.exchanger_id or acc.status != AccountStatus.active:
        return TakeResult.bad_account
    ex = await s.get(Exchanger, offer.exchanger_id)

    now = utcnow()
    # Атомарно: заявку берёт только первый нажавший
    res = await s.execute(
        update(Order)
        .where(Order.id == order_id, Order.status == OrderStatus.awaiting)
        .values(
            status=OrderStatus.issued,
            exchanger_id=ex.id,
            account_id=acc.id,
            support_tg_id=tg_id,
            rate=ex.rate,
            issued_phone10=acc.phone10,
            issued_bank_id=acc.bank_id,
            issued_payee_id=acc.payee_id,
            issued_at=now,
        )
    )
    if res.rowcount != 1:
        return TakeResult.taken

    order = await s.get(Order, order_id)
    await s.refresh(order)
    times = dict(order.status_times or {})
    times[OrderStatus.issued.value] = now.isoformat()
    order.status_times = times

    for o in (await s.scalars(select(Offer).where(Offer.order_id == order_id, Offer.open.is_(True)))).all():
        o.open = False
        if o.id != offer.id:
            await n.close_offer(o, f"Заявка №{order_id}: взята.")
    await n.close_offer(
        offer, f"Заявка №{order_id} на {order.amount} ₽ взята. Счёт: {format_phone(acc.phone10)}, {acc.bank.name}."
    )
    await audit(s, tg_id, "order_taken", "order", order_id, exchanger_id=ex.id, account_id=acc.id, rate=str(ex.rate))
    client = await s.get(Client, order.client_id)
    await n.requisites(client.tg_id, order, acc, acc.payee)
    return TakeResult.ok


async def tick(s: AsyncSession, n: Notifier, offer_timeout: timedelta, receipt_timeout: timedelta) -> None:
    """Фоновые таймеры: передача заявки дальше и просрочка без чека."""
    now = utcnow()
    stale = (
        await s.scalars(select(Offer).where(Offer.open.is_(True), Offer.sent_at <= now - offer_timeout))
    ).all()
    for offer in stale:
        order = await s.get(Order, offer.order_id)
        offer.open = False
        if order.status != OrderStatus.awaiting:
            continue
        await n.close_offer(offer, f"Заявка №{order.id}: никто не взял за отведённое время, передана дальше.")
        await audit(s, None, "offer_timeout", "order", order.id, exchanger_id=offer.exchanger_id)
        await route_next(s, order, n)

    overdue = (
        await s.scalars(
            select(Order).where(Order.status == OrderStatus.issued, Order.issued_at <= now - receipt_timeout)
        )
    ).all()
    for order in overdue:
        order.set_status(OrderStatus.expired)
        await audit(s, None, "order_expired", "order", order.id)
        client = await s.get(Client, order.client_id)
        await n.client(client.tg_id, f"Заявка №{order.id} просрочена: чек не получен вовремя.")


async def last_receipt(s: AsyncSession, order_id: int) -> Receipt | None:
    return await s.scalar(select(Receipt).where(Receipt.order_id == order_id).order_by(Receipt.id.desc()))


# ---------- чеки ----------


async def latest_open_order(s: AsyncSession, client: Client) -> Order | None:
    return await s.scalar(
        select(Order)
        .where(Order.client_id == client.id, Order.status == OrderStatus.issued)
        .order_by(Order.id.desc())
    )


async def handle_receipt(
    s: AsyncSession,
    order: Order,
    file_id: str,
    pdf: bytes,
    n: Notifier,
    tolerance: Decimal = Decimal("0"),
) -> Receipt:
    digest = rc.sha256(pdf)
    text = rc.extract_text(pdf)
    bank = await s.get(Bank, order.issued_bank_id)
    payee = await s.get(Payee, order.issued_payee_id)
    result = rc.check_text(
        text,
        rc.Expected(
            amount=order.amount,
            phone10=order.issued_phone10,
            bank_names=bank_names(bank),
            payee_name=payee.receipt_name,
            tolerance=tolerance,
        ),
    )

    duplicate = await s.scalar(select(Receipt).where(Receipt.sha256 == digest))
    if not duplicate and result.sbp_operation_id:
        duplicate = await s.scalar(select(Receipt).where(Receipt.sbp_operation_id == result.sbp_operation_id))
    checks = result.to_dict()
    if duplicate:
        checks["ok"] = False
        result.problems.append(f"чек уже присылали по заявке №{duplicate.order_id}")
        checks["problems"] = result.problems

    r = Receipt(order_id=order.id, tg_file_id=file_id, sha256=digest, sbp_operation_id=result.sbp_operation_id, text=text, checks=checks)
    s.add(r)
    order.set_status(OrderStatus.receipt_received)
    await s.flush()
    await audit(s, None, "receipt_checked", "order", order.id, receipt_id=r.id, checks=checks)

    client = await s.get(Client, order.client_id)
    if checks["ok"]:
        order.set_status(OrderStatus.receipt_matched)
        ex = await s.get(Exchanger, order.exchanger_id)
        await n.team_confirm(ex.chat_id, order, r)
        await n.client(client.tg_id, f"Чек по заявке №{order.id} сверен. Ждём подтверждения поступления.")
    else:
        order.set_status(OrderStatus.admin_review)
        # Чек с другим получателем по этому счёту: счёт приостанавливается
        if result.readable and not result.payee:
            acc = await s.get(Account, order.account_id)
            if acc and acc.status == AccountStatus.active:
                acc.status = AccountStatus.suspended
                await audit(s, None, "account_suspended", "account", acc.id, order_id=order.id)
                ex = await s.get(Exchanger, order.exchanger_id)
                await n.team(ex.chat_id, f"Счёт {format_phone(acc.phone10)} приостановлен: в чеке другой получатель.")
                await n.admins(f"Счёт №{acc.id} обменника «{ex.name}» приостановлен: в чеке по заявке №{order.id} другой получатель.")
        await n.admin_review(order, r, "; ".join(result.problems))
        await n.client(client.tg_id, f"Чек по заявке №{order.id} передан сотруднику на проверку.")
    return r


async def team_confirm(s: AsyncSession, order: Order, tg_id: int, received: bool, n: Notifier) -> str | None:
    """Обменник подтверждает (или нет) поступление денег на свой счёт."""
    if order.status != OrderStatus.receipt_matched:
        return "Заявка уже не ждёт подтверждения."
    if await member_role(s, order.exchanger_id, tg_id) is None:
        return "Вы не в команде этого обменника."
    client = await s.get(Client, order.client_id)
    if received:
        order.set_status(OrderStatus.accepted)
        await audit(s, tg_id, "payment_confirmed", "order", order.id)
        await n.client(client.tg_id, f"Заявка №{order.id} принята: обменник подтвердил поступление.")
    else:
        order.set_status(OrderStatus.admin_review)
        await audit(s, tg_id, "payment_not_received", "order", order.id)
        last = await last_receipt(s, order.id)
        await n.admin_review(order, last, "обменник сообщил, что деньги не поступили")
    return None


async def admin_decide(s: AsyncSession, order: Order, admin_id: int, accept: bool, n: Notifier) -> str | None:
    if order.status != OrderStatus.admin_review:
        return "Заявка уже не на проверке."
    client = await s.get(Client, order.client_id)
    last = await last_receipt(s, order.id)
    if last:
        last.decision, last.decided_by = ("accept" if accept else "reject"), admin_id
    if accept:
        order.set_status(OrderStatus.accepted)
        ex = await s.get(Exchanger, order.exchanger_id)
        await n.team(ex.chat_id, f"Сотрудник принял чек по заявке №{order.id} на {order.amount} ₽.")
        await n.client(client.tg_id, f"Заявка №{order.id} принята.")
    else:
        order.set_status(OrderStatus.rejected)
        await n.client(client.tg_id, f"Заявка №{order.id} отклонена сотрудником.")
    await audit(s, admin_id, "admin_accept" if accept else "admin_reject", "order", order.id)
    return None
