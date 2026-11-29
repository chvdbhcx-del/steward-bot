// Настройки бота. В Telegram Serverless нет переменных окружения для кода,
// поэтому они здесь. Telegram ID — не секрет, но список держите актуальным.

// Telegram ID сотрудников сети (админка)
export const ADMIN_IDS = [
  // 123456789,
];

// Сколько секунд заявка ждёт в чате одного обменника
export const OFFER_TIMEOUT_SEC = 180;
// Через сколько минут после выдачи реквизитов заявка без чека просрочена
export const RECEIPT_TIMEOUT_MIN = 30;
// Допуск по сумме в чеке, копеек (0 = точное совпадение)
export const AMOUNT_TOLERANCE_KOP = 0;
// Максимальный размер PDF-чека (getFileContent читает до 20 МБ)
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

export const isAdmin = (id) => ADMIN_IDS.includes(Number(id));
