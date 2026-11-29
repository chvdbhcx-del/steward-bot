"""Модель данных этапа 1 (ТЗ v2).

Ключевое правило: реквизиты выдаются только из реестра счетов (Account).
Счёт всегда принадлежит получателю (Payee) — ЮЛ или ИП обменника, которого
заводит сотрудник сети. Команда обменника может менять телефон и банк счёта,
но не получателя.
"""

from __future__ import annotations

import enum
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Enum,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class ClientKind(str, enum.Enum):
    own = "own"  # «свой»
    foreign = "foreign"  # «чужой» — задел на будущее, логика не реализована


class MemberRole(str, enum.Enum):
    support = "support"
    lead = "lead"  # руководитель команды: правит счета своего обменника


class AccountStatus(str, enum.Enum):
    active = "active"
    disabled = "disabled"  # отключён командой или сотрудником
    suspended = "suspended"  # приостановлен автоматически (чек с другим получателем)


class OrderStatus(str, enum.Enum):
    awaiting = "Ожидает реквизитов"
    issued = "Реквизиты выданы"
    receipt_received = "Чек получен"
    receipt_matched = "Чек сверен"
    admin_review = "Чек на проверке сотрудником"
    accepted = "Принята"
    rejected = "Отклонена"
    no_requisites = "Нет реквизитов"
    expired = "Просрочена"


FINAL_STATUSES = {
    OrderStatus.accepted,
    OrderStatus.rejected,
    OrderStatus.no_requisites,
    OrderStatus.expired,
}


class Exchanger(Base):
    __tablename__ = "exchangers"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    chat_id: Mapped[int | None] = mapped_column(BigInteger, unique=True)
    priority: Mapped[int] = mapped_column(Integer, default=100)  # меньше = выше
    rate: Mapped[Decimal] = mapped_column(Numeric(18, 6))  # RUB за 1 USDT
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    payees: Mapped[list[Payee]] = relationship(back_populates="exchanger")
    members: Mapped[list[TeamMember]] = relationship(back_populates="exchanger")


class RateHistory(Base):
    __tablename__ = "rate_history"

    id: Mapped[int] = mapped_column(primary_key=True)
    exchanger_id: Mapped[int] = mapped_column(ForeignKey("exchangers.id"))
    rate: Mapped[Decimal] = mapped_column(Numeric(18, 6))
    changed_by: Mapped[int] = mapped_column(BigInteger)
    changed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Payee(Base):
    """Получатель платежей: ЮЛ или ИП обменника. Заводит только сотрудник сети."""

    __tablename__ = "payees"

    id: Mapped[int] = mapped_column(primary_key=True)
    exchanger_id: Mapped[int] = mapped_column(ForeignKey("exchangers.id"))
    # Как получатель выглядит в чеке, например «ИП Иванов И. И.»
    receipt_name: Mapped[str] = mapped_column(String(300))
    inn: Mapped[str | None] = mapped_column(String(12))
    active: Mapped[bool] = mapped_column(Boolean, default=True)

    exchanger: Mapped[Exchanger] = relationship(back_populates="payees")
    accounts: Mapped[list[Account]] = relationship(back_populates="payee")


class Account(Base):
    """Счёт СБП. Телефон и банк меняет руководитель команды, получатель неизменен."""

    __tablename__ = "accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    payee_id: Mapped[int] = mapped_column(ForeignKey("payees.id"))
    phone10: Mapped[str] = mapped_column(String(10))  # последние 10 цифр
    bank_id: Mapped[int] = mapped_column(ForeignKey("banks.id"))
    status: Mapped[AccountStatus] = mapped_column(
        Enum(AccountStatus, native_enum=False, length=20), default=AccountStatus.active
    )
    max_amount: Mapped[Decimal | None] = mapped_column(Numeric(14, 2))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    payee: Mapped[Payee] = relationship(back_populates="accounts")
    bank: Mapped[Bank] = relationship()


class TeamMember(Base):
    __tablename__ = "team_members"
    __table_args__ = (UniqueConstraint("exchanger_id", "tg_id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    exchanger_id: Mapped[int] = mapped_column(ForeignKey("exchangers.id"))
    tg_id: Mapped[int] = mapped_column(BigInteger, index=True)
    role: Mapped[MemberRole] = mapped_column(Enum(MemberRole, native_enum=False, length=20))

    exchanger: Mapped[Exchanger] = relationship(back_populates="members")


class Bank(Base):
    __tablename__ = "banks"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100), unique=True)
    synonyms: Mapped[list[str]] = mapped_column(JSON, default=list)


class Client(Base):
    """Юнит: клиент обменника. Добавляет сотрудник сети по Telegram ID."""

    __tablename__ = "clients"

    id: Mapped[int] = mapped_column(primary_key=True)
    tg_id: Mapped[int] = mapped_column(BigInteger, unique=True)
    name: Mapped[str] = mapped_column(String(200))
    kind: Mapped[ClientKind] = mapped_column(
        Enum(ClientKind, native_enum=False, length=20), default=ClientKind.own
    )
    active: Mapped[bool] = mapped_column(Boolean, default=True)


class Order(Base):
    __tablename__ = "orders"

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"))
    amount: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    status: Mapped[OrderStatus] = mapped_column(
        Enum(OrderStatus, native_enum=False, length=40), default=OrderStatus.awaiting
    )
    exchanger_id: Mapped[int | None] = mapped_column(ForeignKey("exchangers.id"))
    account_id: Mapped[int | None] = mapped_column(ForeignKey("accounts.id"))
    support_tg_id: Mapped[int | None] = mapped_column(BigInteger)
    rate: Mapped[Decimal | None] = mapped_column(Numeric(18, 6))  # курс на момент выдачи
    # Снимок реквизитов на момент выдачи: правки счёта не меняют старые заявки
    issued_phone10: Mapped[str | None] = mapped_column(String(10))
    issued_bank_id: Mapped[int | None] = mapped_column(ForeignKey("banks.id"))
    issued_payee_id: Mapped[int | None] = mapped_column(ForeignKey("payees.id"))
    status_times: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    issued_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    client: Mapped[Client] = relationship()
    offers: Mapped[list[Offer]] = relationship(back_populates="order", order_by="Offer.id")
    receipts: Mapped[list[Receipt]] = relationship(back_populates="order", order_by="Receipt.id")

    def set_status(self, status: OrderStatus) -> None:
        self.status = status
        times = dict(self.status_times or {})
        times[status.value] = utcnow().isoformat()
        self.status_times = times


class Offer(Base):
    """Показ заявки в чате одного обменника."""

    __tablename__ = "offers"

    id: Mapped[int] = mapped_column(primary_key=True)
    order_id: Mapped[int] = mapped_column(ForeignKey("orders.id"))
    exchanger_id: Mapped[int] = mapped_column(ForeignKey("exchangers.id"))
    chat_id: Mapped[int] = mapped_column(BigInteger)
    message_id: Mapped[int | None] = mapped_column(BigInteger)
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    open: Mapped[bool] = mapped_column(Boolean, default=True)

    order: Mapped[Order] = relationship(back_populates="offers")


class Receipt(Base):
    __tablename__ = "receipts"

    id: Mapped[int] = mapped_column(primary_key=True)
    order_id: Mapped[int] = mapped_column(ForeignKey("orders.id"))
    tg_file_id: Mapped[str] = mapped_column(String(300))
    sha256: Mapped[str] = mapped_column(String(64), index=True)
    sbp_operation_id: Mapped[str | None] = mapped_column(String(64), index=True)
    text: Mapped[str] = mapped_column(Text, default="")
    checks: Mapped[dict] = mapped_column(JSON, default=dict)
    decision: Mapped[str | None] = mapped_column(String(40))
    decided_by: Mapped[int | None] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    order: Mapped[Order] = relationship(back_populates="receipts")


class AuditLog(Base):
    """Журнал всех действий. Записи не удаляются и не изменяются."""

    __tablename__ = "audit_log"

    id: Mapped[int] = mapped_column(primary_key=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    actor_tg_id: Mapped[int | None] = mapped_column(BigInteger)
    action: Mapped[str] = mapped_column(String(60))
    entity: Mapped[str | None] = mapped_column(String(40))
    entity_id: Mapped[int | None] = mapped_column(Integer)
    data: Mapped[dict] = mapped_column(JSON, default=dict)
