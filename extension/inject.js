(() => {
  'use strict';
  const CH = '__passkeyQrBridge';
  if (!window.isSecureContext || !window.PublicKeyCredential || !window.CredentialsContainer) return;

  const proto = CredentialsContainer.prototype;
  const origCreate = proto.create;
  const origGet = proto.get;
  const post = window.postMessage.bind(window);
  const listen = window.addEventListener.bind(window);
  const pending = new Map();
  let seq = 0;

  const toB64u = (src) => {
    const bytes = src instanceof ArrayBuffer
      ? new Uint8Array(src)
      : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const fromB64u = (str) => {
    let s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  };

  const cred = (d) => ({ type: d.type, id: toB64u(d.id), transports: d.transports ? Array.from(d.transports) : undefined });

  const serializeCreate = (pk) => {
    const sel = pk.authenticatorSelection;
    return {
      rp: { id: pk.rp.id, name: pk.rp.name },
      user: { id: toB64u(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
      challenge: toB64u(pk.challenge),
      pubKeyCredParams: Array.from(pk.pubKeyCredParams || [], (p) => ({ type: p.type, alg: p.alg })),
      timeout: pk.timeout,
      excludeCredentials: Array.from(pk.excludeCredentials || [], cred),
      authenticatorSelection: sel ? {
        authenticatorAttachment: sel.authenticatorAttachment,
        residentKey: sel.residentKey,
        requireResidentKey: sel.requireResidentKey,
        userVerification: sel.userVerification,
      } : undefined,
      attestation: pk.attestation,
    };
  };

  const serializeGet = (pk) => ({
    rpId: pk.rpId,
    challenge: toB64u(pk.challenge),
    timeout: pk.timeout,
    allowCredentials: Array.from(pk.allowCredentials || [], cred),
    userVerification: pk.userVerification,
  });

  const def = (obj, props) => {
    for (const [k, v] of Object.entries(props)) {
      Object.defineProperty(obj, k, { value: v, enumerable: true, configurable: true, writable: false });
    }
    return obj;
  };

  const buildCreate = (m) => {
    const response = def(Object.create(AuthenticatorAttestationResponse.prototype), {
      clientDataJSON: fromB64u(m.clientDataJSON),
      attestationObject: fromB64u(m.attestationObject),
      getTransports: () => ['hybrid'],
      getAuthenticatorData: () => fromB64u(m.authenticatorData),
      getPublicKey: () => (m.publicKey ? fromB64u(m.publicKey) : null),
      getPublicKeyAlgorithm: () => (m.publicKeyAlgorithm === undefined ? -7 : m.publicKeyAlgorithm),
    });
    return def(Object.create(PublicKeyCredential.prototype), {
      id: m.rawId,
      rawId: fromB64u(m.rawId),
      type: 'public-key',
      authenticatorAttachment: 'cross-platform',
      response,
      getClientExtensionResults: () => ({}),
      toJSON: () => ({
        id: m.rawId,
        rawId: m.rawId,
        type: 'public-key',
        authenticatorAttachment: 'cross-platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: m.clientDataJSON,
          attestationObject: m.attestationObject,
          authenticatorData: m.authenticatorData,
          transports: ['hybrid'],
          publicKey: m.publicKey || undefined,
          publicKeyAlgorithm: m.publicKeyAlgorithm,
        },
      }),
    });
  };

  const buildGet = (m) => {
    const response = def(Object.create(AuthenticatorAssertionResponse.prototype), {
      clientDataJSON: fromB64u(m.clientDataJSON),
      authenticatorData: fromB64u(m.authenticatorData),
      signature: fromB64u(m.signature),
      userHandle: m.userHandle ? fromB64u(m.userHandle) : null,
    });
    return def(Object.create(PublicKeyCredential.prototype), {
      id: m.rawId,
      rawId: fromB64u(m.rawId),
      type: 'public-key',
      authenticatorAttachment: 'cross-platform',
      response,
      getClientExtensionResults: () => ({}),
      toJSON: () => ({
        id: m.rawId,
        rawId: m.rawId,
        type: 'public-key',
        authenticatorAttachment: 'cross-platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: m.clientDataJSON,
          authenticatorData: m.authenticatorData,
          signature: m.signature,
          userHandle: m.userHandle || undefined,
        },
      }),
    });
  };

  const shouldHandle = (op, options) => {
    const pk = options && options.publicKey;
    if (!pk) return false;
    if (options.mediation === 'conditional') return false; 
    if (op === 'create' && pk.authenticatorSelection &&
        pk.authenticatorSelection.authenticatorAttachment === 'platform') return false;
    return true;
  };

  const handle = (op, options, fallback) => {
    let payload;
    try {
      payload = op === 'create' ? serializeCreate(options.publicKey) : serializeGet(options.publicKey);
    } catch (_) {
      return fallback(); 
    }
    const signal = options.signal;
    if (signal && signal.aborted) return fallback();

    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { op, resolve, reject, fallback });
      if (signal) {
        signal.addEventListener('abort', () => {
          if (!pending.delete(id)) return;
          post({ [CH]: true, dir: 'toBridge', t: 'cancel', id }, '*');
          reject(signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
      }
      post({ [CH]: true, dir: 'toBridge', t: 'start', id, op, pk: payload }, '*');
    });
  };

  listen('message', (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m[CH] !== true || m.dir !== 'toPage') return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    try {
      if (m.t === 'result') p.resolve(p.op === 'create' ? buildCreate(m) : buildGet(m));
      else if (m.t === 'fallback') p.fallback().then(p.resolve, p.reject);
      else p.reject(new DOMException(m.message || 'The operation failed.', m.name || 'NotAllowedError'));
    } catch (e) {
      p.reject(e);
    }
  });

  proto.create = function create(options) {
    const fallback = () => origCreate.call(this, options);
    return shouldHandle('create', options) ? handle('create', options, fallback) : fallback();
  };
  proto.get = function get(options) {
    const fallback = () => origGet.call(this, options);
    return shouldHandle('get', options) ? handle('get', options, fallback) : fallback();
  };
})();
