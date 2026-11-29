"""Личный чат клиента (юнита) с ботом."""

from aiogram import F, Router
from aiogram.filters import CommandStart
from aiogram.types import Message
from sqlalchemy import select

from .. import services as sv
from ..models import Client, Order, OrderStatus
from ..normalize import parse_amount

router = Router(name="client")
router.message.filter(F.chat.type == "private")

MAX_PDF = 10 * 1024 * 1024


async def _client(s, tg_id: int) -> Client | None:
    return await s.scalar(select(Client).where(Client.tg_id == tg_id, Client.active.is_(True)))


@router.message(CommandStart())
async def start(m: Message, s, cfg):
    if m.from_user.id in cfg.admin_id_set:
        await m.answer("Вы сотрудник сети. Команды: /help")
        return
    if await _client(s, m.from_user.id):
        await m.answer("Напишите сумму в рублях, например: 15000")
    else:
        await m.answer(f"Вас нет в списке клиентов. Передайте сотруднику ваш Telegram ID: {m.from_user.id}")


@router.message(F.document)
async def document(m: Message, s, n, cfg):
    client = await _client(s, m.from_user.id)
    if not client:
        return
    order = await sv.latest_open_order(s, client)
    if not order:
        await m.answer("Нет заявки, которая ждёт чек.")
        return
    doc = m.document
    if doc.mime_type != "application/pdf" or (doc.file_size or 0) > MAX_PDF:
        await m.answer("Пришлите чек в формате PDF (до 10 МБ).")
        return
    buf = await m.bot.download(doc)
    from decimal import Decimal

    await sv.handle_receipt(s, order, doc.file_id, buf.read(), n, Decimal(cfg.amount_tolerance_rub))


@router.message(F.text & ~F.text.startswith("/"))
async def amount(m: Message, s, n):
    client = await _client(s, m.from_user.id)
    if not client:
        return
    value = parse_amount(m.text)
    if value is None:
        await m.answer("Не понял сумму. Напишите число, например: 15000")
        return
    busy = await s.scalar(
        select(Order).where(
            Order.client_id == client.id,
            Order.status.in_([OrderStatus.awaiting, OrderStatus.issued]),
        )
    )
    if busy:
        await m.answer(f"У вас уже есть активная заявка №{busy.id} ({busy.status.value}).")
        return
    order = await sv.create_order(s, client, value, n)
    await m.answer(f"Заявка №{order.id} на {value} ₽ создана. Ищем реквизиты.")
