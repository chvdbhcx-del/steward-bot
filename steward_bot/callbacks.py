from aiogram.filters.callback_data import CallbackData


class TakeCb(CallbackData, prefix="tk"):
    order_id: int
    account_id: int


class ConfirmCb(CallbackData, prefix="cf"):
    order_id: int
    ok: bool


class ReviewCb(CallbackData, prefix="rv"):
    order_id: int
    ok: bool


class AccCb(CallbackData, prefix="ac"):
    account_id: int
    enable: bool
