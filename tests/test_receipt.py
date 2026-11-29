from decimal import Decimal

from steward_bot.receipt import Expected, check_text, extract_text, find_sbp_operation_id

from .pdfgen import make_image_only_pdf, receipt

EXP = Expected(
    amount=Decimal("1000.00"),
    phone10="9123456789",
    bank_names=["Сбербанк", "Сбер", "СберБанк Онлайн"],
    payee_name="ИП Иванов Иван Иванович",
)


def test_matching_receipt():
    text = extract_text(receipt())
    r = check_text(text, EXP)
    assert r.ok, r.problems
    assert r.sbp_operation_id == "A53331208573450B0000020011700501"


def test_amount_formats():
    for a in ["1000.00", "1000 ₽", "1 000,00 ₽"]:
        assert check_text(extract_text(receipt(amount=a)), EXP).amount


def test_wrong_payee():
    r = check_text(extract_text(receipt(payee="Петров Пётр П.")), EXP)
    assert r.readable and not r.payee and not r.ok


def test_wrong_amount_phone_bank():
    r = check_text(extract_text(receipt(amount="999,00 ₽", phone="+7 900 000-00-00", bank="ВТБ")), EXP)
    assert not r.amount and not r.phone and not r.bank
    assert len(r.problems) == 3


def test_no_text_layer():
    r = check_text(extract_text(make_image_only_pdf()), EXP)
    assert not r.readable and not r.ok


def test_tolerance():
    exp = Expected(**{**EXP.__dict__, "tolerance": Decimal("1")})
    assert check_text(extract_text(receipt(amount="999,50 ₽")), exp).amount


def test_sbp_id_absent():
    assert find_sbp_operation_id("нет идентификатора") is None
