import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validRpId } from '../extension/lib/rpid.js';

test('rpid: accepts the same host and registrable parent domains', () => {
  assert.ok(validRpId('example.com', 'example.com'));
  assert.ok(validRpId('example.com', 'login.example.com'));
  assert.ok(validRpId('Example.COM', 'login.example.com'));
  assert.ok(validRpId('example.co.uk', 'www.example.co.uk'));
  assert.ok(validRpId('localhost', 'localhost'));
  assert.ok(validRpId('alice.github.io', 'alice.github.io'));
});

test('rpid: rejects unrelated domains, TLDs and public suffixes', () => {
  assert.ok(!validRpId('evil.com', 'example.com'));
  assert.ok(!validRpId('ample.com', 'example.com'));
  assert.ok(!validRpId('login.example.com', 'example.com'));
  assert.ok(!validRpId('com', 'example.com'));
  assert.ok(!validRpId('co.uk', 'example.co.uk'));
  assert.ok(!validRpId('github.io', 'alice.github.io'));
  assert.ok(!validRpId('vercel.app', 'x.vercel.app'));
});

test('rpid: rejects IPs other than the host and invalid values', () => {
  assert.ok(validRpId('127.0.0.1', '127.0.0.1'));
  assert.ok(!validRpId('0.1', '127.0.0.1'));
  assert.ok(!validRpId('', 'example.com'));
  assert.ok(!validRpId(undefined, 'example.com'));
  assert.ok(!validRpId('a'.repeat(254), 'example.com'));
  assert.ok(!validRpId('.example.com', 'x.example.com'));
});
