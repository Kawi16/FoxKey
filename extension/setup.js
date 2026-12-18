'use strict';

const REPO = 'https://github.com/Kawi16/FoxKey';
const RELEASES_URL = `${REPO}/releases/latest`;

const msg = (key, args = []) => browser.i18n.getMessage(key, args.map(String));
const $ = (id) => document.getElementById(id);

document.documentElement.lang = browser.i18n.getUILanguage();

for (const el of document.querySelectorAll('[data-i18n]')) {
  const text = msg(el.dataset.i18n);
  if (text) el.textContent = text;
}

$('download').href = RELEASES_URL;
$('source').href = REPO;
$('issues').href = `${REPO}/issues`;

const STATES = {
  checking: { title: 'setupCheckingTitle' },
  ok: { title: 'setupOkTitle', body: 'setupOkBody' },
  missing: { title: 'setupMissingTitle', body: 'setupMissingBody' },
  old: { title: 'setupOldTitle', body: 'setupOldBody' },
};

function show(state, args = []) {
  const s = STATES[state];
  $('status').dataset.state = state;
  $('status-title').textContent = msg(s.title);
  $('status-body').textContent = s.body ? msg(s.body, args) : '';
  $('download').hidden = state === 'ok' || state === 'checking';
  $('install').hidden = state === 'ok' || state === 'checking';
}

let checking = false;

async function check() {
  if (checking) return;
  checking = true;
  $('recheck').disabled = true;
  show('checking');
  let r;
  try {
    r = await browser.runtime.sendMessage({ t: 'checkHost' });
  } catch (_) {
    r = { installed: false };
  }
  if (r && r.installed && r.upToDate) show('ok', [r.version]);
  else if (r && r.installed) show('old', [r.version || msg('setupUnknownVersion'), r.minVersion]);
  else show('missing');
  $('recheck').disabled = false;
  checking = false;
}

$('recheck').addEventListener('click', check);

$('copy').addEventListener('click', async () => {
  const button = $('copy');
  try {
    await navigator.clipboard.writeText($('commands').textContent);
    button.textContent = msg('setupCopied');
    button.dataset.done = '';
    setTimeout(() => {
      button.textContent = msg('setupCopy');
      delete button.dataset.done;
    }, 2000);
  } catch (_) {
    window.getSelection().selectAllChildren($('commands'));
  }
});

check();
