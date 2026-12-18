import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64u, concat, randomBytes, sha256, unb64u, utf8 } from '../extension/lib/bytes.js';
import * as cbor from '../extension/lib/cbor.js';
import * as ctap from '../extension/lib/ctap.js';

const RP = 'example.com';
const subtle = globalThis.crypto.subtle;

async function authData(rpId, flags, extra = new Uint8Array(0)) {
  return concat(await sha256(utf8(rpId)), Uint8Array.of(flags), Uint8Array.of(0, 0, 0, 5), extra);
}

async function attestedCredential(credId) {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', kp.publicKey);
  const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, unb64u(jwk.x)], [-3, unb64u(jwk.y)]]);
  const spki = new Uint8Array(await subtle.exportKey('spki', kp.publicKey));
  const aaguid = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  return { extra: concat(aaguid, Uint8Array.of(credId.length >> 8, credId.length & 0xff), credId, cbor.encode(cose)), spki };
}

test('ctap: makeCredential carries the expected CTAP2 fields', () => {
  const cdh = randomBytes(32);
  const req = ctap.buildMakeCredential({
    rp: { name: 'Example' },
    user: { id: b64u(utf8('user-1')), name: 'alice', displayName: 'Alice' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'other', alg: -8 }],
    excludeCredentials: [{ id: b64u(Uint8Array.of(9, 9)) }, { id: '' }, null],
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  }, RP, cdh);
  assert.equal(req[0], ctap.CTAP_MAKE_CREDENTIAL);
  const m = cbor.decode(req.subarray(1));
  assert.deepEqual(m.get(1), cdh);
  assert.equal(m.get(2).get('id'), RP);
  assert.equal(m.get(2).get('name'), 'Example');
  assert.deepEqual(m.get(3).get('id'), utf8('user-1'));
  assert.deepEqual(m.get(4).map((p) => p.get('alg')), [-7]);
  assert.equal(m.get(5).length, 1);
  assert.equal(m.get(7).get('rk'), true);
  assert.equal(m.get(7).get('uv'), true);
});

test('ctap: makeCredential falls back to default algorithms and validates user.id', () => {
  const m = cbor.decode(ctap.buildMakeCredential({ user: { id: 'AQ', name: 'a' } }, RP, new Uint8Array(32)).subarray(1));
  assert.deepEqual(m.get(4).map((p) => p.get('alg')), [-7, -257]);
  assert.ok(!m.has(7));
  assert.throws(() => ctap.buildMakeCredential({ user: {} }, RP, new Uint8Array(32)), TypeError);
  assert.throws(() => ctap.buildMakeCredential({ user: { id: b64u(new Uint8Array(65)) } }, RP, new Uint8Array(32)), TypeError);
});

test('ctap: getAssertion', () => {
  const cdh = randomBytes(32);
  const req = ctap.buildGetAssertion({ allowCredentials: [{ id: 'AQID' }], userVerification: 'required' }, RP, cdh);
  assert.equal(req[0], ctap.CTAP_GET_ASSERTION);
  const m = cbor.decode(req.subarray(1));
  assert.equal(m.get(1), RP);
  assert.deepEqual(m.get(2), cdh);
  assert.deepEqual(m.get(3)[0].get('id'), Uint8Array.of(1, 2, 3));
  assert.equal(m.get(5).get('uv'), true);
});

test('ctap: checkAuthData checks rpIdHash, UP and UV', async () => {
  await ctap.checkAuthData(await authData(RP, ctap.FLAG_UP), RP, false);
  await ctap.checkAuthData(await authData(RP, ctap.FLAG_UP | ctap.FLAG_UV), RP, true);
  await assert.rejects(ctap.checkAuthData(await authData('evil.com', ctap.FLAG_UP), RP, false), /rpIdHash/);
  await assert.rejects(ctap.checkAuthData(await authData(RP, 0), RP, false), /presence/);
  await assert.rejects(ctap.checkAuthData(await authData(RP, ctap.FLAG_UP), RP, true), /verification/);
  await assert.rejects(ctap.checkAuthData(new Uint8Array(10), RP, false), ctap.ResponseError);
});

test('ctap: create result uses none attestation and an SPKI public key', async () => {
  const credId = randomBytes(20);
  const { extra, spki } = await attestedCredential(credId);
  const auth = await authData(RP, ctap.FLAG_UP | ctap.FLAG_UV | ctap.FLAG_AT, extra);
  const body = new Map([[1, 'packed'], [2, auth], [3, new Map([['alg', -7]])]]);
  const cdj = utf8('{"type":"webauthn.create"}');
  const r = await ctap.makeCredentialResult(body, {}, cdj, RP);

  assert.equal(r.id, b64u(credId));
  assert.equal(r.publicKey, b64u(spki));
  assert.equal(r.publicKeyAlgorithm, -7);
  const att = cbor.decode(unb64u(r.attestationObject));
  assert.equal(att.get('fmt'), 'none');
  assert.equal(att.get('attStmt').size, 0);
  assert.deepEqual(att.get('authData').subarray(37, 53), new Uint8Array(16), 'AAGUID zeroed');
  assert.deepEqual(unb64u(r.clientDataJSON), cdj);
});

test('ctap: create result rejects a different RP ID', async () => {
  const { extra } = await attestedCredential(randomBytes(16));
  const auth = await authData('evil.com', ctap.FLAG_UP | ctap.FLAG_AT, extra);
  await assert.rejects(ctap.makeCredentialResult(new Map([[1, 'none'], [2, auth], [3, new Map()]]), {}, utf8('{}'), RP), ctap.ResponseError);
});

test('ctap: get result', async () => {
  const auth = await authData(RP, ctap.FLAG_UP);
  const sig = randomBytes(70);
  const credId = randomBytes(16);
  const r = await ctap.getAssertionResult(
    new Map([[1, new Map([['id', credId], ['type', 'public-key']])], [2, auth], [3, sig], [4, new Map([['id', utf8('u1')]])]]),
    {}, utf8('{}'), RP);
  assert.equal(r.id, b64u(credId));
  assert.equal(r.signature, b64u(sig));
  assert.equal(r.userHandle, b64u(utf8('u1')));

  const only = await ctap.getAssertionResult(new Map([[2, auth], [3, sig]]), { allowCredentials: [{ id: 'AQID' }] }, utf8('{}'), RP);
  assert.equal(only.id, 'AQID');
  assert.equal(only.userHandle, null);
  await assert.rejects(ctap.getAssertionResult(new Map([[2, auth], [3, sig]]), {}, utf8('{}'), RP), ctap.ResponseError);
});

test('ctap: splitResponse and error mapping', () => {
  const { status, body } = ctap.splitResponse(concat(Uint8Array.of(0), cbor.encode(new Map([[1, 'none']]))));
  assert.equal(status, 0);
  assert.equal(body.get(1), 'none');
  assert.deepEqual(ctap.splitResponse(Uint8Array.of(0x2e)), { status: 0x2e, body: null });
  assert.throws(() => ctap.splitResponse(new Uint8Array(0)), ctap.ResponseError);
  assert.deepEqual(ctap.ctapError(0x19), { name: 'InvalidStateError', message: 'A passkey for this site already exists on the phone.', key: 'errCtapExists', args: [] });
  const unknown = ctap.ctapError(0x7f);
  assert.equal(unknown.name, 'NotAllowedError');
  assert.equal(unknown.key, 'errCtapUnknown');
  assert.deepEqual(unknown.args, ['0x7f']);
  assert.match(unknown.message, /0x7f/);
});
