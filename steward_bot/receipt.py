"""Автоматическая сверка PDF-чека с заявкой.

Сверка по тексту — первый фильтр, а не доказательство оплаты: текст PDF можно
подделать. Окончательно оплату подтверждает обменник, на чей счёт пришли деньги.
"""

from __future__ import annotations

import hashlib
import io
import re
from dataclasses import asdict, dataclass, field
from decimal import Decimal

from .normalize import amounts_in_text, contains_phrase, phones_in_text

_SBP_OP = re.compile(
    r"(?:идентификатор|номер)\s+операции[^\w]*(?:в\s+сбп)?[^\w]*([A-Z]\d{6,}[A-Z0-9]{10,})",
    re.IGNORECASE,
)
_SBP_OP_LOOSE = re.compile(r"\b([AB]\d{4}[0-9A-Z]{20,})\b")


def extract_text(pdf_bytes: bytes) -> str:
    import pdfplumber

    try:
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            return "\n".join((page.extract_text() or "") for page in pdf.pages)
    except Exception:
        return ""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def find_sbp_operation_id(text: str) -> str | None:
    m = _SBP_OP.search(text) or _SBP_OP_LOOSE.search(text)
    return m.group(1).upper() if m else None


@dataclass
class Expected:
    amount: Decimal
    phone10: str
    bank_names: list[str]  # каноническое название + синонимы
    payee_name: str  # как получатель пишется в чеке
    tolerance: Decimal = Decimal("0")


@dataclass
class CheckResult:
    readable: bool
    amount: bool = False
    phone: bool = False
    bank: bool = False
    payee: bool = False
    sbp_operation_id: str | None = None
    problems: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return self.readable and self.amount and self.phone and self.bank and self.payee

    def to_dict(self) -> dict:
        d = asdict(self)
        d["ok"] = self.ok
        return d


def check_text(text: str, exp: Expected) -> CheckResult:
    if len(text.strip()) < 20:
        return CheckResult(readable=False, problems=["в PDF нет текстового слоя"])

    res = CheckResult(readable=True)
    res.amount = any(abs(a - exp.amount) <= exp.tolerance for a in amounts_in_text(text))
    res.phone = exp.phone10 in phones_in_text(text)
    res.bank = any(contains_phrase(text, b) for b in exp.bank_names)
    res.payee = contains_phrase(text, exp.payee_name)
    res.sbp_operation_id = find_sbp_operation_id(text)

    if not res.amount:
        res.problems.append(f"сумма {exp.amount} не найдена")
    if not res.phone:
        res.problems.append("телефон получателя не совпал")
    if not res.bank:
        res.problems.append("банк получателя не найден")
    if not res.payee:
        res.problems.append(f"получатель «{exp.payee_name}» не найден")
    return res
