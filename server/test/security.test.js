import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, hashSessionToken, newSessionToken } from '../src/security.js';

test('password hashes verify without storing the original password', async () => {
  const password = 'SEEN-local-test-password-2026';
  const encoded = await hashPassword(password);
  assert.notEqual(encoded, password);
  assert.equal(await verifyPassword(password, encoded), true);
  assert.equal(await verifyPassword('not-the-password', encoded), false);
});

test('session tokens are random and are stored as one-way hashes', () => {
  const first = newSessionToken();
  const second = newSessionToken();
  assert.notEqual(first, second);
  assert.equal(hashSessionToken(first).length, 64);
  assert.notEqual(hashSessionToken(first), first);
});
