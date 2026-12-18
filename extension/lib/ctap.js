import { b64u, concat, equal, sha256, unb64u, utf8 } from './bytes.js';
import * as cbor from './cbor.js';

export const CTAP_MAKE_CREDENTIAL = 0x01;
export const CTAP_GET_ASSERTION = 0x02;
export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_AT = 0x40;

export class ResponseError extends Error {}

const descriptors = (items) => (Array.isArray(items) ? items : [])
  .filter((c) => c && typeof c.id === 'string' && c.id)
  .map((c) => new Map([['id', unb64u(c.id)], ['type', 'public-key']]));

const str = (v, max = 1024) => (typeof v === 'string' ? v.slice(0, max) : '');

export function buildMakeCredential(pk, rpId, clientDataHash) {
  const rp = new Map([['id', rpId]]);
  if (str(pk.rp && pk.rp.name)) rp.set('name', str(pk.rp.name));
  const u = pk.user;
  if (!u || typeof u.id !== 'string') throw new TypeError('missing user.id');
  const userId = unb64u(u.id);
  if (userId.length < 1 || userId.length > 64) throw new TypeError('user.id must be 1-64 bytes long');
  const user = new Map([['id', userId], ['name', str(u.name)]]);
  if (str(u.displayName)) user.set('displayName', str(u.displayName));

  let params = (Array.isArray(pk.pubKeyCredParams) ? pk.pubKeyCredParams : [])
    .filter((p) => p && p.type === 'public-key' && Number.isInteger(p.alg))
    .map((p) => new Map([['alg', p.alg], ['type', 'public-key']]));
  if (!params.length) params = [-7, -257].map((alg) => new Map([['alg', alg], ['type', 'public-key']]));

  const req = new Map([[1, clientDataHash], [2, rp], [3, user], [4, params]]);
  const excl = descriptors(pk.excludeCredentials);
  if (excl.length) req.set(5, excl);

  const sel = pk.authenticatorSelection || {};
  const opts = new Map();
  if (sel.residentKey === 'required' || sel.residentKey === 'preferred' || sel.requireResidentKey === true) opts.set('rk', true);
  if (sel.userVerification === 'required' || sel.userVerification === 'preferred') opts.set('uv', true);
  if (opts.size) req.set(7, opts);
  return concat(Uint8Array.of(CTAP_MAKE_CREDENTIAL), cbor.encode(req));
}

export function buildGetAssertion(pk, rpId, clientDataHash) {
  const req = new Map([[1, rpId], [2, clientDataHash]]);
  const allow = descriptors(pk.allowCredentials);
  if (allow.length) req.set(3, allow);
  if (pk.userVerification === 'required' || pk.userVerification === 'preferred') req.set(5, new Map([['uv', true]]));
  return concat(Uint8Array.of(CTAP_GET_ASSERTION), cbor.encode(req));
}

export async function checkAuthData(auth, rpId, uvRequired) {
  if (!(auth instanceof Uint8Array) || auth.length < 37) throw new ResponseError('authenticatorData too short');
  if (!equal(auth.subarray(0, 32), await sha256(utf8(rpId)))) throw new ResponseError('rpIdHash does not match the requested RP ID');
  const flags = auth[32];
  if (!(flags & FLAG_UP)) throw new ResponseError('user presence flag missing');
  if (uvRequired && !(flags & FLAG_UV)) throw new ResponseError('user verification required but not performed');
}

export function parseAttestedCredential(auth) {
  if (auth.length < 55 || !(auth[32] & FLAG_AT)) throw new ResponseError('authData has no attested credential data');
  let off = 37 + 16;
  const n = (auth[off] << 8) | auth[off + 1];
  off += 2;
  if (off + n > auth.length) throw new ResponseError('truncated credential ID');
  const credId = auth.slice(off, off + n);
  off += n;
  const { value: cose } = cbor.decode(auth.subarray(off), { allowTrailing: true });
  if (!(cose instanceof Map)) throw new ResponseError('invalid COSE key');
  return { credId, cose };
}

export async function coseToSpki(cose) {
  const alg = cose.get(3);
  try {
    const kty = cose.get(1);
    let key;
    if (kty === 2 && cose.get(-1) === 1) {
      key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64u(cose.get(-2)), y: b64u(cose.get(-3)), ext: true },
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    } else if (kty === 3) {
      key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: b64u(cose.get(-1)), e: b64u(cose.get(-2)), alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, true, ['verify']);
    } else if (kty === 1 && cose.get(-1) === 6) {
      key = await crypto.subtle.importKey('raw', cose.get(-2), { name: 'Ed25519' }, true, ['verify']);
    } else {
      return { spki: null, alg };
    }
    return { spki: new Uint8Array(await crypto.subtle.exportKey('spki', key)), alg };
  } catch (_) {
    return { spki: null, alg }; 
  }
}

export function splitResponse(resp) {
  if (!resp || !resp.length) throw new ResponseError('empty CTAP response');
  return { status: resp[0], body: resp.length > 1 ? cbor.decode(resp.subarray(1)) : null };
}

const need = (body, k) => {
  if (!(body instanceof Map) || !body.has(k)) throw new ResponseError(`field ${k} missing from the response`);
  return body.get(k);
};

export async function makeCredentialResult(body, pk, clientDataJSON, rpId) {
  let fmt = need(body, 1);
  let auth = need(body, 2);
  let stmt = need(body, 3);
  const uvReq = (pk.authenticatorSelection || {}).userVerification === 'required';
  await checkAuthData(auth, rpId, uvReq);
  if (!pk.attestation || pk.attestation === 'none') {
    if (fmt !== 'none') {
      fmt = 'none';
      stmt = new Map();
      auth = concat(auth.subarray(0, 37), new Uint8Array(16), auth.subarray(53));
    }
  }
  const attObj = cbor.encode(new Map([['fmt', fmt], ['attStmt', stmt], ['authData', auth]]));
  const { credId, cose } = parseAttestedCredential(auth);
  const { spki, alg } = await coseToSpki(cose);
  return {
    t: 'result', op: 'create',
    id: b64u(credId), rawId: b64u(credId),
    clientDataJSON: b64u(clientDataJSON),
    attestationObject: b64u(attObj),
    authenticatorData: b64u(auth),
    publicKey: spki ? b64u(spki) : null,
    publicKeyAlgorithm: alg,
  };
}

export async function getAssertionResult(body, pk, clientDataJSON, rpId) {
  const auth = need(body, 2);
  const sig = need(body, 3);
  await checkAuthData(auth, rpId, pk.userVerification === 'required');
  const cred = body.get(1);
  let credId;
  if (cred instanceof Map && cred.get('id') instanceof Uint8Array) {
    credId = cred.get('id');
  } else {
    const allow = Array.isArray(pk.allowCredentials) ? pk.allowCredentials : [];
    if (allow.length !== 1) throw new ResponseError('the phone did not say which credential it used');
    credId = unb64u(allow[0].id);
  }
  const user = body.get(4);
  const userId = user instanceof Map && user.get('id') instanceof Uint8Array ? user.get('id') : null;
  return {
    t: 'result', op: 'get',
    id: b64u(credId), rawId: b64u(credId),
    clientDataJSON: b64u(clientDataJSON),
    authenticatorData: b64u(auth),
    signature: b64u(sig),
    userHandle: userId ? b64u(userId) : null,
  };
}

const CTAP_ERRORS = {
  0x19: ['InvalidStateError', 'A passkey for this site already exists on the phone.', 'errCtapExists'],
  0x26: ['NotSupportedError', 'The phone does not support this algorithm.', 'errCtapAlg'],
  0x27: ['NotAllowedError', 'The operation was declined on the phone.', 'errCtapDenied'],
  0x2E: ['NotAllowedError', 'No passkey for this site on the phone.', 'errCtapNoCred'],
  0x2F: ['NotAllowedError', 'The operation timed out on the phone.', 'errCtapTimeout'],
  0x30: ['NotAllowedError', 'The phone did not allow the operation.', 'errCtapNotAllowed'],
};

export const ctapError = (status) => {
  const known = CTAP_ERRORS[status];
  if (known) return { name: known[0], message: known[1], key: known[2], args: [] };
  const code = `0x${status.toString(16).padStart(2, '0')}`;
  return { name: 'NotAllowedError', message: `CTAP error ${code} from the phone.`, key: 'errCtapUnknown', args: [code] };
};
