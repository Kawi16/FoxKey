import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64u, concat, equal, hex, unb64u, utf8 } from '../extension/lib/bytes.js';
import * as cbor from '../extension/lib/cbor.js';

const h = (s) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

test('bytes: base64url round trip, including - and _', () => {
  for (const len of [0, 1, 2, 3, 31, 32, 33, 255]) {
    const b = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 251) & 0xff);
    assert.deepEqual(unb64u(b64u(b)), b);
  }
  assert.equal(b64u(h('fbff')), '-_8');
  assert.equal(b64u(utf8('ab')), 'YWI');
});

test('bytes: unb64u rejects invalid input', () => {
  assert.throws(() => unb64u('ab+c'), TypeError);
  assert.throws(() => unb64u('ab=='), TypeError);
  assert.throws(() => unb64u(42), TypeError);
});

test('bytes: equal, concat, hex', () => {
  assert.ok(equal(h('0102'), h('0102')));
  assert.ok(!equal(h('0102'), h('0103')));
  assert.ok(!equal(h('01'), h('0100')));
  assert.equal(hex(concat(h('00'), h('ff10'), new Uint8Array(0))), '00ff10');
});

test('cbor: RFC 8949 test vectors', () => {
  const vectors = [
    [0, '00'], [1, '01'], [23, '17'], [24, '1818'], [100, '1864'], [1000, '1903e8'],
    [1000000, '1a000f4240'], [1000000000000, '1b000000e8d4a51000'],
    [-1, '20'], [-10, '29'], [-100, '3863'], [-1000, '3903e7'],
    [false, 'f4'], [true, 'f5'], [null, 'f6'],
    ['', '60'], ['a', '6161'], ['IETF', '6449455446'], ['ü', '62c3bc'],
    [new Uint8Array(0), '40'], [h('01020304'), '4401020304'],
    [[], '80'], [[1, 2, 3], '83010203'], [[1, [2, 3], [4, 5]], '8301820203820405'],
  ];
  for (const [v, want] of vectors) {
    assert.equal(hex(cbor.encode(v)), want, `encode(${String(v)})`);
    assert.deepEqual(cbor.decode(h(want)), v, `decode(${want})`);
  }
  assert.equal(hex(cbor.encode(18446744073709551615n)), '1bffffffffffffffff');
  assert.equal(cbor.decode(h('1bffffffffffffffff')), 18446744073709551615n);
});

test('cbor: map keys use CTAP2 canonical order', () => {
  const m = new Map([['b', 1], [10, 2], ['aa', 3], [-1, 4], [1, 5]]);
  assert.equal(hex(cbor.encode(m)), 'a5' + '0105' + '0a02' + '2004' + '616201' + '62616103');
  assert.equal(hex(cbor.encode({ 3: 4, 1: 2 })), 'a201020304');
});

test('cbor: decode returns a Map and honours allowTrailing', () => {
  const m = cbor.decode(h('a201020304'));
  assert.ok(m instanceof Map);
  assert.equal(m.get(1), 2);
  assert.deepEqual(cbor.decode(h('0102'), { allowTrailing: true }), { value: 1, length: 1 });
});

test('cbor: malformed input is rejected', () => {
  assert.throws(() => cbor.decode(h('0102')), /trailing bytes/);
  assert.throws(() => cbor.decode(h('19')), /truncated/);
  assert.throws(() => cbor.decode(h('44010203')), /truncated/);
  assert.throws(() => cbor.decode(h('5f')), /indefinite/);
  assert.throws(() => cbor.decode(h('9bffffffffffffffff')), /too long/);
  assert.throws(() => cbor.decode(h('62c328')));
  assert.throws(() => cbor.decode(h('81'.repeat(40) + '00')), /nesting/);
  assert.throws(() => cbor.encode(1.5), TypeError);
});
