(() => {
  'use strict';
  const CH = '__passkeyQrBridge';
  const sessions = new Map();

  const t = (key) => browser.i18n.getMessage(key) || key;
  const STATE_KEYS = {
    waiting_phone: 'overlayWaitingPhone',
    phone_connected: 'overlayPhoneConnected',
    waiting_user: 'overlayWaitingUser',
  };

  const toPage = (m) => window.postMessage({ [CH]: true, dir: 'toPage', ...m }, '*');

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m[CH] !== true || m.dir !== 'toBridge') return;
    if (m.t === 'start') start(m);
    else if (m.t === 'cancel') end(m.id);
  });

  const GENERIC = 'The operation either timed out or was not allowed.';

  const userActivated = () => {
    const ua = navigator.userActivation;
    return !ua || ua.isActive;
  };

  function end(id) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    try { s.port.disconnect(); } catch (_) { }
    if (s.ui) s.ui.close();
  }

  function start(m) {
    if (sessions.has(m.id)) return;
    if (m.op !== 'create' && m.op !== 'get') return;
    if (!userActivated()) {
      toPage({ t: 'fallback', id: m.id });
      return;
    }
    let port;
    try {
      port = browser.runtime.connect({ name: 'ceremony' });
    } catch (_) {
      toPage({ t: 'fallback', id: m.id });
      return;
    }
    const s = { port, ui: null, error: null };
    sessions.set(m.id, s);

    const ui = () => {
      if (!s.ui) {
        s.ui = createOverlay(m.op, {
          onOther: () => { end(m.id); toPage({ t: 'fallback', id: m.id }); },
          onCancel: () => {
            const name = (s.error && s.error.name) || 'NotAllowedError';
            end(m.id);
            toPage({ t: 'error', id: m.id, name, message: GENERIC });
          },
        });
      }
      return s.ui;
    };

    port.onMessage.addListener((r) => {
      if (sessions.get(m.id) !== s) return;
      switch (r && r.t) {
        case 'qr': ui().showQr(r.uri); break;
        case 'state': ui().setStatus(STATE_KEYS[r.state] ? t(STATE_KEYS[r.state]) : ''); break;
        case 'result': end(m.id); toPage({ ...r, id: m.id }); break;
        case 'fallback': end(m.id); toPage({ t: 'fallback', id: m.id }); break;
        case 'error': {
          const name = typeof r.name === 'string' ? r.name : 'NotAllowedError';
          const detail = typeof r.detail === 'string' ? r.detail : '';
          console.warn('[foxkey]', name, detail);
          if (!s.ui && r.show === true) {
            s.error = { name };
            ui().setStatus(detail || t('overlayLost'));
          } else if (!s.ui) {
            end(m.id);
            toPage({ t: 'error', id: m.id, name, message: GENERIC });
          } else {
            s.error = { name };
            s.ui.setStatus(detail || t('overlayLost'));
          }
          break;
        }
        default: break;
      }
    });
    port.onDisconnect.addListener(() => {
      if (sessions.get(m.id) !== s) return;
      end(m.id);
      toPage({ t: 'error', id: m.id, name: 'NotAllowedError', message: GENERIC });
    });
    port.postMessage({ t: 'start', op: m.op, pk: m.pk });
  }

  function createOverlay(op, cb) {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .backdrop { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
          background: rgba(0,0,0,.55); font-family: system-ui, sans-serif; }
        .card { width: min(360px, 92vw); box-sizing: border-box; padding: 20px; border-radius: 14px;
          background: #fff; color: #1b1b1f; text-align: center; box-shadow: 0 10px 40px rgba(0,0,0,.4); }
        h1 { font-size: 17px; margin: 0 0 14px; font-weight: 600; }
        .qr { width: 232px; height: 232px; margin: 0 auto 12px; display: flex; align-items: center;
          justify-content: center; background: #fff; border-radius: 8px; }
        .qr img { width: 100%; height: 100%; image-rendering: pixelated; }
        p { font-size: 13.5px; line-height: 1.4; margin: 0 0 16px; min-height: 2.8em; }
        .row { display: flex; gap: 8px; justify-content: center; }
        button { font: inherit; font-size: 13.5px; padding: 8px 14px; border-radius: 8px; cursor: pointer;
          border: 1px solid #c9c9d1; background: transparent; color: inherit; }
        button:hover { background: rgba(127,127,127,.15); }
        @media (prefers-color-scheme: dark) { .card { background: #2b2a33; color: #fbfbfe; }
          button { border-color: #55545e; } }
      </style>
      <div class="backdrop">
        <div class="card" role="dialog" aria-modal="true" aria-labelledby="t">
          <h1 id="t"></h1>
          <div class="qr"></div>
          <p id="s"></p>
          <div class="row"><button id="o"></button><button id="c"></button></div>
        </div>
      </div>`;
    const $ = (sel) => root.querySelector(sel);
    $('#t').textContent = t(op === 'create' ? 'overlayCreate' : 'overlayGet');
    $('#s').textContent = t('overlayStarting');
    $('#o').textContent = t('overlayOther');
    $('#c').textContent = t('overlayCancel');
    $('#o').addEventListener('click', cb.onOther);
    $('#c').addEventListener('click', cb.onCancel);
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); cb.onCancel(); } };
    document.addEventListener('keydown', onKey, true);
    (document.documentElement || document).appendChild(host);
    $('#c').focus();

    return {
      showQr(uri) {
        if (typeof uri !== 'string' || !/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(uri)) return;
        const img = document.createElement('img');
        img.alt = t('overlayQrAlt');
        img.src = uri;
        const box = $('.qr');
        box.textContent = '';
        box.appendChild(img);
      },
      setStatus(text) { $('#s').textContent = text; },
      close() { document.removeEventListener('keydown', onKey, true); host.remove(); },
    };
  }
})();
