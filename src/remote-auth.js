/**
 * Discord remote login over QR codes (`ttycord login --qr`).
 *
 * This is the same flow the official mobile app drives: the terminal opens a
 * WebSocket to Discord's remote-auth gateway, proves ownership of a freshly
 * generated RSA-2048 key, and displays `https://discord.com/ra/<fingerprint>`
 * as a QR code. Scanning it with the phone app and confirming the prompt sends
 * an encrypted ticket back; exchanging that ticket returns an encrypted user
 * token, which we decrypt locally.
 *
 * Nothing leaves the machine except the public key and the ticket. The private
 * key and the token stay in memory until the caller persists the token with
 * the usual 0600 config writer.
 */

import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';

import { encodeQr } from './qr.js';
import {
  SEC_CH_UA_PLATFORM,
  USER_AGENT,
  acceptLanguage,
  discordLocale,
  encodeSuperProperties,
  secChUa,
  timezone,
} from './protocol/properties.js';
import { cookieHeader, sessionHeaders } from './session.js';

export const REMOTE_AUTH_URL = 'wss://remote-auth-gateway.discord.gg/?v=2';
export const REMOTE_AUTH_ORIGIN = 'https://discord.com';
export const TICKET_EXCHANGE_PATH = '/api/v10/users/@me/remote-auth/login';

const MAX_RECONNECTS = 3;

const RSA_OPTIONS = { modulusLength: 2048, publicExponent: 0x10001 };

/**
 * Headers a Chrome tab sends when it opens the remote-auth socket. The caller
 * can add proxy routing hints (never Discord-facing headers) on top.
 */
export function remoteAuthGatewayHeaders(extra = {}) {
  return {
    'User-Agent': USER_AGENT,
    'Accept-Language': acceptLanguage(),
    Origin: REMOTE_AUTH_ORIGIN,
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    ...extra,
  };
}

function ticketHeaders(remoteFingerprint = '') {
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: '*/*',
    'Accept-Language': acceptLanguage(),
    'Accept-Encoding': 'gzip, deflate, br',
    'Content-Type': 'application/json',
    'X-Super-Properties': encodeSuperProperties(),
    'X-Discord-Locale': discordLocale(),
    'X-Discord-Timezone': timezone(),
    'X-Debug-Options': 'bugReporterEnabled',
    Referer: `${REMOTE_AUTH_ORIGIN}/login`,
    Origin: REMOTE_AUTH_ORIGIN,
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    Priority: 'u=1, i',
    'Sec-Ch-Ua': secChUa(),
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': SEC_CH_UA_PLATFORM,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  };
  if (remoteFingerprint) headers['X-Fingerprint'] = remoteFingerprint;
  const cookie = cookieHeader();
  if (cookie) headers.Cookie = cookie;
  Object.assign(headers, sessionHeaders());
  return headers;
}

function oaepDecrypt(privateKey, encoded) {
  if (typeof encoded !== 'string' || !encoded) throw new Error('missing encrypted payload');
  return crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    Buffer.from(encoded, 'base64'),
  );
}

function isCaptchaChallenge(data) {
  return Boolean(
    data &&
      typeof data === 'object' &&
      (data.captcha_key || data.captcha_sitekey || data.captcha_service),
  );
}

/**
 * One remote-login attempt.
 *
 * Events:
 *   status   ({ message })
 *   qr       ({ modules, version })
 *   user     ({ id, discriminator, avatar, username })
 *   cancelled()
 *   token    (token)  — emitted right before `start()` resolves
 *
 * `start()` resolves with the token string, or '' when the user cancels in the
 * app. Failures reject. The caller drives rendering through `qr`.
 */
export class RemoteAuthLogin extends EventEmitter {
  constructor({
    restUrl = REMOTE_AUTH_ORIGIN,
    gatewayUrl = REMOTE_AUTH_URL,
    gatewayHeaders = {},
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    debug = null,
    connectTimeout = 20_000,
    helloTimeout = 20_000,
    maxReconnects = MAX_RECONNECTS,
  } = {}) {
    super();
    this.restUrl = String(restUrl || REMOTE_AUTH_ORIGIN).replace(/\/$/, '');
    this.gatewayUrl = gatewayUrl;
    this.gatewayHeaders = gatewayHeaders;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.debug = debug;
    this.connectTimeout = connectTimeout;
    this.helloTimeout = helloTimeout;
    this.maxReconnects = maxReconnects;

    this.privateKey = null;
    this.encodedPublicKey = '';
    this.expectedFingerprint = '';
    this.remoteFingerprint = '';

    this.socket = null;
    this.started = false;
    this.finished = false;
    this.heartbeatInterval = 0;
    this.heartbeatPending = false;
    this.heartbeatTimer = null;
    this.connectTimer = null;
    this.helloTimer = null;
    this.reconnectTimer = null;
    this.reconnects = 0;
    this.resolve = null;
    this.reject = null;
  }

  start() {
    if (this.started) throw new Error('remote auth has already started');
    this.started = true;

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', RSA_OPTIONS);
    this.privateKey = privateKey;
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    this.encodedPublicKey = spki.toString('base64');
    this.expectedFingerprint = crypto.createHash('sha256').update(spki).digest('base64url');

    const promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.connect();
    return promise;
  }

  /** Abort from the terminal side. The promise resolves with ''. */
  cancel() {
    if (this.finished) return;
    this.emit('cancelled');
    this.finish('');
  }

  connect() {
    if (this.finished) return;
    this.emit('status', { message: 'Connecting to the remote-auth gateway…' });

    let socket;
    try {
      socket = new this.WebSocketImpl(this.gatewayUrl, {
        headers: remoteAuthGatewayHeaders(this.gatewayHeaders),
      });
    } catch (error) {
      this.fail(new Error(`could not open the remote-auth gateway: ${error.message}`));
      return;
    }
    this.socket = socket;
    this.opened = false;

    this.connectTimer = setTimeout(() => {
      if (this.finished || socket !== this.socket) return;
      this.reconnectOrFail('remote-auth connection timed out');
    }, this.connectTimeout);
    this.connectTimer.unref?.();

    socket.addEventListener('open', () => {
      if (socket !== this.socket) return;
      this.opened = true;
      this.clearConnectTimer();
      this.helloTimer = setTimeout(() => {
        if (this.finished || socket !== this.socket) return;
        this.reconnectOrFail('remote-auth gateway did not send hello');
      }, this.helloTimeout);
      this.helloTimer.unref?.();
      this.debug?.('remote-auth socket open');
    });

    socket.addEventListener('message', (event) => {
      if (socket !== this.socket) return;
      const text = typeof event.data === 'string' ? event.data : String(event.data);
      this.handleMessage(text);
    });

    socket.addEventListener('error', () => {
      this.debug?.('remote-auth socket error');
    });

    socket.addEventListener('close', (event) => {
      if (socket !== this.socket) return;
      this.socket = null;
      this.stopHeartbeat();
      this.clearHandshakeTimers();
      if (this.finished) return;
      this.debug?.(`remote-auth closed code=${event?.code} reason=${event?.reason || ''}`);
      if (event?.code === 4003) {
        this.reconnectOrFail('remote-auth session expired');
        return;
      }
      this.fail(new Error(`remote-auth connection closed (${event?.code || 'no code'})`));
    });
  }

  handleMessage(text) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      this.debug?.('remote-auth sent invalid JSON');
      return;
    }
    if (!value || typeof value !== 'object') return;

    switch (value.op) {
      case 'hello':
        this.onHello(value);
        break;
      case 'nonce_proof':
        this.onNonceProof(value);
        break;
      case 'pending_remote_init':
        this.onPendingRemoteInit(value);
        break;
      case 'pending_ticket':
        this.onPendingTicket(value);
        break;
      case 'pending_login':
        this.onPendingLogin(value);
        break;
      case 'cancel':
        this.emit('cancelled');
        this.finish('');
        break;
      case 'heartbeat_ack':
        this.heartbeatPending = false;
        break;
      default:
        break;
    }
  }

  onHello(value) {
    this.clearHelloTimer();
    const interval = Number(value.heartbeat_interval);
    this.heartbeatInterval = Number.isFinite(interval) && interval > 0 ? interval : 40_000;
    this.emit('status', { message: 'Exchanging keys with Discord…' });
    this.send({ op: 'init', encoded_public_key: this.encodedPublicKey });
    this.startHeartbeat();
  }

  onNonceProof(value) {
    let proof;
    try {
      proof = oaepDecrypt(this.privateKey, value.encrypted_nonce).toString('base64url');
    } catch (error) {
      this.fail(new Error(`could not decrypt the remote-auth nonce: ${error.message}`));
      return;
    }
    this.send({ op: 'nonce_proof', nonce: proof });
  }

  onPendingRemoteInit(value) {
    const fingerprint = String(value.fingerprint || '');
    if (!fingerprint || fingerprint !== this.expectedFingerprint) {
      this.fail(new Error('remote-auth fingerprint did not match the generated key'));
      return;
    }
    this.remoteFingerprint = fingerprint;
    // A successful fingerprint proves the gateway accepted this key, so a
    // later 4003 starts a fresh reconnect budget.
    this.reconnects = 0;
    const url = `${REMOTE_AUTH_ORIGIN}/ra/${fingerprint}`;
    let qr;
    try {
      qr = encodeQr(url);
    } catch (error) {
      this.fail(new Error(`could not build the login QR code: ${error.message}`));
      return;
    }
    this.emit('qr', { modules: qr.modules, version: qr.version });
    this.emit('status', { message: 'Scan the QR code in the Discord mobile app.' });
  }

  onPendingTicket(value) {
    let payload;
    try {
      payload = oaepDecrypt(this.privateKey, value.encrypted_user_payload).toString('utf8');
    } catch (error) {
      this.fail(new Error(`could not decrypt the remote-auth user payload: ${error.message}`));
      return;
    }
    // `id:discriminator:avatar:username`; the username is the remainder so a
    // colon inside it cannot truncate the value.
    const first = payload.indexOf(':');
    const second = payload.indexOf(':', first + 1);
    const third = payload.indexOf(':', second + 1);
    if (first < 0 || second < 0 || third < 0) {
      this.fail(new Error('remote-auth sent an unexpected user payload'));
      return;
    }
    const user = {
      id: payload.slice(0, first),
      discriminator: payload.slice(first + 1, second),
      avatar: payload.slice(second + 1, third),
      username: payload.slice(third + 1),
    };
    this.emit('user', user);
    this.emit('status', { message: `Confirm the login for ${user.username} in the app.` });
  }

  onPendingLogin(value) {
    const ticket = String(value.ticket || '');
    if (!ticket) {
      this.fail(new Error('remote-auth sent an empty ticket'));
      return;
    }
    this.emit('status', { message: 'Fetching the token…' });
    // The ticket is single-use; close the socket before touching REST.
    this.closeSocket();
    this.exchangeTicket(ticket)
      .then((token) => {
        this.emit('token', token);
        this.finish(token);
      })
      .catch((error) => this.fail(error));
  }

  async exchangeTicket(ticket) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is not available');
    const url = `${this.restUrl}${TICKET_EXCHANGE_PATH}`;
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: ticketHeaders(this.remoteFingerprint),
        body: JSON.stringify({ ticket }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new Error(`ticket exchange failed: ${error.message}`);
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      if (isCaptchaChallenge(data)) {
        throw new Error(
          'Discord requires captcha verification, so QR login cannot finish here. ' +
            'Use `ttycord login --token` instead.',
        );
      }
      const message = data?.message || response.statusText || 'request failed';
      throw new Error(`ticket exchange failed (${response.status}): ${message}`);
    }
    const encrypted = data?.encrypted_token;
    if (!encrypted) throw new Error('ticket exchange returned no token');
    try {
      return oaepDecrypt(this.privateKey, encrypted).toString('utf8');
    } catch (error) {
      throw new Error(`could not decrypt the token: ${error.message}`);
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatPending = false;
    const tick = () => {
      if (this.finished) return;
      if (this.heartbeatPending) {
        this.reconnectOrFail('remote-auth heartbeat was not acknowledged');
        return;
      }
      this.send({ op: 'heartbeat' });
      this.heartbeatPending = true;
      this.heartbeatTimer = setTimeout(tick, this.heartbeatInterval);
      this.heartbeatTimer.unref?.();
    };
    this.heartbeatTimer = setTimeout(tick, this.heartbeatInterval);
    this.heartbeatTimer.unref?.();
  }

  reconnectOrFail(reason) {
    if (this.finished) return;
    this.closeSocket();
    this.reconnects += 1;
    if (this.reconnects > this.maxReconnects) {
      this.fail(new Error(`${reason}; gave up after ${this.maxReconnects} reconnects`));
      return;
    }
    this.emit('status', {
      message: `${reason}. Reconnecting (${this.reconnects}/${this.maxReconnects})…`,
    });
    this.heartbeatPending = false;
    this.remoteFingerprint = '';
    this.reconnectTimer = setTimeout(() => {
      if (!this.finished) this.connect();
    }, 1_000);
    this.reconnectTimer.unref?.();
  }

  send(payload) {
    if (!this.socket || this.socket.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(payload));
    } catch (error) {
      this.debug?.(`remote-auth send failed: ${error.message}`);
    }
  }

  closeSocket() {
    this.stopHeartbeat();
    this.clearHandshakeTimers();
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      socket.close();
    } catch {
      /* already closing */
    }
  }

  clearConnectTimer() {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  clearHelloTimer() {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;
  }

  clearHandshakeTimers() {
    this.clearConnectTimer();
    this.clearHelloTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.heartbeatPending = false;
  }

  finish(token) {
    if (this.finished) return;
    this.finished = true;
    this.clearHandshakeTimers();
    this.stopHeartbeat();
    this.closeSocket();
    const resolve = this.resolve;
    this.resolve = null;
    this.reject = null;
    resolve?.(token);
  }

  fail(error) {
    if (this.finished) return;
    this.finished = true;
    this.clearHandshakeTimers();
    this.stopHeartbeat();
    this.closeSocket();
    const reject = this.reject;
    this.resolve = null;
    this.reject = null;
    reject?.(error instanceof Error ? error : new Error(String(error)));
  }
}
