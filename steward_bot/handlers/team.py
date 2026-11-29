"""Чат обменника (кнопки заявок) и личный кабинет руководителя команды."""

from aiogram import F, Router
from aiogram.filters import Command, CommandObject
from aiogram.types import CallbackQuery, Message
from aiogram.utils.keyboard import InlineKeyboardBuilder
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from .. import services as sv
from ..callbacks import AccCb, ConfirmCb, TakeCb
from ..models import Account, AccountStatus, Order, Payee
from ..normalize import format_phone, phone10

router = Router(name="team")

TAKE_ANSWERS = {
    sv.TakeResult.ok: "Заявка ваша, реквизиты отправлены клиенту.",
    sv.TakeResult.not_member: "Вы не в команде этого обменника.",
    sv.TakeResult.moved: "Заявка уже передана другому обменнику.",
    sv.TakeResult.taken: "Заявку уже взяли.",
    sv.TakeResult.bad_account: "Этот счёт сейчас недоступен.",
}


@router.callback_query(TakeCb.filter())
async def take(cb: CallbackQuery, callback_data: TakeCb, s, n):
    res = await sv.take_order(s, callback_data.order_id, callback_data.account_id, cb.from_user.id, cb.message.chat.id, n)
    await cb.answer(TAKE_ANSWERS[res], show_alert=res != sv.TakeResult.ok)


@router.callback_query(ConfirmCb.filter())
async def confirm(cb: CallbackQuery, callback_data: ConfirmCb, s, n):
    order = await s.get(Order, callback_data.order_id)
    err = await sv.team_confirm(s, order, cb.from_user.id, callback_data.ok, n) if order else "Заявка не найдена."
    if err:
        await cb.answer(err, show_alert=True)
        return
    await cb.message.edit_reply_markup(reply_markup=None)
    await cb.answer("Записано.")


# ---------- руководитель команды: счета ----------


def _parse_phone_bank(text: str) -> tuple[str, str] | None:
    if "," not in text:
        return None
    phone_raw, bank_raw = text.rsplit(",", 1)
    p = phone10(phone_raw)
    return (p, bank_raw.strip()) if p else None


async def _lead_payees(s, tg_id: int) -> list[Payee]:
    exs = await sv.lead_exchangers(s, tg_id)
    if not exs:
        return []
    q = select(Payee).where(Payee.exchanger_id.in_([e.id for e in exs]), Payee.active.is_(True))
    return list((await s.scalars(q)).all())


@router.message(Command("accounts"), F.chat.type == "private")
async def accounts(m: Message, s):
    payees = await _lead_payees(s, m.from_user.id)
    if not payees:
        await m.answer("Вы не руководитель команды ни одного обменника.")
        return
    for p in payees:
        accs = (
            await s.scalars(select(Account).where(Account.payee_id == p.id).options(selectinload(Account.bank)))
        ).all()
        kb = InlineKeyboardBuilder()
        lines = [f"Получатель №{p.id}: {p.receipt_name}"]
        for a in accs:
            lines.append(f"  счёт №{a.id}: {format_phone(a.phone10)}, {a.bank.name} — {a.status.value}")
            if a.status == AccountStatus.active:
                kb.button(text=f"Отключить №{a.id}", callback_data=AccCb(account_id=a.id, enable=False))
            elif a.status == AccountStatus.disabled:
                kb.button(text=f"Включить №{a.id}", callback_data=AccCb(account_id=a.id, enable=True))
        kb.adjust(2)
        await m.answer("\n".join(lines) or "Счетов нет.", reply_markup=kb.as_markup())
    await m.answer(
        "Добавить счёт: /account_add <№ получателя> +7 912 345-67-89, Сбербанк\n"
        "Изменить счёт: /account_edit <№ счёта> +7 912 345-67-89, Сбербанк\n"
        "Получателя (ЮЛ или ИП) меняет только сотрудник сети."
    )


@router.callback_query(AccCb.filter())
async def toggle_account(cb: CallbackQuery, callback_data: AccCb, s, n, cfg):
    acc = await s.get(Account, callback_data.account_id)
    try:
        await sv.set_account_enabled(s, acc, callback_data.enable, cb.from_user.id)
    except sv.AccountError as e:
        await cb.answer(str(e), show_alert=True)
        return
    await n.admins(f"Счёт №{acc.id} {'включён' if callback_data.enable else 'отключён'} руководителем команды.")
    await cb.answer("Готово. Обновите список: /accounts")


@router.message(Command("account_add"), F.chat.type == "private")
async def account_add(m: Message, command: CommandObject, s, n, cfg):
    args = (command.args or "").split(maxsplit=1)
    parsed = _parse_phone_bank(args[1]) if len(args) == 2 and args[0].isdigit() else None
    if not parsed:
        await m.answer("Формат: /account_add <№ получателя> +7 912 345-67-89, Сбербанк")
        return
    payee = await s.get(Payee, int(args[0]))
    bank = await sv.find_bank(s, parsed[1])
    if not payee or not bank:
        await m.answer("Не нашёл получателя или банк. Список банков: /banks")
        return
    try:
        acc = await sv.add_account(s, payee, parsed[0], bank, m.from_user.id, by_admin=m.from_user.id in cfg.admin_id_set)
    except sv.AccountError as e:
        await m.answer(str(e))
        return
    await n.admins(f"Добавлен счёт №{acc.id}: {format_phone(acc.phone10)}, {bank.name}, получатель «{payee.receipt_name}».")
    await m.answer(f"Счёт №{acc.id} добавлен и активен.")


@router.message(Command("account_edit"), F.chat.type == "private")
async def account_edit(m: Message, command: CommandObject, s, n):
    args = (command.args or "").split(maxsplit=1)
    parsed = _parse_phone_bank(args[1]) if len(args) == 2 and args[0].isdigit() else None
    if not parsed:
        await m.answer("Формат: /account_edit <№ счёта> +7 912 345-67-89, Сбербанк")
        return
    acc = await s.get(Account, int(args[0]))
    bank = await sv.find_bank(s, parsed[1])
    if not acc or not bank:
        await m.answer("Не нашёл счёт или банк. Список банков: /banks")
        return
    try:
        await sv.edit_account(s, acc, parsed[0], bank, m.from_user.id)
    except sv.AccountError as e:
        await m.answer(str(e))
        return
    await n.admins(f"Счёт №{acc.id} изменён: {format_phone(acc.phone10)}, {bank.name}.")
    await m.answer(f"Счёт №{acc.id} обновлён. Уже взятые заявки остаются на старых реквизитах.")


@router.message(Command("banks"), F.chat.type == "private")
async def banks(m: Message, s):
    if not await sv.lead_exchangers(s, m.from_user.id):
        return
    from ..models import Bank

    rows = (await s.scalars(select(Bank).order_by(Bank.name))).all()
    await m.answer("Банки: " + ", ".join(b.name for b in rows))
