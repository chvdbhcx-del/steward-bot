"""Нормализация телефонов, сумм, названий банков и получателей."""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation

_SPACES = re.compile(r"[\s   ]+")


def phone10(raw: str) -> str | None:
    """Последние 10 цифр российского номера: +7 / 8 / скобки / пробелы не важны."""
    digits = re.sub(r"\D", "", raw)
    if len(digits) == 11 and digits[0] in "78":
        digits = digits[1:]
    if len(digits) != 10 or digits[0] != "9":
        return None
    return digits


def format_phone(p10: str) -> str:
    return f"+7 {p10[0:3]} {p10[3:6]}-{p10[6:8]}-{p10[8:10]}"


def parse_amount(raw: str) -> Decimal | None:
    """«1 000,00», «1000.00», «1000 ₽», «1000р» → Decimal('1000.00')."""
    s = _SPACES.sub("", raw.strip().lower())
    s = re.sub(r"(₽|руб\.?|р\.?|rub)$", "", s)
    if not re.fullmatch(r"\d+([.,]\d{1,2})?", s):
        return None
    try:
        value = Decimal(s.replace(",", "."))
    except InvalidOperation:
        return None
    return value.quantize(Decimal("0.01")) if value > 0 else None


# Суммы в тексте чека: «1 000,00 ₽», «1000.00», «12 345 ₽»
_AMOUNT_IN_TEXT = re.compile(
    r"(?<![\d.,])(\d{1,3}(?:[\s  ]\d{3})+|\d+)(?:[.,](\d{2}))?(?![\d])"
)


def amounts_in_text(text: str) -> set[Decimal]:
    found: set[Decimal] = set()
    for m in _AMOUNT_IN_TEXT.finditer(text):
        whole = _SPACES.sub("", m.group(1))
        frac = m.group(2) or "00"
        try:
            found.add(Decimal(f"{whole}.{frac}"))
        except InvalidOperation:
            continue
    return found


_PHONE_IN_TEXT = re.compile(r"(?:\+7|8|7)?[\s\-(]*9\d{2}[\s\-)]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}")


def phones_in_text(text: str) -> set[str]:
    out = set()
    for m in _PHONE_IN_TEXT.finditer(text):
        p = phone10(m.group(0))
        if p:
            out.add(p)
    return out


def norm_text(s: str) -> str:
    """Для сравнения названий: нижний регистр, ё→е, без кавычек и лишних пробелов."""
    s = s.lower().replace("ё", "е")
    s = re.sub(r"[«»\"'`.,]", " ", s)
    return _SPACES.sub(" ", s).strip()


def contains_phrase(text: str, phrase: str) -> bool:
    return bool(phrase) and norm_text(phrase) in norm_text(text)
