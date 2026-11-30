// Встроенный справочник банков. Меню «Банки» не нужно: список зашит в код,
// команда выбирает банк счёта кнопкой, клиент пишет банк в заявке
// («15000\nСбер») — бот узнаёт его по названию или синониму.
import { q, insert } from './store.js';
import { normName } from './normalize.js';

export const BANKS = [
  ['Сбербанк', ['Сбер', 'Сбер Банк', 'СберБанк Онлайн', 'Sber', 'Sberbank']],
  ['Т-Банк', ['Т Банк', 'ТБанк', 'Тинькофф', 'Тинькоф', 'Тиньков', 'Tinkoff', 'T-Bank', 'Tbank']],
  ['Альфа-Банк', ['Альфа', 'Альфа Банк', 'Альфабанк', 'Alfa', 'Alfa-Bank']],
  ['ВТБ', ['ВТБ Банк', 'VTB', 'Открытие']],
  ['Газпромбанк', ['ГПБ', 'Газпром', 'Gazprombank']],
  ['Райффайзенбанк', ['Райффайзен', 'Райф', 'Raiffeisen']],
  ['Озон Банк', ['Озон', 'Ozon', 'Ozon Bank']],
  ['Яндекс Банк', ['Яндекс', 'Yandex']],
  ['Совкомбанк', ['Совком', 'Халва', 'Sovcombank']],
  ['Промсвязьбанк', ['ПСБ', 'PSB']],
  ['Почта Банк', ['Почта', 'Pochta']],
  ['Росбанк', ['Rosbank']],
  ['МТС Банк', ['МТС', 'MTS']],
  ['Россельхозбанк', ['РСХБ', 'Россельхоз']],
  ['Хоум Банк', ['Хоум', 'Хоум Кредит', 'Home Credit', 'Home Bank']],
  ['МКБ', ['Московский кредитный банк', 'Московский Кредитный', 'MKB']],
  ['Уралсиб', ['Банк Уралсиб', 'Uralsib']],
  ['Ак Барс', ['Ак Барс Банк', 'Акбарс', 'Ak Bars']],
  ['Русский Стандарт', ['Банк Русский Стандарт', 'Russian Standard']],
  ['ОТП Банк', ['ОТП', 'OTP']],
  ['Ренессанс Банк', ['Ренессанс', 'Ренессанс Кредит']],
  ['УБРиР', ['Уральский банк реконструкции и развития']],
  ['Банк Санкт-Петербург', ['БСПБ', 'Санкт-Петербург']],
  ['Кредит Европа Банк', ['Кредит Европа']],
  ['Ситибанк', ['Сити', 'Citibank']],
];

let ready = false;

/**
 * Записать встроенные банки в таблицу banks (на неё ссылаются счета).
 * Недостающие добавляются, синонимы дополняются. Один раз на процесс.
 */
export async function ensureBanks() {
  if (ready) return;
  const rows = await q.all('SELECT * FROM banks');
  const byName = new Map(rows.map((r) => [normName(r.name), r]));
  for (const [name, syn] of BANKS) {
    const r = byName.get(normName(name));
    if (!r) { await insert('banks', { name, synonyms: JSON.stringify(syn) }); continue; }
    const have = JSON.parse(r.synonyms || '[]');
    const merged = [...new Set([...have, ...syn])];
    if (merged.length !== have.length) await q.run('UPDATE banks SET synonyms = :s WHERE id = :id', { ':s': JSON.stringify(merged), ':id': r.id });
  }
  ready = true;
}

/** Сбросить флаг (для тестов, где база пересоздаётся). */
export const resetBanksCache = () => { ready = false; };

const order = new Map(BANKS.map(([n], i) => [normName(n), i]));
/** Все банки: сначала встроенные в порядке популярности, потом прочие. */
export async function allBanks() {
  await ensureBanks();
  const rows = await q.all('SELECT * FROM banks');
  const rank = (r) => order.get(normName(r.name)) ?? 1000;
  return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'ru'));
}
