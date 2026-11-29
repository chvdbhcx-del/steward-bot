// Подмена sdk/db для локальных тестов: DSL схемы → DDL, сырые запросы → node:sqlite.
import { DatabaseSync } from 'node:sqlite';

class Col {
  constructor(name, type) { this.name = name; this.type = type; this.mods = []; }
  primaryKey(o) { this.mods.push(o?.autoIncrement ? 'PRIMARY KEY AUTOINCREMENT' : 'PRIMARY KEY'); return this; }
  notNull() { this.mods.push('NOT NULL'); return this; }
  unique() { this.mods.push('UNIQUE'); return this; }
  default(v) { this.mods.push(`DEFAULT ${typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : v}`); return this; }
  references() { throw new Error('foreign keys are not supported'); }
  ddl() { return [this.name, this.type, ...this.mods].join(' '); }
}
export const integer = (n) => new Col(n, 'INTEGER');
export const text = (n) => new Col(n, 'TEXT');
export const real = (n) => new Col(n, 'REAL');
const idx = (unique) => (name) => ({ on: (...cols) => ({ name, unique, cols }) });
export const index = idx(false);
export const uniqueIndex = idx(true);
export function table(name, cols, extra) {
  const t = { __table: name, cols: Object.values(cols), extras: [] };
  if (extra) {
    const refs = Object.fromEntries(Object.entries(cols).map(([k, c]) => [k, c]));
    t.extras = Object.values(extra(refs));
  }
  return t;
}

export function ddl(schema) {
  const out = [];
  for (const t of Object.values(schema)) {
    if (!t?.__table) continue;
    out.push(`CREATE TABLE ${t.__table} (${t.cols.map((c) => c.ddl()).join(', ')})`);
    for (const e of t.extras) out.push(`CREATE ${e.unique ? 'UNIQUE ' : ''}INDEX ${e.name} ON ${t.__table} (${e.cols.map((c) => c.name).join(', ')})`);
  }
  return out;
}

let conn = null;
export function resetDb(schema) {
  conn = new DatabaseSync(':memory:');
  for (const s of ddl(schema)) conn.exec(s);
}

const bind = (params) => {
  const o = {};
  for (const [k, v] of Object.entries(params || {})) o[k] = typeof v === 'boolean' ? Number(v) : v === undefined ? null : v;
  return o;
};
const plain = (r) => (r ? { ...r } : null);

export const db = {
  async run(q, p) {
    const st = conn.prepare(q);
    if (/\breturning\b/i.test(q)) {
      const rows = st.all(bind(p)).map(plain);
      return { rowsAffected: rows.length, lastInsertRowid: rows[0]?.id ?? 0, rows };
    }
    const r = st.run(bind(p));
    return { rowsAffected: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid), rows: [] };
  },
  async all(q, p) { return conn.prepare(q).all(bind(p)).map(plain); },
  async get(q, p) { return plain(conn.prepare(q).get(bind(p))); },
};
export default db;
