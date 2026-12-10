import test from 'node:test';
import assert from 'node:assert/strict';

import { USAGE, loginMode } from '../src/cli.js';

test('login defaults to QR unless another source is explicit', () => {
  assert.equal(loginMode({}, {}), 'qr');
  assert.equal(loginMode({ qr: true }, {}), 'qr');
  assert.equal(loginMode({ qr: true, token: 'abc' }, {}), 'qr');
  assert.equal(loginMode({ token: 'abc' }, {}), 'token');
  assert.equal(loginMode({ token: '   ' }, {}), 'qr');
  assert.equal(loginMode({}, { DISCORD_TOKEN: 'env-token' }), 'token');
  assert.equal(loginMode({ local: true }, {}), 'local');
  assert.equal(loginMode({ local: true }, { DISCORD_TOKEN: 'env-token' }), 'token');
});

test('usage advertises the QR default and the local fallback', () => {
  assert.match(USAGE, /ttycord login\s+log in by scanning a QR code/);
  assert.match(USAGE, /ttycord login --local\s+find a token in the desktop client/);
  assert.match(USAGE, /ttycord login --token T\s+save a token directly/);
});
