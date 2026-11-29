// Минимальное извлечение текста из PDF на чистом JS (без npm-пакетов).
// Поддерживает: FlateDecode, потоки объектов (ObjStm), ToUnicode CMap,
// шрифты Type0/Identity-H и простые шрифты, Form XObject. Этого хватает для
// чеков, которые банки формируют программно. Сканы без текстового слоя
// возвращают пустую строку.

import { inflate } from './inflate.js';

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

class Name { constructor(n) { this.name = n; } }
class Ref { constructor(n) { this.num = n; } }
class Op { constructor(o) { this.op = o; } }

function bytesToLatin1(b) {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return s;
}

class Lexer {
  constructor(buf, pos = 0) { this.b = buf; this.p = pos; }

  skipWs() {
    const b = this.b;
    for (;;) {
      while (this.p < b.length && WS.has(b[this.p])) this.p++;
      if (b[this.p] === 0x25) { while (this.p < b.length && b[this.p] !== 0x0a && b[this.p] !== 0x0d) this.p++; }
      else return;
    }
  }

  // Возвращает следующий токен; массивы и словари собираются в next()
  token() {
    this.skipWs();
    const b = this.b;
    if (this.p >= b.length) return undefined;
    const c = b[this.p];
    if (c === 0x2f) { // /Name
      let s = ''; this.p++;
      while (this.p < b.length && !WS.has(b[this.p]) && !DELIM.has(b[this.p])) {
        if (b[this.p] === 0x23) { s += String.fromCharCode(parseInt(String.fromCharCode(b[this.p + 1], b[this.p + 2]), 16)); this.p += 3; }
        else s += String.fromCharCode(b[this.p++]);
      }
      return new Name(s);
    }
    if (c === 0x28) return { str: this.literal() };
    if (c === 0x3c) {
      if (b[this.p + 1] === 0x3c) { this.p += 2; return '<<'; }
      this.p++; let hex = '';
      while (this.p < b.length && b[this.p] !== 0x3e) { const ch = b[this.p++]; if (!WS.has(ch)) hex += String.fromCharCode(ch); }
      this.p++;
      if (hex.length % 2) hex += '0';
      let s = ''; for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
      return { str: s };
    }
    if (c === 0x3e && b[this.p + 1] === 0x3e) { this.p += 2; return '>>'; }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) { this.p++; return String.fromCharCode(c); }
    let s = '';
    while (this.p < b.length && !WS.has(b[this.p]) && !DELIM.has(b[this.p])) s += String.fromCharCode(b[this.p++]);
    if (s === '') { this.p++; return this.token(); }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === 'null') return null;
    return new Op(s);
  }

  literal() {
    const b = this.b; this.p++;
    let depth = 1, s = '';
    while (this.p < b.length) {
      const c = b[this.p++];
      if (c === 0x5c) {
        const n = b[this.p++];
        const map = { 0x6e: '\n', 0x72: '\r', 0x74: '\t', 0x62: '\b', 0x66: '\f', 0x28: '(', 0x29: ')', 0x5c: '\\' };
        if (map[n] !== undefined) s += map[n];
        else if (n >= 0x30 && n <= 0x37) {
          let o = n - 0x30;
          for (let k = 0; k < 2 && b[this.p] >= 0x30 && b[this.p] <= 0x37; k++) o = o * 8 + (b[this.p++] - 0x30);
          s += String.fromCharCode(o & 0xff);
        } else if (n === 0x0d) { if (b[this.p] === 0x0a) this.p++; }
        else if (n !== 0x0a) s += String.fromCharCode(n);
      } else if (c === 0x28) { depth++; s += '('; }
      else if (c === 0x29) { if (--depth === 0) break; s += ')'; }
      else s += String.fromCharCode(c);
    }
    return s;
  }

  // Значение PDF-объекта (со сборкой массивов, словарей и ссылок "n g R")
  next() {
    const t = this.token();
    if (t === '[') {
      const arr = [];
      for (;;) { const save = this.p; const x = this.token(); if (x === ']' || x === undefined) break; this.p = save; arr.push(this.next()); }
      return arr;
    }
    if (t === '<<') {
      const d = {};
      for (;;) {
        const k = this.token();
        if (k === '>>' || k === undefined) break;
        if (k instanceof Name) d[k.name] = this.next();
      }
      return d;
    }
    if (typeof t === 'number' && Number.isInteger(t)) {
      const save = this.p;
      const g = this.token();
      if (typeof g === 'number') {
        const r = this.token();
        if (r instanceof Op && r.op === 'R') return new Ref(t);
      }
      this.p = save;
    }
    return t;
  }
}

class Doc {
  constructor(buf) {
    this.buf = buf;
    this.objs = new Map(); // num -> { value, stream?: Uint8Array }
    this.scan();
  }

  resolve(v) {
    let guard = 0;
    while (v instanceof Ref && guard++ < 32) { const o = this.objs.get(v.num); v = o ? o.value : null; }
    return v;
  }

  obj(v) { return v instanceof Ref ? this.objs.get(v.num) : null; }

  scan() {
    const text = bytesToLatin1(this.buf);
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    const streamsToExpand = [];
    while ((m = re.exec(text))) {
      const num = Number(m[1]);
      const lx = new Lexer(this.buf, m.index + m[0].length);
      let value;
      try { value = lx.next(); } catch { continue; }
      const entry = { value };
      lx.skipWs();
      if (text.startsWith('stream', lx.p)) {
        let s = lx.p + 6;
        if (this.buf[s] === 0x0d) s++;
        if (this.buf[s] === 0x0a) s++;
        let len = typeof value?.Length === 'number' ? value.Length : -1;
        let e = len >= 0 ? s + len : -1;
        if (e < 0 || !text.startsWith('endstream', skipWsIdx(text, e))) e = text.indexOf('endstream', s);
        entry.raw = this.buf.subarray(s, e);
        re.lastIndex = e;
        if (value?.Type instanceof Name && value.Type.name === 'ObjStm') streamsToExpand.push(entry);
      }
      if (!this.objs.has(num) || entry.value !== undefined) this.objs.set(num, entry);
    }
    for (const st of streamsToExpand) {
      try {
        const data = this.decode(st);
        const lx = new Lexer(data);
        const n = st.value.N, first = st.value.First;
        const pairs = [];
        for (let i = 0; i < n; i++) pairs.push([lx.next(), lx.next()]);
        for (const [num, off] of pairs) {
          if (this.objs.has(num)) continue;
          const l2 = new Lexer(data, first + off);
          this.objs.set(num, { value: l2.next() });
        }
      } catch { /* повреждённый поток пропускаем */ }
    }
  }

  decode(entry) {
    if (!entry?.raw) return new Uint8Array(0);
    if (entry.decoded) return entry.decoded;
    let data = entry.raw;
    let filters = this.resolve(entry.value?.Filter);
    if (filters && !Array.isArray(filters)) filters = [filters];
    for (const f of filters || []) {
      const name = this.resolve(f)?.name;
      if (name === 'FlateDecode' || name === 'Fl') data = inflate(data);
      else if (name === 'ASCII85Decode' || name === 'A85') data = ascii85(data);
      else if (name === 'ASCIIHexDecode' || name === 'AHx') data = asciiHex(data);
      else return new Uint8Array(0); // другие фильтры для текста не нужны
    }
    entry.decoded = data;
    return data;
  }

  pages() {
    const out = [];
    for (const [, o] of this.objs) {
      const t = o.value?.Type;
      if (t instanceof Name && t.name === 'Page') out.push(o.value);
    }
    return out;
  }

  inherited(page, key) {
    let p = page, guard = 0;
    while (p && guard++ < 32) {
      if (p[key] !== undefined) return this.resolve(p[key]);
      p = this.resolve(p.Parent);
    }
    return undefined;
  }
}

function ascii85(src) {
  const out = [];
  let group = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === 0x7e) break; // ~>
    if (WS.has(c)) continue;
    if (c === 0x7a && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    group.push(c - 33);
    if (group.length === 5) {
      let v = 0; for (const g of group) v = v * 85 + g;
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
      group = [];
    }
  }
  if (group.length) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0; for (const g of group) v = v * 85 + g;
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...bytes.slice(0, n - 1));
  }
  return new Uint8Array(out);
}

function asciiHex(src) {
  const s = bytesToLatin1(src).replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(Math.ceil(s.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt((s.substr(i * 2, 2) + '0').slice(0, 2), 16);
  return out;
}

function skipWsIdx(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

// ---------- шрифты ----------

function parseCMap(data) {
  const lx = new Lexer(data);
  const map = new Map();
  let codeLen = 1;
  const toks = [];
  for (let t; (t = lx.token()) !== undefined;) toks.push(t);
  const utf16 = (s) => {
    let r = '';
    for (let i = 0; i + 1 < s.length; i += 2) r += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
    return r;
  };
  const code = (s) => { let v = 0; for (let i = 0; i < s.length; i++) v = v * 256 + s.charCodeAt(i); return v; };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!(t instanceof Op)) continue;
    if (t.op === 'begincodespacerange' && toks[i + 1]?.str !== undefined) codeLen = toks[i + 1].str.length;
    if (t.op === 'beginbfchar') {
      for (i++; i + 1 < toks.length && !(toks[i] instanceof Op); i += 2) {
        if (toks[i].str !== undefined && toks[i + 1].str !== undefined) map.set(code(toks[i].str), utf16(toks[i + 1].str));
      }
    }
    if (t.op === 'beginbfrange') {
      for (i++; i + 2 < toks.length && !(toks[i] instanceof Op);) {
        const lo = code(toks[i].str), hi = code(toks[i + 1].str);
        if (toks[i + 2] === '[') {
          let k = i + 3, c = lo;
          while (toks[k] !== ']' && k < toks.length) { map.set(c++, utf16(toks[k].str)); k++; }
          i = k + 1;
        } else {
          const base = utf16(toks[i + 2].str);
          const last = base.charCodeAt(base.length - 1);
          for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, base.slice(0, -1) + String.fromCharCode(last + (c - lo)));
          i += 3;
        }
      }
    }
  }
  return { map, codeLen };
}

// Windows-1251 для простых шрифтов без ToUnicode (встречается в старых генераторах)
const CP1251_HI = 'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ ЎўЈ¤Ґ¦§Ё©Є«¬­®Ї°±Ііґµ¶·ё№є»јЅѕїАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя';

function makeFont(doc, fontDict) {
  const f = doc.resolve(fontDict) || {};
  const tu = doc.obj(f.ToUnicode);
  const isType0 = f.Subtype instanceof Name && f.Subtype.name === 'Type0';
  let cmap = null;
  if (tu) { try { cmap = parseCMap(doc.decode(tu)); } catch { cmap = null; } }
  const codeLen = cmap ? cmap.codeLen : isType0 ? 2 : 1;
  const enc = doc.resolve(f.Encoding);
  const diffs = new Map();
  if (enc && Array.isArray(enc.Differences)) {
    let c = 0;
    for (const d of enc.Differences) { if (typeof d === 'number') c = d; else if (d instanceof Name) diffs.set(c++, d.name); }
  }
  return {
    decode(s) {
      let out = '';
      for (let i = 0; i + codeLen <= s.length; i += codeLen) {
        let c = 0; for (let k = 0; k < codeLen; k++) c = c * 256 + s.charCodeAt(i + k);
        if (cmap && cmap.map.has(c)) out += cmap.map.get(c);
        else if (codeLen === 1) out += c >= 0x80 && !diffs.has(c) ? CP1251_HI[c - 0x80] : String.fromCharCode(c);
      }
      return out;
    },
  };
}

// ---------- содержимое страниц ----------

function runContent(doc, data, resources, out, depth = 0) {
  if (depth > 8) return;
  const res = doc.resolve(resources) || {};
  const fonts = doc.resolve(res.Font) || {};
  const xobjs = doc.resolve(res.XObject) || {};
  const cache = new Map();
  let font = null;
  let lastY = null;
  const lx = new Lexer(data);
  const stack = [];
  const nl = () => { if (out.length && out[out.length - 1] !== '\n') out.push('\n'); };
  const sp = () => { if (out.length && !/[\s]$/.test(out[out.length - 1])) out.push(' '); };
  const show = (s) => { if (font) out.push(font.decode(s)); };

  for (;;) {
    const save = lx.p;
    const t = lx.token();
    if (t === undefined) break;
    if (t === '[' || t === '<<') { lx.p = save; stack.push(lx.next()); continue; }
    if (!(t instanceof Op)) { stack.push(t); continue; }
    const a = stack; 
    switch (t.op) {
      case 'Tf': {
        const name = a[a.length - 2]?.name;
        if (!cache.has(name)) cache.set(name, makeFont(doc, fonts[name]));
        font = cache.get(name);
        break;
      }
      case 'Tj': show(a[a.length - 1]?.str ?? ''); break;
      case "'": nl(); show(a[a.length - 1]?.str ?? ''); break;
      case '"': nl(); show(a[a.length - 1]?.str ?? ''); break;
      case 'TJ': {
        for (const el of a[a.length - 1] || []) {
          if (typeof el === 'number') { if (el < -180) sp(); }
          else if (el?.str !== undefined) show(el.str);
        }
        break;
      }
      case 'Td': case 'TD': {
        const ty = a[a.length - 1];
        if (typeof ty === 'number' && Math.abs(ty) > 0.5) nl(); else sp();
        if (typeof ty === 'number' && lastY !== null) lastY += ty;
        break;
      }
      case 'Tm': {
        const y = a[a.length - 1];
        if (lastY !== null && typeof y === 'number' && Math.abs(y - lastY) > 0.5) nl(); else sp();
        lastY = y;
        break;
      }
      case 'T*': nl(); break;
      case 'BT': lastY = lastY ?? null; break;
      case 'ET': sp(); break;
      case 'Do': {
        const name = a[a.length - 1]?.name;
        const xo = doc.obj(xobjs[name]);
        if (xo?.value?.Subtype?.name === 'Form') {
          nl();
          runContent(doc, doc.decode(xo), xo.value.Resources ?? res, out, depth + 1);
          nl();
        }
        break;
      }
      case 'BI': { // встроенное изображение: пропускаем до EI
        const txt = bytesToLatin1(data.subarray(lx.p, Math.min(data.length, lx.p + 1 << 20)));
        const k = txt.search(/\sEI\b/);
        lx.p += k < 0 ? txt.length : k + 3;
        break;
      }
      default: break;
    }
    stack.length = 0;
  }
}

export function extractText(bytes) {
  try {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (bytesToLatin1(buf.subarray(0, 1024)).indexOf('%PDF') < 0) return '';
    const doc = new Doc(buf);
    const pages = [];
    for (const page of doc.pages()) {
      const out = [];
      let contents = page.Contents;
      contents = Array.isArray(doc.resolve(contents)) && !(contents instanceof Ref) ? contents : contents instanceof Ref && Array.isArray(doc.resolve(contents)) ? doc.resolve(contents) : [contents];
      const parts = [];
      for (const c of contents) { const o = doc.obj(c); if (o) parts.push(doc.decode(o)); }
      const total = parts.reduce((n, p) => n + p.length + 1, 0);
      const joined = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { joined.set(p, off); off += p.length; joined[off++] = 0x0a; }
      runContent(doc, joined, doc.inherited(page, 'Resources'), out);
      pages.push(out.join(''));
    }
    return pages.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim();
  } catch (e) {
    return '';
  }
}
