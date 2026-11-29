"""Админка сотрудника сети: команды в личном чате с ботом (и /bind в чате обменника)."""

from __future__ import annotations

from datetime import datetime, time, timezone
from decimal import Decimal, InvalidOperation

from aiogram import F, Router
from aiogram.filters import BaseFilter, Command, CommandObject
from aiogram.types import CallbackQuery, Message
from sqlalchemy import delete, select
from sqlalchemy.orm import selectinload

from .. import services as sv
from ..callbacks import ReviewCb
from ..models import (
    Account,
    AccountStatus,
    Bank,
    Client,
    ClientKind,
    Exchanger,
    MemberRole,
    Order,
    OrderStatus,
    Payee,
    TeamMember,
)
from ..normalize import format_phone

router = Router(name="admin")


class IsAdmin(BaseFilter):
    async def __call__(self, event, cfg) -> bool:
        return event.from_user is not None and event.from_user.id in cfg.admin_id_set


router.message.filter(IsAdmin())
router.callback_query.filter(IsAdmin())

HELP = """Команды сотрудника сети

Обменники
/exchanger_add Название | приоритет | курс
/exchangers — список
/exchanger <№> priority <n> | rate <курс> | on | off
/bind <№> — отправить в чате обменника, чтобы привязать чат
/member_add <№ обменника> <Telegram ID> lead|support
/member_del <№ обменника> <Telegram ID>

Получатели и счета
/payee_add <№ обменника> | Имя как в чеке | ИНН
/payee_off <№ получателя>
/account_add <№ получателя> +7 912 345-67-89, Сбербанк
/account_resume <№ счёта> — снять приостановку

Клиенты
/client_add <Telegram ID> | Имя | own или foreign
/client_off <Telegram ID>

Банки
/bank_add Название | синоним1, синоним2
/bank_syn Название | синоним1, синоним2 — заменить синонимы
/banks

Заявки
/orders — за сегодня
/orders status <статус> | client <Telegram ID> | exchanger <№>"""


def _pipe(args: str | None, n: int) -> list[str] | None:
    parts = [p.strip() for p in (args or "").split("|")]
    return parts if len(parts) == n and all(parts[: n - 1]) else None


def _dec(raw: str) -> Decimal | None:
    try:
        v = Decimal(raw.replace(",", "."))
        return v if v > 0 else None
    except InvalidOperation:
        return None


@router.message(Command("help"))
async def help_(m: Message):
    await m.answer(HELP)


# ---------- обменники ----------


@router.message(Command("exchanger_add"))
async def exchanger_add(m: Message, command: CommandObject, s):
    p = _pipe(command.args, 3)
    rate = _dec(p[2]) if p else None
    if not p or not p[1].isdigit() or not rate:
        await m.answer("Формат: /exchanger_add Название | приоритет | курс")
        return
    ex = Exchanger(name=p[0], priority=int(p[1]), rate=rate)
    s.add(ex)
    await s.flush()
    await sv.set_rate(s, ex, rate, m.from_user.id)
    await sv.audit(s, m.from_user.id, "exchanger_added", "exchanger", ex.id, name=ex.name)
    await m.answer(f"Обменник №{ex.id} добавлен. Добавьте бота в чат обменника и отправьте там /bind {ex.id}")


@router.message(Command("bind"), F.chat.type.in_({"group", "supergroup"}))
async def bind(m: Message, command: CommandObject, s):
    if not (command.args or "").isdigit():
        await m.answer("Формат: /bind <№ обменника>")
        return
    ex = await s.get(Exchanger, int(command.args))
    if not ex:
        await m.answer("Обменник не найден.")
        return
    ex.chat_id = m.chat.id
    await sv.audit(s, m.from_user.id, "chat_bound", "exchanger", ex.id, chat_id=m.chat.id)
    await m.answer(f"Чат привязан к обменнику «{ex.name}».")


@router.message(Command("exchangers"))
async def exchangers(m: Message, s):
    rows = (await s.scalars(select(Exchanger).order_by(Exchanger.priority, Exchanger.id))).all()
    lines = [
        f"№{e.id} {e.name}: приоритет {e.priority}, курс {e.rate}, "
        f"{'активен' if e.active else 'отключён'}, чат {'привязан' if e.chat_id else 'не привязан'}"
        for e in rows
    ]
    await m.answer("\n".join(lines) or "Обменников нет.")


@router.message(Command("exchanger"))
async def exchanger_edit(m: Message, command: CommandObject, s):
    a = (command.args or "").split()
    ex = await s.get(Exchanger, int(a[0])) if a and a[0].isdigit() else None
    if not ex or len(a) < 2:
        await m.answer("Формат: /exchanger <№> priority <n> | rate <курс> | on | off")
        return
    if a[1] == "priority" and len(a) == 3 and a[2].isdigit():
        old, ex.priority = ex.priority, int(a[2])
        await sv.audit(s, m.from_user.id, "priority_changed", "exchanger", ex.id, old=old, new=ex.priority)
    elif a[1] == "rate" and len(a) == 3 and _dec(a[2]):
        await sv.set_rate(s, ex, _dec(a[2]), m.from_user.id)
    elif a[1] in ("on", "off"):
        ex.active = a[1] == "on"
        await sv.audit(s, m.from_user.id, f"exchanger_{a[1]}", "exchanger", ex.id)
    else:
        await m.answer("Не понял параметр.")
        return
    await m.answer(f"Готово: №{ex.id} {ex.name}, приоритет {ex.priority}, курс {ex.rate}, {'активен' if ex.active else 'отключён'}.")


@router.message(Command("member_add"))
async def member_add(m: Message, command: CommandObject, s):
    a = (command.args or "").split()
    if len(a) != 3 or not a[0].isdigit() or not a[1].isdigit() or a[2] not in ("lead", "support"):
        await m.answer("Формат: /member_add <№ обменника> <Telegram ID> lead|support")
        return
    ex_id, tg = int(a[0]), int(a[1])
    existing = await s.scalar(select(TeamMember).where(TeamMember.exchanger_id == ex_id, TeamMember.tg_id == tg))
    if existing:
        existing.role = MemberRole(a[2])
    else:
        s.add(TeamMember(exchanger_id=ex_id, tg_id=tg, role=MemberRole(a[2])))
    await sv.audit(s, m.from_user.id, "member_set", "exchanger", ex_id, tg_id=tg, role=a[2])
    await m.answer("Готово.")


@router.message(Command("member_del"))
async def member_del(m: Message, command: CommandObject, s):
    a = (command.args or "").split()
    if len(a) != 2 or not all(x.isdigit() for x in a):
        await m.answer("Формат: /member_del <№ обменника> <Telegram ID>")
        return
    await s.execute(delete(TeamMember).where(TeamMember.exchanger_id == int(a[0]), TeamMember.tg_id == int(a[1])))
    await sv.audit(s, m.from_user.id, "member_removed", "exchanger", int(a[0]), tg_id=int(a[1]))
    await m.answer("Готово.")


# ---------- получатели и счета ----------


@router.message(Command("payee_add"))
async def payee_add(m: Message, command: CommandObject, s):
    p = _pipe(command.args, 3)
    if not p or not p[0].isdigit() or not await s.get(Exchanger, int(p[0])):
        await m.answer("Формат: /payee_add <№ обменника> | Имя как в чеке | ИНН")
        return
    payee = Payee(exchanger_id=int(p[0]), receipt_name=p[1], inn=p[2] or None)
    s.add(payee)
    await s.flush()
    await sv.audit(s, m.from_user.id, "payee_added", "payee", payee.id, name=p[1], inn=p[2])
    await m.answer(f"Получатель №{payee.id} «{payee.receipt_name}» добавлен.")


@router.message(Command("payee_off"))
async def payee_off(m: Message, command: CommandObject, s):
    payee = await s.get(Payee, int(command.args)) if (command.args or "").isdigit() else None
    if not payee:
        await m.answer("Формат: /payee_off <№ получателя>")
        return
    payee.active = False
    await sv.audit(s, m.from_user.id, "payee_off", "payee", payee.id)
    await m.answer("Получатель отключён, его счета больше не выдаются.")


@router.message(Command("account_resume"))
async def account_resume(m: Message, command: CommandObject, s):
    acc = await s.get(Account, int(command.args)) if (command.args or "").isdigit() else None
    if not acc:
        await m.answer("Формат: /account_resume <№ счёта>")
        return
    acc.status = AccountStatus.active
    await sv.audit(s, m.from_user.id, "account_resumed", "account", acc.id)
    await m.answer(f"Счёт №{acc.id} снова активен.")


# ---------- клиенты ----------


@router.message(Command("client_add"))
async def client_add(m: Message, command: CommandObject, s):
    p = _pipe(command.args, 3)
    kind = (p[2] or "own") if p else None
    if not p or not p[0].isdigit() or kind not in ("own", "foreign"):
        await m.answer("Формат: /client_add <Telegram ID> | Имя | own или foreign")
        return
    tg = int(p[0])
    c = await s.scalar(select(Client).where(Client.tg_id == tg))
    if c:
        c.name, c.kind, c.active = p[1], ClientKind(kind), True
    else:
        c = Client(tg_id=tg, name=p[1], kind=ClientKind(kind))
        s.add(c)
    await s.flush()
    await sv.audit(s, m.from_user.id, "client_set", "client", c.id, tg_id=tg, kind=kind)
    await m.answer(f"Клиент «{c.name}» сохранён.")


@router.message(Command("client_off"))
async def client_off(m: Message, command: CommandObject, s):
    c = await s.scalar(select(Client).where(Client.tg_id == int(command.args))) if (command.args or "").isdigit() else None
    if not c:
        await m.answer("Формат: /client_off <Telegram ID>")
        return
    c.active = False
    await sv.audit(s, m.from_user.id, "client_off", "client", c.id)
    await m.answer("Клиент отключён.")


# ---------- банки ----------


def _syns(raw: str) -> list[str]:
    return [x.strip() for x in raw.split(",") if x.strip()]


@router.message(Command("bank_add"))
async def bank_add(m: Message, command: CommandObject, s):
    p = _pipe(command.args, 2)
    if not p:
        await m.answer("Формат: /bank_add Название | синоним1, синоним2")
        return
    b = Bank(name=p[0], synonyms=_syns(p[1]))
    s.add(b)
    await s.flush()
    await sv.audit(s, m.from_user.id, "bank_added", "bank", b.id, name=b.name, synonyms=b.synonyms)
    await m.answer(f"Банк «{b.name}» добавлен.")


@router.message(Command("bank_syn"))
async def bank_syn(m: Message, command: CommandObject, s):
    p = _pipe(command.args, 2)
    b = await s.scalar(select(Bank).where(Bank.name == p[0])) if p else None
    if not b:
        await m.answer("Формат: /bank_syn Название | синоним1, синоним2")
        return
    old, b.synonyms = b.synonyms, _syns(p[1])
    await sv.audit(s, m.from_user.id, "bank_synonyms", "bank", b.id, old=old, new=b.synonyms)
    await m.answer("Синонимы обновлены.")


@router.message(Command("banks"))
async def banks(m: Message, s):
    rows = (await s.scalars(select(Bank).order_by(Bank.name))).all()
    await m.answer("\n".join(f"{b.name}: {', '.join(b.synonyms or [])}" for b in rows) or "Банков нет.")


# ---------- заявки ----------


@router.message(Command("orders"))
async def orders(m: Message, command: CommandObject, s):
    a = (command.args or "").split(maxsplit=1)
    q = select(Order).order_by(Order.id.desc()).limit(50)
    if not a:
        start = datetime.combine(datetime.now(timezone.utc).date(), time.min, tzinfo=timezone.utc)
        q = q.where(Order.created_at >= start)
    elif a[0] == "status" and len(a) == 2:
        try:
            q = q.where(Order.status == OrderStatus(a[1]))
        except ValueError:
            await m.answer("Статусы: " + ", ".join(x.value for x in OrderStatus))
            return
    elif a[0] == "client" and len(a) == 2 and a[1].isdigit():
        q = q.join(Client).where(Client.tg_id == int(a[1]))
    elif a[0] == "exchanger" and len(a) == 2 and a[1].isdigit():
        q = q.where(Order.exchanger_id == int(a[1]))
    else:
        await m.answer("Формат: /orders [status <статус> | client <Telegram ID> | exchanger <№>]")
        return
    rows = (await s.scalars(q)).all()
    lines = [
        f"№{o.id} {o.amount} ₽ — {o.status.value}"
        + (f", обменник №{o.exchanger_id}, {format_phone(o.issued_phone10)}" if o.issued_phone10 else "")
        for o in rows
    ]
    await m.answer("\n".join(lines) or "Заявок нет.")


@router.callback_query(ReviewCb.filter())
async def review(cb: CallbackQuery, callback_data: ReviewCb, s, n):
    order = await s.get(Order, callback_data.order_id)
    err = await sv.admin_decide(s, order, cb.from_user.id, callback_data.ok, n) if order else "Заявка не найдена."
    if err:
        await cb.answer(err, show_alert=True)
        return
    await cb.message.edit_reply_markup(reply_markup=None)
    await cb.answer("Принято." if callback_data.ok else "Отклонено.")
