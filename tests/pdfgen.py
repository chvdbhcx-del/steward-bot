import io

from reportlab.lib.pagesizes import A6
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

pdfmetrics.registerFont(TTFont("DejaVu", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))


def make_pdf(lines: list[str]) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A6)
    c.setFont("DejaVu", 8)
    y = 380
    for line in lines:
        c.drawString(10, y, line)
        y -= 14
    c.save()
    return buf.getvalue()


def make_image_only_pdf() -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A6)
    c.rect(10, 10, 100, 100, fill=1)
    c.save()
    return buf.getvalue()


def receipt(amount="1 000,00 ₽", phone="+7 (912) 345-67-89", bank="СберБанк Онлайн",
            payee="ИП Иванов Иван Иванович", op="A53331208573450B0000020011700501"):
    return make_pdf([
        "Перевод по СБП",
        "Чек по операции 29.11.2026 14:05",
        f"Сумма перевода {amount}",
        f"Получатель {payee}",
        f"Телефон получателя {phone}",
        f"Банк получателя {bank}",
        f"Идентификатор операции в СБП {op}",
        "Статус Успешно",
    ])
