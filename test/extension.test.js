import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qrDataUri } from '../extension/lib/qr.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(ROOT, 'extension');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const manifest = readJson(join(EXT, 'manifest.json'));
const pkg = readJson(join(ROOT, 'package.json'));

const walk = (d) => readdirSync(d).flatMap((f) => {
  const p = join(d, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const rel = (f) => relative(EXT, f).split(sep).join('/');
const sources = walk(EXT).filter((f) => /\.(js|html)$/.test(f) && !rel(f).startsWith('vendor/'));

const LOCALES_DIR = join(EXT, '_locales');
const locales = Object.fromEntries(readdirSync(LOCALES_DIR).map((l) => [l, readJson(join(LOCALES_DIR, l, 'messages.json'))]));
const placeholders = (s) => [...new Set(s.match(/\$\d/g) ?? [])].sort();

test('manifest: version matches package.json', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.version, manifest.version, 'package.json and manifest.json have different versions');
  const bg = readFileSync(join(EXT, 'background.js'), 'utf8');
  assert.ok(bg.match(/const HOST_MIN_VERSION = '([^']+)'/), 'HOST_MIN_VERSION not found');
});

test('manifest: ID matches install.sh', () => {
  const install = readFileSync(join(ROOT, 'install.sh'), 'utf8');
  assert.equal(install.match(/^EXT_ID="([^"]+)"/m)?.[1], manifest.browser_specific_settings.gecko.id);
});

test('manifest: only nativeMessaging, and every referenced file exists', () => {
  assert.deepEqual(manifest.permissions, ['nativeMessaging']);
  assert.equal(manifest.host_permissions, undefined);
  const files = [
    ...manifest.background.scripts,
    manifest.options_ui.page,
    ...manifest.content_scripts.flatMap((c) => [...(c.js ?? []), ...(c.css ?? [])]),
  ];
  for (const f of files) assert.ok(existsSync(join(EXT, f)), `missing ${f}`);
});

test('i18n: default locale is English and every locale has the same keys and placeholders', () => {
  assert.equal(manifest.default_locale, 'en');
  assert.ok(locales.en, 'missing _locales/en');
  assert.ok(locales.it, 'missing _locales/it');
  const keys = Object.keys(locales.en).sort();
  for (const [lang, msgs] of Object.entries(locales)) {
    assert.deepEqual(Object.keys(msgs).sort(), keys, `${lang}: keys differ from en`);
    for (const k of keys) {
      assert.equal(typeof msgs[k].message, 'string', `${lang}.${k}: missing message`);
      assert.ok(msgs[k].message.trim(), `${lang}.${k}: empty message`);
      assert.match(k, /^[A-Za-z0-9_]+$/, `${k}: invalid key name`);
      assert.deepEqual(placeholders(msgs[k].message), placeholders(locales.en[k].message), `${lang}.${k}: placeholders differ from en`);
    }
  }
});

test('i18n: every key used in the code and manifest exists, and none is unused', () => {
  const used = new Set();
  for (const file of sources) {
    const src = readFileSync(file, 'utf8');
    for (const [, k] of src.matchAll(/['"]((?:err|overlay|setup|ext)[A-Z][A-Za-z0-9]*)['"]/g)) used.add(k);
  }
  for (const file of walk(join(EXT, 'lib')).filter((f) => f.endsWith('.js'))) {
    for (const [, k] of readFileSync(file, 'utf8').matchAll(/['"](err[A-Z][A-Za-z0-9]*)['"]/g)) used.add(k);
  }
  for (const [, k] of JSON.stringify(manifest).matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) used.add(k);

  const missing = [...used].filter((k) => !(k in locales.en));
  assert.deepEqual(missing, [], `keys used but not defined: ${missing.join(', ')}`);
  const unused = Object.keys(locales.en).filter((k) => !used.has(k));
  assert.deepEqual(unused, [], `keys defined but never used: ${unused.join(', ')}`);
});

test('i18n: no hard-coded Italian left in the extension code', () => {
  const italian = /[àèéìòù]|\b(non|della|delle|il|che|una|sul|dal|nel|errore|telefono)\b/i;
  for (const file of sources) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      assert.ok(!italian.test(line), `${relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
    });
  }
});

test('extension: every relative import points to an existing file', () => {
  for (const file of walk(EXT).filter((f) => f.endsWith('.js'))) {
    const src = readFileSync(file, 'utf8');
    for (const [, spec] of src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      assert.ok(spec.startsWith('.'), `${relative(ROOT, file)}: non-relative import '${spec}'`);
      assert.ok(existsSync(resolve(dirname(file), spec)), `${relative(ROOT, file)}: '${spec}' does not exist`);
    }
  }
});

test('extension: no remote code or eval', () => {
  for (const file of sources) {
    const src = readFileSync(file, 'utf8');
    const rel = relative(ROOT, file);
    assert.ok(!/\beval\s*\(/.test(src), `${rel}: eval`);
    assert.ok(!/new\s+Function\s*\(/.test(src), `${rel}: new Function`);
    assert.ok(!/<script[^>]+src=["']https?:/i.test(src), `${rel}: remote script`);
    assert.ok(!/import\s*\(\s*['"]https?:/.test(src), `${rel}: remote import`);
  }
});

test('qr: produces an SVG data URI', () => {
  const uri = qrDataUri('FIDO:/1234567890');
  assert.ok(uri.startsWith('data:image/svg+xml;base64,'));
  const svg = atob(uri.split(',')[1]);
  assert.match(svg, /^<svg[\s>]/);
  assert.match(svg, /<\/svg>$/);
});
