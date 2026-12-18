import { concat, equal, randomBytes, sha256, u8, utf8 } from './bytes.js';
import * as cbor from './cbor.js';

export const TUNNEL_DOMAINS = ['cable.ua5v.com', 'cable.auth.com']; 
export const KIND_EID_KEY = 1;
export const KIND_TUNNEL_ID = 2;
export const KIND_PSK = 3;
export const MSG_SHUTDOWN = 0;
export const MSG_CTAP = 1;
export const MSG_UPDATE = 2;
export const PROLOGUE_QR = Uint8Array.of(0x01);

export class HybridError extends Error {
  // code: 'ble' | 'tunnel' | 'timeout' | 'protocol'
  constructor(code, message, key = null, args = []) {
    super(message);
    this.code = code;
    this.key = key;
    this.args = args;
  }
}

const subtle = () => globalThis.crypto.subtle;

export const withTimeout = (promise, ms, message, key = null) => {
  let t;
  const timer = new Promise((_, reject) => { t = setTimeout(() => reject(new HybridError('timeout', message, key)), ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
};

const le32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

export async function derive(secret, salt, kind, length) {
  const key = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt || new Uint8Array(0), info: le32(kind) }, key, length * 8);
  return new Uint8Array(bits);
}

const DIGITS = { 7: 17, 6: 15, 5: 13, 4: 10, 3: 8, 2: 5, 1: 3 };

export function encodeDigits(data) {
  let out = '';
  for (let i = 0; i < data.length; i += 7) {
    const chunk = data.subarray(i, i + 7);
    let v = 0n;
    for (let j = chunk.length - 1; j >= 0; j--) v = (v << 8n) | BigInt(chunk[j]);
    out += v.toString().padStart(DIGITS[chunk.length], '0');
  }
  return out;
}

export function decodeDigits(s) {
  const rev = Object.fromEntries(Object.entries(DIGITS).map(([k, v]) => [v, Number(k)]));
  const parts = [];
  for (let i = 0; i < s.length; i += 17) {
    const part = s.slice(i, i + 17);
    const n = rev[part.length];
    if (!n || !/^\d+$/.test(part)) throw new Error('invalid digits');
    let v = BigInt(part);
    const b = new Uint8Array(n);
    for (let j = 0; j < n; j++) { b[j] = Number(v & 0xffn); v >>= 8n; }
    parts.push(b);
  }
  return concat(...parts);
}

export function qrUrl(op, identityPubCompressed, secret, now = Date.now()) {
  const payload = new Map([
    [0, identityPubCompressed],
    [1, secret],
    [2, TUNNEL_DOMAINS.length],
    [3, Math.floor(now / 1000)],
    [4, false], 
    [5, op === 'create' ? 'mc' : 'ga'],
  ]);
  return 'FIDO:/' + encodeDigits(cbor.encode(payload));
}

async function hmacSha256(key, data) {
  const k = await subtle().importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', k, data));
}

async function aesDecryptBlock(keyBytes, block) {
  const key = await subtle().importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt', 'decrypt']);
  const pad = new Uint8Array(16).fill(16);
  const c2 = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: block }, key, pad)).subarray(0, 16);
  return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, key, concat(block, c2)));
}

export async function decryptAdvert(eidKey, advert) {
  if (!(advert instanceof Uint8Array) || advert.length !== 20) return null;
  const ct = advert.subarray(0, 16);
  const tag = advert.subarray(16);
  const mac = (await hmacSha256(eidKey.subarray(32, 64), ct)).subarray(0, 4);
  if (!equal(mac, tag)) return null;
  const plain = await aesDecryptBlock(eidKey.subarray(0, 32), ct);
  if (plain[0] !== 0) return null; 
  return plain;
}

export async function tunnelDomain(id) {
  if (id < 256) {
    if (id >= TUNNEL_DOMAINS.length) throw new HybridError('tunnel', `unknown tunnel server (id ${id})`);
    return TUNNEL_DOMAINS[id];
  }
  const input = concat(utf8('caBLEv2 tunnel server domain'), Uint8Array.of(id & 0xff, id >> 8, 0));
  const digest = await sha256(input);
  let v = new DataView(digest.buffer).getBigUint64(0, true);
  const tlds = ['.com', '.org', '.net', '.info'];
  const tld = tlds[Number(v & 3n)];
  v >>= 2n;
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let name = 'cable.';
  while (v !== 0n) { name += alphabet[Number(v & 31n)]; v >>= 5n; }
  return name + tld;
}

export async function generateIdentity() {
  return subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function rawPublic(keyPair) {
  return new Uint8Array(await subtle().exportKey('raw', keyPair.publicKey));
}

export const compressPoint = (raw) => concat(Uint8Array.of(2 + (raw[64] & 1)), raw.subarray(1, 33));

export async function importPublic(raw) {
  return subtle().importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

export async function ecdh(privateKey, publicKey) {
  return new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
}

export async function noiseHkdf(ck, ikm, n) {
  const tk = await hmacSha256(ck, ikm);
  const o1 = await hmacSha256(tk, Uint8Array.of(1));
  const o2 = await hmacSha256(tk, concat(o1, Uint8Array.of(2)));
  if (n === 2) return [o1, o2];
  return [o1, o2, await hmacSha256(tk, concat(o2, Uint8Array.of(3)))];
}

export const nonce = (n) => { const b = new Uint8Array(12); new DataView(b.buffer).setBigUint64(4, BigInt(n)); return b; };

async function gcm(op, key, n, data, ad) {
  const k = await subtle().importKey('raw', key, 'AES-GCM', false, [op]);
  const params = { name: 'AES-GCM', iv: nonce(n), additionalData: ad };
  return new Uint8Array(await subtle()[op](params, k, data));
}

export class SymmetricState {
  constructor() {
    const name = utf8('Noise_KNpsk0_P256_AESGCM_SHA256');
    this.h = new Uint8Array(32);
    this.h.set(name);
    this.ck = this.h.slice();
    this.k = null;
    this.n = 0;
  }

  async mixHash(d) { this.h = await sha256(concat(this.h, d)); }

  async mixKey(ikm) { [this.ck, this.k] = await noiseHkdf(this.ck, ikm, 2); this.n = 0; }

  async mixKeyAndHash(ikm) {
    let th;
    [this.ck, th, this.k] = await noiseHkdf(this.ck, ikm, 3);
    await this.mixHash(th);
    this.n = 0;
  }

  async encryptAndHash(pt) {
    const ct = await gcm('encrypt', this.k, this.n++, pt, this.h);
    await this.mixHash(ct);
    return ct;
  }

  async decryptAndHash(ct) {
    const pt = await gcm('decrypt', this.k, this.n++, ct, this.h);
    await this.mixHash(ct);
    return pt;
  }

  split() { return noiseHkdf(this.ck, new Uint8Array(0), 2); }
}

export const pad = (msg) => {
  const padded = Math.ceil((msg.length + 1) / 32) * 32;
  const extra = padded - msg.length;
  const out = new Uint8Array(padded);
  out.set(msg);
  out[padded - 1] = extra - 1;
  return out;
};

export const unpad = (p) => {
  if (!p.length || p[p.length - 1] + 1 > p.length) throw new HybridError('protocol', 'invalid padding');
  return p.subarray(0, p.length - (p[p.length - 1] + 1));
};

export class Transport {
  constructor(sendKey, recvKey) { this.sk = sendKey; this.rk = recvKey; this.sn = 0; this.rn = 0; }

  encrypt(msg) { return gcm('encrypt', this.sk, this.sn++, pad(msg), new Uint8Array(0)); }

  async decrypt(ct) { return unpad(await gcm('decrypt', this.rk, this.rn++, ct, new Uint8Array(0))); }
}


export async function noiseInitiate(identity, identityRaw, psk) {
  const s = new SymmetricState();
  await s.mixHash(PROLOGUE_QR);
  await s.mixHash(identityRaw);
  await s.mixKeyAndHash(psk); 
  const e = await generateIdentity();
  const ePub = await rawPublic(e);
  await s.mixHash(ePub);
  await s.mixKey(ePub);
  const msg1 = concat(ePub, await s.encryptAndHash(new Uint8Array(0)));

  const finish = async (msg2) => {
    if (msg2.length < 65 + 16) throw new HybridError('protocol', 'handshake response too short');
    const reBytes = msg2.subarray(0, 65);
    await s.mixHash(reBytes);
    await s.mixKey(reBytes);
    const re = await importPublic(reBytes);
    await s.mixKey(await ecdh(e.privateKey, re));
    await s.mixKey(await ecdh(identity.privateKey, re));
    const payload = await s.decryptAndHash(msg2.subarray(65));
    if (payload.length) throw new HybridError('protocol', 'unexpected handshake payload');
    const [k1, k2] = await s.split(); 
    return new Transport(k1, k2);
  };
  return { msg1, finish };
}

export async function hybridCtap({ request, op, onQr, onState, timeoutMs, scan, connect, now }) {
  const identity = await generateIdentity();
  const identityRaw = await rawPublic(identity);
  const secret = randomBytes(16);
  const eidKey = await derive(secret, null, KIND_EID_KEY, 64);
  const tunnelId = await derive(secret, null, KIND_TUNNEL_ID, 16);

  onQr(qrUrl(op, compressPoint(identityRaw), secret, now));
  onState('waiting_phone');
  const eid = await withTimeout(scan(eidKey), timeoutMs, 'Timed out: the phone was not detected.', 'errPhoneNotDetected');
  const routingId = eid.subarray(11, 14);
  const domainId = eid[14] | (eid[15] << 8);
  const domain = await tunnelDomain(domainId);

  const ws = await connect(domain, routingId, tunnelId);
  try {
    const { msg1, finish } = await noiseInitiate(identity, identityRaw, await derive(secret, eid, KIND_PSK, 32));
    await ws.send(msg1);
    const tr = await finish(u8(await withTimeout(ws.recv(), 30000, 'The phone did not answer the handshake.', 'errHandshakeTimeout')));
    onState('phone_connected');

    await tr.decrypt(u8(await withTimeout(ws.recv(), 30000, 'The phone did not finish connecting.', 'errConnectTimeout')));

    await ws.send(await tr.encrypt(concat(Uint8Array.of(MSG_CTAP), request)));
    onState('waiting_user');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const raw = await withTimeout(ws.recv(), Math.max(deadline - Date.now(), 1), 'Timed out: no confirmation from the phone.', 'errConfirmTimeout');
      const plain = await tr.decrypt(u8(raw));
      if (!plain.length) continue;
      if (plain[0] === MSG_CTAP) {
        try { await ws.send(await tr.encrypt(Uint8Array.of(MSG_SHUTDOWN))); } catch (_) {  }
        return plain.slice(1);
      }
      if (plain[0] === MSG_SHUTDOWN) throw new HybridError('tunnel', 'The phone closed the connection.', 'errPhoneClosed');
    }
  } finally {
    try { ws.close(); } catch (_) {  }
  }
}
