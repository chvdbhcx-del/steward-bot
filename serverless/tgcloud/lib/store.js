// Тонкие обёртки над сырым SQL платформы (db.run / db.all / db.get).
import { db } from 'sdk';

export const now = () => Math.floor(Date.now() / 1000);

export const q = {
  all: (sql, p) => db.all(sql, p || {}),
  get: (sql, p) => db.get(sql, p || {}),
  run: (sql, p) => db.run(sql, p || {}),
};

/** INSERT с возвратом id. */
export async function insert(tableName, row) {
  const keys = Object.keys(row);
  const params = Object.fromEntries(keys.map((k) => [`:${k}`, row[k]]));
  const r = await db.run(
    `INSERT INTO ${tableName} (${keys.join(', ')}) VALUES (${keys.map((k) => `:${k}`).join(', ')}) RETURNING id`,
    params,
  );
  return r.rows?.[0]?.id ?? r.lastInsertRowid;
}

export async function update(tableName, id, fields) {
  const keys = Object.keys(fields);
  const params = Object.fromEntries(keys.map((k) => [`:${k}`, fields[k]]));
  params[':__id'] = id;
  return db.run(`UPDATE ${tableName} SET ${keys.map((k) => `${k} = :${k}`).join(', ')} WHERE id = :__id`, params);
}

export const byId = (tableName, id) => db.get(`SELECT * FROM ${tableName} WHERE id = :id`, { ':id': id });

export async function audit(actor, action, entity = null, entityId = null, data = {}) {
  await insert('audit_log', { at: now(), actor, action, entity, entity_id: entityId, data: JSON.stringify(data) });
}
