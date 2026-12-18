import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, equal, randomBytes, utf8 } from '../extension/lib/bytes.js';
import * as cbor from '../extension/lib/cbor.js';
import * as hybrid from '../extension/lib/hybrid.js';

const subtle = globalThis.crypto.subtle;

test('hybrid: QR digit encoding round trip for every length', () => {
  for (let len = 0; len <= 50; len++) {
    const b = randomBytes(len);
    const s = hybrid.encodeDigits(b);
    assert.match(s, /^\d*$/);
    assert.deepEqual(hybrid.decodeDigits(s), b);
  }
  assert.equal(hybrid.encodeDigits(Uint8Array.of(1, 0, 0, 0, 0, 0, 0)), '00000000000000001');
  assert.throws(() => hybrid.decodeDigits('1234'));
  assert.throws(() => hybrid.decodeDigits('12a'));
});

test('hybrid: QR URL carries the expected CBOR payload', async () => {
  const id = await hybrid.generateIdentity();
  const pub = hybrid.compressPoint(await hybrid.rawPublic(id));
  const secret = randomBytes(16);
  const url = hybrid.qrUrl('create', pub, secret, 1_700_000_000_123);
  assert.ok(url.startsWith('FIDO:/'));
  const m = cbor.decode(hybrid.decodeDigits(url.slice(6)));
  assert.deepEqual(m.get(0), pub);
  assert.equal(m.get(0).length, 33);
  assert.deepEqual(m.get(1), secret);
  assert.equal(m.get(2), hybrid.TUNNEL_DOMAINS.length);
  assert.equal(m.get(3), 1_700_000_000);
  assert.equal(m.get(4), false);
  assert.equal(m.get(5), 'mc');
  assert.equal(cbor.decode(hybrid.decodeDigits(hybrid.qrUrl('get', pub, secret).slice(6))).get(5), 'ga');
});

test('hybrid: derive uses HKDF-SHA256 with a 32-bit little-endian info', async () => {
  const secret = randomBytes(16);
  const a = await hybrid.derive(secret, null, hybrid.KIND_EID_KEY, 64);
  const b = await hybrid.derive(secret, null, hybrid.KIND_PSK, 32);
  assert.equal(a.length, 64);
  assert.ok(!equal(a.subarray(0, 32), b));
  const key = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const want = new Uint8Array(await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: Uint8Array.of(3, 0, 0, 0) }, key, 256));
  assert.deepEqual(b, want);
});

async function makeAdvert(eidKey, plain) {
  const aes = await subtle.importKey('raw', eidKey.subarray(0, 32), 'AES-CBC', false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, aes, plain)).subarray(0, 16);
  const hk = await subtle.importKey('raw', eidKey.subarray(32, 64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const tag = new Uint8Array(await subtle.sign('HMAC', hk, ct)).subarray(0, 4);
  return concat(ct, tag);
}

test('hybrid: decryptAdvert decrypts a valid advert and drops the rest', async () => {
  const eidKey = await hybrid.derive(randomBytes(16), null, hybrid.KIND_EID_KEY, 64);
  const plain = concat(Uint8Array.of(0), randomBytes(10), Uint8Array.of(0, 0), randomBytes(3));
  const adv = await makeAdvert(eidKey, plain);
  assert.deepEqual(await hybrid.decryptAdvert(eidKey, adv), plain);

  const bad = adv.slice(); bad[19] ^= 1;
  assert.equal(await hybrid.decryptAdvert(eidKey, bad), null, 'wrong tag');
  assert.equal(await hybrid.decryptAdvert(eidKey, adv.subarray(0, 19)), null, 'wrong length');
  const other = await hybrid.derive(randomBytes(16), null, hybrid.KIND_EID_KEY, 64);
  assert.equal(await hybrid.decryptAdvert(other, adv), null, 'key from another QR code');
  const reserved = await makeAdvert(eidKey, concat(Uint8Array.of(1), plain.subarray(1)));
  assert.equal(await hybrid.decryptAdvert(eidKey, reserved), null, 'reserved first byte');
});

test('hybrid: tunnel domains', async () => {
  assert.equal(await hybrid.tunnelDomain(0), 'cable.ua5v.com');
  assert.equal(await hybrid.tunnelDomain(1), 'cable.auth.com');
  await assert.rejects(hybrid.tunnelDomain(2), (e) => e instanceof hybrid.HybridError && e.code === 'tunnel');
  const d = await hybrid.tunnelDomain(266);
  assert.match(d, /^cable\.[a-z2-7]+\.(com|org|net|info)$/);
  assert.equal(await hybrid.tunnelDomain(266), d, 'deterministic');
});

test('hybrid: padding to multiples of 32 and AES-GCM nonce', () => {
  for (const len of [0, 1, 30, 31, 32, 33, 100]) {
    const msg = randomBytes(len);
    const p = hybrid.pad(msg);
    assert.equal(p.length % 32, 0);
    assert.ok(p.length > len);
    assert.equal(p[p.length - 1], p.length - len - 1);
    assert.deepEqual(hybrid.unpad(p), msg);
  }
  assert.throws(() => hybrid.unpad(Uint8Array.of(5)), hybrid.HybridError);
  assert.deepEqual(hybrid.nonce(0x0102), Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2));
});

const SPEC_PROLOGUE_QR = Uint8Array.of(0x01);

async function phoneRespond(identityRaw, psk, msg1) {
  const s = new hybrid.SymmetricState();
  await s.mixHash(SPEC_PROLOGUE_QR);
  await s.mixHash(identityRaw);
  await s.mixKeyAndHash(psk);
  const ePub = msg1.subarray(0, 65);
  await s.mixHash(ePub);
  await s.mixKey(ePub);
  assert.equal((await s.decryptAndHash(msg1.subarray(65))).length, 0);

  const re = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const rePub = await hybrid.rawPublic(re);
  await s.mixHash(rePub);
  await s.mixKey(rePub);
  await s.mixKey(await hybrid.ecdh(re.privateKey, await hybrid.importPublic(ePub)));
  await s.mixKey(await hybrid.ecdh(re.privateKey, await hybrid.importPublic(identityRaw)));
  const msg2 = concat(rePub, await s.encryptAndHash(new Uint8Array(0)));
  const [k1, k2] = await s.split();
  return { msg2, transport: new hybrid.Transport(k2, k1) };
}

test('hybrid: Noise handshake and transport against a simulated phone', async () => {
  const identity = await hybrid.generateIdentity();
  const identityRaw = await hybrid.rawPublic(identity);
  const psk = randomBytes(32);

  const { msg1, finish } = await hybrid.noiseInitiate(identity, identityRaw, psk);
  assert.equal(msg1.length, 65 + 16);
  const phone = await phoneRespond(identityRaw, psk, msg1);
  const browser = await finish(phone.msg2);

  for (const text of ['hello', '', 'x'.repeat(1000)]) {
    assert.deepEqual(await phone.transport.decrypt(await browser.encrypt(utf8(text))), utf8(text));
    assert.deepEqual(await browser.decrypt(await phone.transport.encrypt(utf8(text))), utf8(text));
  }
});

test('hybrid: handshake fails with a wrong PSK or a tampered response', async () => {
  const identity = await hybrid.generateIdentity();
  const identityRaw = await hybrid.rawPublic(identity);
  const psk = randomBytes(32);

  const a = await hybrid.noiseInitiate(identity, identityRaw, psk);
  await assert.rejects(phoneRespond(identityRaw, randomBytes(32), a.msg1));

  const b = await hybrid.noiseInitiate(identity, identityRaw, psk);
  const { msg2 } = await phoneRespond(identityRaw, psk, b.msg1);
  const bad = msg2.slice(); bad[bad.length - 1] ^= 1;
  await assert.rejects(b.finish(bad));

  const c = await hybrid.noiseInitiate(identity, identityRaw, psk);
  await assert.rejects(c.finish(new Uint8Array(40)), (e) => e.code === 'protocol');
});

test('hybrid: withTimeout rejects with a HybridError carrying the i18n key', async () => {
  await assert.rejects(hybrid.withTimeout(new Promise(() => {}), 10, 'timed out', 'errTimeout'),
    (e) => e instanceof hybrid.HybridError && e.code === 'timeout' && e.message === 'timed out' && e.key === 'errTimeout');
  assert.equal(await hybrid.withTimeout(Promise.resolve(7), 1000, 'x'), 7);
});
