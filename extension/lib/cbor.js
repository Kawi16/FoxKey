import { concat, utf8 } from './bytes.js';

const head = (major, n) => {
  const m = major << 5;
  if (typeof n === 'bigint') {
    if (n < 24n) return Uint8Array.of(m | Number(n));
    if (n < 0x100000000n) return head(major, Number(n));
    const b = new Uint8Array(9);
    b[0] = m | 27;
    new DataView(b.buffer).setBigUint64(1, n);
    return b;
  }
  if (n < 24) return Uint8Array.of(m | n);
  if (n < 0x100) return Uint8Array.of(m | 24, n);
  if (n < 0x10000) return Uint8Array.of(m | 25, n >> 8, n & 0xff);
  if (n < 0x100000000) {
    const b = new Uint8Array(5);
    b[0] = m | 26;
    new DataView(b.buffer).setUint32(1, n);
    return b;
  }
  return head(major, BigInt(n));
};

const cmpKeys = (a, b) => {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

export function encode(v) {
  if (v === null || v === undefined) return Uint8Array.of(0xf6);
  if (v === false) return Uint8Array.of(0xf4);
  if (v === true) return Uint8Array.of(0xf5);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new TypeError('CBOR: only integers are supported');
    return v >= 0 ? head(0, v) : head(1, -1 - v);
  }
  if (typeof v === 'bigint') return v >= 0n ? head(0, v) : head(1, -1n - v);
  if (typeof v === 'string') { const b = utf8(v); return concat(head(3, b.length), b); }
  if (v instanceof Uint8Array) return concat(head(2, v.length), v);
  if (v instanceof ArrayBuffer) return encode(new Uint8Array(v));
  if (Array.isArray(v)) return concat(head(4, v.length), ...v.map(encode));
  const entries = v instanceof Map
    ? [...v.entries()]
    : Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [/^-?\d+$/.test(k) ? Number(k) : k, x]);
  const enc = entries.map(([k, x]) => [encode(k), encode(x)]).sort((a, b) => cmpKeys(a[0], b[0]));
  return concat(head(5, enc.length), ...enc.flat());
}

export function decode(bytes, { allowTrailing = false } = {}) {
  const d = new Decoder(bytes);
  const v = d.item(0);
  if (!allowTrailing && d.off !== bytes.length) throw new Error('CBOR: trailing bytes');
  return allowTrailing ? { value: v, length: d.off } : v;
}

class Decoder {
  constructor(bytes) {
    this.b = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.off = 0;
  }

  need(n) { if (this.off + n > this.b.length) throw new Error('CBOR: truncated data'); }

  arg(info) {
    if (info < 24) return info;
    const sizes = { 24: 1, 25: 2, 26: 4, 27: 8 };
    const n = sizes[info];
    if (!n) throw new Error('CBOR: indefinite or reserved length not supported');
    this.need(n);
    const o = this.off;
    this.off += n;
    if (n === 1) return this.dv.getUint8(o);
    if (n === 2) return this.dv.getUint16(o);
    if (n === 4) return this.dv.getUint32(o);
    const big = this.dv.getBigUint64(o);
    return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
  }

  item(depth) {
    if (depth > 32) throw new Error('CBOR: nesting too deep');
    this.need(1);
    const ib = this.b[this.off++];
    const major = ib >> 5;
    const info = ib & 31;
    switch (major) {
      case 0: return this.arg(info);
      case 1: { const n = this.arg(info); return typeof n === 'bigint' ? -1n - n : -1 - n; }
      case 2: case 3: {
        const n = this.arg(info);
        if (typeof n === 'bigint') throw new Error('CBOR: string too long');
        this.need(n);
        const s = this.b.slice(this.off, this.off + n);
        this.off += n;
        return major === 2 ? s : new TextDecoder('utf-8', { fatal: true }).decode(s);
      }
      case 4: {
        const n = this.arg(info);
        if (n > this.b.length) throw new Error('CBOR: array too long');
        const a = [];
        for (let i = 0; i < n; i++) a.push(this.item(depth + 1));
        return a;
      }
      case 5: {
        const n = this.arg(info);
        if (n > this.b.length) throw new Error('CBOR: map too long');
        const m = new Map();
        for (let i = 0; i < n; i++) { const k = this.item(depth + 1); m.set(k, this.item(depth + 1)); }
        return m;
      }
      case 6: this.arg(info); return this.item(depth + 1); 
      default:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 25) { this.need(2); this.off += 2; return NaN; } 
        if (info === 26) { this.need(4); const v = this.dv.getFloat32(this.off); this.off += 4; return v; }
        if (info === 27) { this.need(8); const v = this.dv.getFloat64(this.off); this.off += 8; return v; }
        if (info < 24) return info;
        throw new Error('CBOR: unsupported simple value');
    }
  }
}
