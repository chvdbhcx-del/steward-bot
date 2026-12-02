import { readFileSync } from 'node:fs';
import * as schema from '../tgcloud/schema.js';
import { resetDb, db } from './fake-sdk/db.js';
import { calls, files } from './fake-sdk/index.js';
import { resetBanksCache } from '../tgcloud/lib/banks.js';
import { resetProjectsCache, ensureProjects } from '../tgcloud/lib/services.js';

export const fixture = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

export async function freshWorld() {
  resetDb(schema);
  resetBanksCache();
  resetProjectsCache();
  calls.length = 0;
  files.clear();
  const ins = async (sql, p) => (await db.run(sql + ' RETURNING id', p)).rows[0].id;
  const t = Math.floor(Date.now() / 1000);
  const sber = await ins("INSERT INTO banks (name, synonyms) VALUES ('Сбербанк', :s)", { ':s': JSON.stringify(['Сбер', 'СберБанк Онлайн']) });
  const tbank = await ins("INSERT INTO banks (name, synonyms) VALUES ('Т-Банк', :s)", { ':s': JSON.stringify(['Тинькофф']) });
  const ex1 = await ins("INSERT INTO exchangers (name, chat_id, priority, rate, active, created_at) VALUES ('Alpha', -1001, 1, '95.50', 1, :t)", { ':t': t });
  const ex2 = await ins("INSERT INTO exchangers (name, chat_id, priority, rate, active, created_at) VALUES ('Beta', -1002, 2, '96.00', 1, :t)", { ':t': t });
  const p1 = await ins("INSERT INTO payees (exchanger_id, receipt_name, inn, active) VALUES (:e, 'ИП Иванов Иван Иванович', '770000000082', 1)", { ':e': ex1 });
  const p2 = await ins("INSERT INTO payees (exchanger_id, receipt_name, inn, active) VALUES (:e, 'ООО Бета', '7700000009', 1)", { ':e': ex2 });
  const a1 = await ins("INSERT INTO accounts (payee_id, phone10, bank_id, status, updated_at) VALUES (:p, '9123456789', :b, 'active', :t)", { ':p': p1, ':b': sber, ':t': t });
  const a2 = await ins("INSERT INTO accounts (payee_id, phone10, bank_id, status, updated_at) VALUES (:p, '9001112233', :b, 'active', :t)", { ':p': p2, ':b': tbank, ':t': t });
  await db.run("INSERT INTO team_members (exchanger_id, tg_id, role) VALUES (:e, 11, 'support'), (:e, 10, 'lead'), (:e2, 21, 'support')", { ':e': ex1, ':e2': ex2 });
  // Начальный перечень проектов; тестовый клиент уже выбрал первый (DEP MIDL)
  await ensureProjects();
  const projects = Object.fromEntries((await db.all('SELECT id, name FROM projects')).map((r) => [r.name, r.id]));
  const client = await ins("INSERT INTO clients (tg_id, name, kind, active, project_id) VALUES (500, 'Клиент', 'own', 1, :p)", { ':p': projects['DEP MIDL'] });
  return { sber, tbank, ex1, ex2, p1, p2, a1, a2, client, projects };
}

export { calls, files, db };
export const sent = (pred) => calls.filter(pred);
