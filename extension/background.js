import { hex, sha256, unb64u, utf8 } from './lib/bytes.js';
import * as ctap from './lib/ctap.js';
import * as hybrid from './lib/hybrid.js';
import { qrDataUri } from './lib/qr.js';
import { validRpId } from './lib/rpid.js';

const HOST = 'foxkey_bridge';
const HOST_MIN_VERSION = '0.3.0';
const GENERIC = 'The operation either timed out or was not allowed.';
const MAX_TUNNEL_MESSAGE = 1 << 20;

let active = 0;
let keepAlive = null;
const acquire = () => { if (++active === 1) keepAlive = setInterval(() => browser.runtime.getPlatformInfo(), 20000); };
const release = () => { if (--active <= 0) { active = 0; clearInterval(keepAlive); keepAlive = null; } };

const secureOrigin = (u) => u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1';

class HostMissing extends Error {}

const t = (key, args = []) => browser.i18n.getMessage(key, args.map(String)) || key;
const userError = (code, message, key, args = []) => new hybrid.HybridError(code, message, key, args);

const BLE_ERRORS = {
  powered_off: ['Bluetooth is turned off.', 'errBluetoothOff'],
  no_adapter: ['No Bluetooth adapter found.', 'errNoAdapter'],
};

const FALLBACK_KEYS = { timeout: 'errTimeout', tunnel: 'errTunnel', protocol: 'errProtocol', ble: 'errBluetooth' };

const describe = (e) => {
  if (e instanceof hybrid.HybridError) return t(e.key || FALLBACK_KEYS[e.code] || 'errInternalBridge', e.args);
  if (e instanceof ctap.ResponseError) return t('errBadResponse');
  if (e && e.name === 'OperationError') return t('errBadCrypto');
  return t('errInternalBridge');
};

class NativeScanner {
  constructor(signal) {
    this.signal = signal;
    this.port = null;
    this.adverts = [];
    this.wake = null;
    this.failure = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      let ready = false;
      try {
        this.port = browser.runtime.connectNative(HOST);
      } catch (_) {
        return reject(new HostMissing());
      }
      const fail = (err) => {
        this.failure = err;
        if (!ready) reject(err);
        if (this.wake) this.wake();
      };
      this.port.onMessage.addListener((m) => {
        if (!m || typeof m.t !== 'string') return;
        if (m.t === 'scanning') { ready = true; resolve(); return; }
        if (m.t === 'adv' && typeof m.data === 'string') {
          try { this.adverts.push(unb64u(m.data)); } catch (_) { return; }
          if (this.wake) this.wake();
          return;
        }
        if (m.t === 'error') {
          const raw = String(m.detail || m.code).slice(0, 200);
          const known = BLE_ERRORS[m.code];
          fail(known
            ? userError('ble', `${known[0]} (${raw})`, known[1])
            : userError('ble', `Bluetooth unavailable: ${raw}`, 'errBluetoothUnavailable', [raw]));
        }
      });
      this.port.onDisconnect.addListener(() => {
        this.port = null;
        fail(ready ? userError('ble', 'The Bluetooth bridge closed unexpectedly.', 'errBridgeClosed') : (this.failure || new HostMissing()));
      });
      this.signal.addEventListener('abort', () => this.stop(), { once: true });
      this.port.postMessage({ t: 'scan' });
    });
  }

  async find(eidKey) {
    for (;;) {
      if (this.signal.aborted) throw new DOMException('aborted', 'AbortError');
      while (this.adverts.length) {
        const eid = await hybrid.decryptAdvert(eidKey, this.adverts.shift());
        if (eid) { this.stop(); return eid; }
      }
      if (this.failure) throw this.failure;
      await new Promise((r) => { this.wake = r; });
      this.wake = null;
    }
  }

  stop() {
    if (!this.port) return;
    try { this.port.postMessage({ t: 'stop' }); this.port.disconnect(); } catch (_) {  }
    this.port = null;
    if (this.wake) this.wake();
  }
}

function openTunnel(domain, routingId, tunnelId, signal) {
  return new Promise((resolve, reject) => {
    const url = `wss://${domain}/cable/connect/${hex(routingId).toUpperCase()}/${hex(tunnelId).toUpperCase()}`;
    let ws;
    try {
      ws = new WebSocket(url, ['fido.cable']);
    } catch (e) {
      return reject(userError('tunnel', `Could not connect to the tunnel server: ${e.message}`, 'errTunnelConnect'));
    }
    ws.binaryType = 'arraybuffer';
    const queue = [];
    const waiters = [];
    let closed = null;
    const shut = (err) => {
      if (closed) return;
      closed = err;
      while (waiters.length) waiters.shift().reject(err);
    };
    const timer = setTimeout(() => { reject(userError('tunnel', 'The tunnel server is not responding.', 'errTunnelNoResponse')); ws.close(); }, 15000);

    ws.onopen = () => {
      clearTimeout(timer);
      resolve({
        send: (data) => { if (closed) throw closed; ws.send(data); },
        recv: () => {
          if (queue.length) return Promise.resolve(queue.shift());
          if (closed) return Promise.reject(closed);
          return new Promise((res, rej) => waiters.push({ resolve: res, reject: rej }));
        },
        close: () => { shut(new hybrid.HybridError('tunnel', 'closed')); ws.close(); },
      });
    };
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer) || ev.data.byteLength > MAX_TUNNEL_MESSAGE) return;
      const d = new Uint8Array(ev.data);
      if (waiters.length) waiters.shift().resolve(d); else queue.push(d);
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      clearTimeout(timer);
      const err = userError('tunnel', `Connection to the phone closed (code ${ev.code}).`, 'errPhoneDisconnected', [ev.code]);
      shut(err);
      reject(err);
    };
    signal.addEventListener('abort', () => { shut(new DOMException('aborted', 'AbortError')); ws.close(); }, { once: true });
  });
}

async function ceremony({ op, pk, rpId, clientDataJSON, timeoutMs }, reply, signal) {
  const cdj = utf8(clientDataJSON);
  const cdh = await sha256(cdj);
  let request;
  try {
    request = (op === 'create' ? ctap.buildMakeCredential : ctap.buildGetAssertion)(pk, rpId, cdh);
  } catch (e) {
    return reply({ t: 'error', name: 'TypeError', message: 'Invalid options.', detail: t('errInvalidOptions', [e.message]) });
  }

  const scanner = new NativeScanner(signal);
  try {
    await scanner.start();
  } catch (e) {
    if (e instanceof HostMissing) return reply({ t: 'fallback', reason: 'host_unavailable' });
    console.warn('[foxkey]', e);
    return reply({ t: 'error', name: 'NotAllowedError', message: GENERIC, detail: describe(e), show: true });
  }

  try {
    const resp = await hybrid.hybridCtap({
      request,
      op,
      timeoutMs,
      onQr: (url) => reply({ t: 'qr', uri: qrDataUri(url) }),
      onState: (state) => reply({ t: 'state', state }),
      scan: (eidKey) => scanner.find(eidKey),
      connect: (domain, routingId, tunnelId) => openTunnel(domain, routingId, tunnelId, signal),
    });
    const { status, body } = ctap.splitResponse(resp);
    if (status !== 0) {
      const err = ctap.ctapError(status);
      console.warn('[foxkey]', err.message);
      return reply({ t: 'error', name: err.name, message: GENERIC, detail: t(err.key, err.args) });
    }
    const result = await (op === 'create' ? ctap.makeCredentialResult : ctap.getAssertionResult)(body, pk, cdj, rpId);
    reply(result);
  } catch (e) {
    if (signal.aborted) return;
    console.warn('[foxkey]', e);
    reply({ t: 'error', name: 'NotAllowedError', message: GENERIC, detail: describe(e) });
  } finally {
    scanner.stop();
  }
}

const byTab = new Map(); 

browser.runtime.onConnect.addListener((cport) => {
  if (cport.name !== 'ceremony' || !cport.sender || !cport.sender.url || !cport.sender.tab) return;
  if (cport.sender.id !== browser.runtime.id) return;
  const sender = cport.sender;
  const tabId = sender.tab.id;
  const controller = new AbortController();
  let finished = false;
  let started = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    controller.abort();
    if (started) release();
    if (byTab.get(tabId) === abort) byTab.delete(tabId);
  };
  const reply = (m) => {
    if (finished) return;
    try { cport.postMessage(m); } catch (_) {  }
    if (m.t === 'result' || m.t === 'error' || m.t === 'fallback') finish();
  };
  const fail = (name, key) => reply({ t: 'error', name, message: GENERIC, detail: t(key) });
  const abort = () => fail('NotAllowedError', 'errReplaced');

  cport.onDisconnect.addListener(finish);

  cport.onMessage.addListener((msg) => {
    if (!msg || msg.t !== 'start' || started || finished) return;

    let url;
    try { url = new URL(sender.url); } catch (_) { return fail('SecurityError', 'errInvalidUrl'); }
    if (!secureOrigin(url)) return fail('SecurityError', 'errInsecureContext');

    if (!sender.tab.active) return fail('NotAllowedError', 'errTabNotActive');

    if (sender.frameId !== 0) {
      let topOrigin = null;
      try { topOrigin = sender.tab.url ? new URL(sender.tab.url).origin : null; } catch (_) {  }
      if (topOrigin !== url.origin) return reply({ t: 'fallback', reason: 'cross_origin_frame' });
    }

    const pk = msg.pk || {};
    const op = msg.op === 'create' ? 'create' : 'get';
    const rpId = (op === 'create' ? (pk.rp && pk.rp.id) : pk.rpId) || url.hostname;
    if (!validRpId(rpId, url.hostname)) return fail('SecurityError', 'errBadRpId');
    if (typeof pk.challenge !== 'string' || pk.challenge.length === 0) return fail('TypeError', 'errMissingChallenge');

    const clientDataJSON = JSON.stringify({
      type: op === 'create' ? 'webauthn.create' : 'webauthn.get',
      challenge: pk.challenge,
      origin: url.origin,
      crossOrigin: false,
    });

    const prev = byTab.get(tabId);
    if (prev) prev();
    byTab.set(tabId, abort);
    started = true;
    acquire();

    const timeoutMs = Math.min(Math.max(Number(pk.timeout) || 120000, 30000), 300000);
    ceremony({ op, pk, rpId, clientDataJSON, timeoutMs }, reply, controller.signal)
      .catch((e) => { console.warn('[foxkey]', e); fail('NotAllowedError', 'errInternal'); });
  });
});

const versionAtLeast = (v, min) => {
  const a = String(v).split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
};

const checkHost = () => new Promise((resolve) => {
  let port;
  let done = false;
  const end = (r) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try { port.disconnect(); } catch (_) {  }
    resolve(r);
  };
  const timer = setTimeout(() => end({ installed: false, error: 'timeout' }), 5000);
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (e) {
    return end({ installed: false, error: String(e && e.message) });
  }
  port.onMessage.addListener((m) => {
    if (m && m.t === 'pong') end({ installed: true, version: m.version, upToDate: versionAtLeast(m.version, HOST_MIN_VERSION) });
  });
  port.onDisconnect.addListener((p) => {
    const err = (p && p.error) || browser.runtime.lastError;
    end({ installed: false, error: err ? err.message : 'disconnected' });
  });
  port.postMessage({ t: 'ping' });
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.t !== 'checkHost') return undefined;
  if (sender.id !== browser.runtime.id || !sender.url || !sender.url.startsWith(browser.runtime.getURL(''))) return undefined;
  return checkHost().then((r) => ({ ...r, minVersion: HOST_MIN_VERSION }));
});

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  const r = await checkHost();
  if (!r.installed || !r.upToDate) browser.runtime.openOptionsPage();
});
