import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { createHash, randomBytes as rb } from 'node:crypto';
import { inflate } from '../tgcloud/lib/inflate.js';
import { sha256 } from '../tgcloud/lib/sha256.js';
import { extractText } from '../tgcloud/lib/pdf.js';
import { checkPdf, hasAmount, hasPhone } from '../tgcloud/lib/receipt.js';
import { parseAmount, phone10 } from '../tgcloud/lib/normalize.js';
import { fixture } from './helpers.js';

test('inflate совпадает с zlib', () => {
  for (const level of [0, 1, 6, 9]) {
    const src = Buffer.from('Перевод по СБП '.repeat(3000) + Math.random());
    assert.ok(Buffer.from(inflate(deflateSync(src, { level }))).equals(src));
  }
  const r = rb(50000);
  assert.ok(Buffer.from(inflate(deflateSync(r))).equals(r));
});

test('sha256 совпадает с node:crypto', () => {
  for (const n of [0, 55, 56, 64, 5000]) {
    const b = rb(n);
    assert.equal(sha256(b), createHash('sha256').update(b).digest('hex'));
  }
});

test('нормализация', () => {
  for (const p of ['+7 912 345-67-89', '89123456789', '8 (912) 345 67 89', '9123456789']) assert.equal(phone10(p), '9123456789');
  assert.equal(phone10('+7 812 345-67-89'), null);
  assert.equal(parseAmount('1 000,00'), 100000);
  assert.equal(parseAmount('1000.5'), 100050);
  assert.equal(parseAmount('1000 ₽'), 100000);
  assert.equal(parseAmount('abc'), null);
  assert.ok(hasAmount('Сумма 12 345,67 ₽', 1234567));
  assert.ok(!hasAmount('Сумма 112 345,67 ₽', 1234567));
  assert.ok(hasPhone('Телефон +7 (912) 345-67-89', '9123456789'));
});

const SBER = { amount: 100000, phone10: '9123456789', bankNames: ['Сбербанк', 'Сбер', 'СберБанк Онлайн'], payeeName: 'ИП Иванов Иван Иванович' };
const TBANK = { amount: 1234567, phone10: '9123456789', bankNames: ['Т-Банк', 'Тинькофф'], payeeName: 'ИП Иванов Иван Иванович' };

test('чек из ReportLab (простой шрифт + ToUnicode, ASCII85+Flate)', () => {
  const r = checkPdf(fixture('ok_sber_1000.pdf'), SBER);
  assert.ok(r.ok, r.problems.join(';'));
  assert.equal(r.sbpOperationId, 'A53331208573450B0000020011700501');
});

test('чек из Chrome (Type0/Identity-H) и LibreOffice', () => {
  for (const f of ['chrome_tbank_12345_67.pdf', 'libreoffice_tbank_12345_67.pdf']) {
    const r = checkPdf(fixture(f), TBANK);
    assert.ok(r.ok, `${f}: ${r.problems.join(';')}`);
  }
});

test('несовпадения и PDF без текста', () => {
  assert.deepEqual(checkPdf(fixture('wrong_amount.pdf'), SBER).problems, ['сумма не найдена']);
  const p = checkPdf(fixture('wrong_payee.pdf'), SBER);
  assert.ok(p.readable && !p.payee && !p.ok);
  const img = checkPdf(fixture('image_only.pdf'), SBER);
  assert.ok(!img.readable && !img.ok);
  assert.equal(extractText(new Uint8Array([1, 2, 3])), '');
});

test('получатель: только юрлицо или ИП с верным ИНН', async () => {
  const { innValid, payeeKind } = await import('../tgcloud/lib/normalize.js');
  assert.ok(innValid('7707083893'));
  assert.ok(innValid('770000000082'));
  assert.ok(!innValid('7707083890'));
  assert.equal(payeeKind('ПАО Сбербанк', '7707083893').kind, 'ЮЛ');
  assert.equal(payeeKind('ООО «Альфа»', '7700000009').kind, 'ЮЛ');
  assert.equal(payeeKind('ИП Иванов Иван Иванович', '770000000082').kind, 'ИП');
  assert.ok(payeeKind('Иванов Иван Иванович', '770000000082').error);
  assert.ok(payeeKind('ИП Иванов', '7700000009').error);
  assert.ok(payeeKind('ООО Ромашка', '770000000082').error);
});
