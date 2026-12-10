import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  REMOTE_AUTH_ORIGIN,
  RemoteAuthLogin,
  remoteAuthGatewayHeaders,
} from '../src/remote-auth.js';

class FakeWebSocket extends EventTarget {
  static reset() {
    FakeWebSocket.instances = [];
  }

  static latest() {
    return FakeWebSocket.instances.at(-1);
  }

  constructor(url, options = {}) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = 3;
    this.closed = true;
    if (this.socket) this.socket = null;
    this.dispatchEvent(new Event('close'));
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  message(payload) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

FakeWebSocket.instances = [];

function oaepPublic(spki, plaintext) {
  const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return crypto
    .publicEncrypt(
      { key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(plaintext),
    )
    .toString('base64');
}

function fingerprintOf(spki) {
  return crypto.createHash('sha256').update(spki).digest('base64url');
}

function capture(login) {
  const events = { status: [], qr: [], user: [], cancelled: 0, token: [] };
  login.on('status', (event) => events.status.push(event.message));
  login.on('qr', (event) => events.qr.push(event));
  login.on('user', (event) => events.user.push(event));
  login.on('cancelled', () => {
    events.cancelled += 1;
  });
  login.on('token', (token) => events.token.push(token));
  return events;
}

function startWithHello(options = {}) {
  FakeWebSocket.reset();
  const login = new RemoteAuthLogin({
    gatewayUrl: 'wss://remote-auth-gateway.discord.gg/?v=2',
    gatewayHeaders: { 'X-Spoof-Host': 'remote-auth-gateway.discord.gg' },
    WebSocketImpl: FakeWebSocket,
    ...options,
  });
  const events = capture(login);
  const promise = login.start();
  const socket = FakeWebSocket.latest();
  socket.open();
  socket.message({ op: 'hello', heartbeat_interval: 60_000 });
  const init = socket.sent.find((message) => message.op === 'init');
  assert.ok(init, 'init was sent after hello');
  const spki = Buffer.from(init.encoded_public_key, 'base64');
  return { login, events, promise, socket, spki, fingerprint: fingerprintOf(spki) };
}

test('remote gateway headers look like the web client', () => {
  const headers = remoteAuthGatewayHeaders({ 'X-Spoof-Host': 'remote-auth-gateway.discord.gg' });
  assert.equal(headers.Origin, REMOTE_AUTH_ORIGIN);
  assert.equal(headers['Cache-Control'], 'no-cache');
  assert.equal(headers.Pragma, 'no-cache');
  assert.match(headers['User-Agent'], /Chrome/);
  assert.ok(headers['Accept-Language']);
  assert.equal(headers['X-Spoof-Host'], 'remote-auth-gateway.discord.gg');
});

test('completes the remote-auth handshake and returns the decrypted token', async () => {
  const calls = [];
  const { login, events, promise, socket, spki, fingerprint } = startWithHello({
    restUrl: 'http://127.0.0.1:9999/',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ encrypted_token: oaepPublic(spki, 'mfa.token') }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(socket.url, 'wss://remote-auth-gateway.discord.gg/?v=2');
  assert.equal(socket.options.headers['X-Spoof-Host'], 'remote-auth-gateway.discord.gg');
  assert.equal(socket.options.headers.Origin, REMOTE_AUTH_ORIGIN);

  const nonce = Buffer.from('nonce-value');
  socket.message({ op: 'nonce_proof', encrypted_nonce: oaepPublic(spki, nonce) });
  assert.equal(socket.sent.at(-1).op, 'nonce_proof');
  assert.equal(socket.sent.at(-1).nonce, nonce.toString('base64url'));

  socket.message({ op: 'pending_remote_init', fingerprint });
  assert.equal(events.qr.length, 1);
  assert.ok(events.qr[0].modules.length > 20);
  assert.equal(events.qr[0].version, 5);

  socket.message({
    op: 'pending_ticket',
    encrypted_user_payload: oaepPublic(spki, '42:0:abc123:alice:the:user'),
  });
  assert.deepEqual(events.user[0], {
    id: '42',
    discriminator: '0',
    avatar: 'abc123',
    username: 'alice:the:user',
  });

  socket.message({ op: 'pending_login', ticket: 'ticket-1' });
  const token = await promise;
  assert.equal(token, 'mfa.token');
  assert.deepEqual(events.token, ['mfa.token']);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:9999/api/v10/users/@me/remote-auth/login');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body), { ticket: 'ticket-1' });
  const headers = calls[0].options.headers;
  assert.equal(headers['X-Fingerprint'], fingerprint);
  assert.equal(headers.Origin, REMOTE_AUTH_ORIGIN);
  assert.equal(headers.Referer, `${REMOTE_AUTH_ORIGIN}/login`);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.ok(login.finished);
});

test('rejects a fingerprint that does not match the generated key', async () => {
  const { promise, socket } = startWithHello();
  socket.message({ op: 'pending_remote_init', fingerprint: 'wrong-fingerprint' });
  await assert.rejects(promise, /fingerprint did not match/);
});

test('cancel resolves with an empty token and emits cancelled', async () => {
  const { login, events, promise, socket } = startWithHello();
  assert.ok(socket);
  login.cancel();
  assert.equal(await promise, '');
  assert.equal(events.cancelled, 1);
});

test('reports a captcha challenge instead of a raw failure', async () => {
  const { promise, socket, spki, fingerprint } = startWithHello({
    fetchImpl: async () =>
      new Response(JSON.stringify({ captcha_key: ['captcha-required'], captcha_service: 'hcaptcha' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  });
  socket.message({ op: 'pending_remote_init', fingerprint });
  socket.message({ op: 'pending_login', ticket: 'ticket-2' });
  await assert.rejects(promise, /requires captcha verification/);
  assert.ok(spki);
});

test('rejects an empty ticket and a token response without encrypted_token', async () => {
  {
    const { promise, socket, fingerprint } = startWithHello();
    socket.message({ op: 'pending_remote_init', fingerprint });
    socket.message({ op: 'pending_login', ticket: '' });
    await assert.rejects(promise, /empty ticket/);
  }
  {
    const { promise, socket, spki, fingerprint } = startWithHello({
      fetchImpl: async () =>
        new Response(JSON.stringify({ token: 'plaintext' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    socket.message({ op: 'pending_remote_init', fingerprint });
    socket.message({ op: 'pending_login', ticket: 'ticket-3' });
    await assert.rejects(promise, /returned no token/);
    assert.ok(spki);
  }
});

test('exchanges through discord.com when no proxy URL is given', async () => {
  const calls = [];
  const { promise, socket, spki, fingerprint } = startWithHello({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ encrypted_token: oaepPublic(spki, 'tok') }), {
        status: 200,
      });
    },
  });
  socket.message({ op: 'pending_remote_init', fingerprint });
  socket.message({ op: 'pending_login', ticket: 'ticket-4' });
  assert.equal(await promise, 'tok');
  assert.equal(calls[0].url, 'https://discord.com/api/v10/users/@me/remote-auth/login');
});
