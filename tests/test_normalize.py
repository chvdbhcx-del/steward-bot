from decimal import Decimal

from steward_bot.normalize import amounts_in_text, parse_amount, phone10, phones_in_text


def test_phone10_formats():
    for raw in ["+7 912 345-67-89", "89123456789", "8 (912) 345 67 89", "9123456789", "7-912-345-67-89"]:
        assert phone10(raw) == "9123456789"
    assert phone10("12345") is None
    assert phone10("+7 812 345-67-89") is None  # не мобильный


def test_parse_amount():
    assert parse_amount("1 000,00") == Decimal("1000.00")
    assert parse_amount("1000.00") == Decimal("1000.00")
    assert parse_amount("1000 ₽") == Decimal("1000.00")
    assert parse_amount("1 500р") == Decimal("1500.00")
    assert parse_amount("abc") is None
    assert parse_amount("0") is None


def test_amounts_in_text():
    t = "Сумма 12 345,67 ₽ комиссия 0,00 итого 1000.00"
    assert {Decimal("12345.67"), Decimal("0.00"), Decimal("1000.00")} <= amounts_in_text(t)


def test_phones_in_text():
    assert phones_in_text("Телефон: +7 (912) 345-67-89, карта") == {"9123456789"}
