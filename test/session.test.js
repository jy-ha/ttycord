import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  captureCookies,
  cookieHeader,
  describeSession,
  identifySessionProperties,
  loadSession,
  noteReadySession,
  refreshSession,
  saveSession,
  sessionHeaders,
} from '../src/session.js';
import { discordHeaders } from '../src/protocol/rest.js';

function withSessionDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttycord-session-'));
  const previous = process.env.TTYCORD_CONFIG_DIR;
  process.env.TTYCORD_CONFIG_DIR = dir;
  loadSession();
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      // Reset the in-memory state while the temp directory is still current,
      // so tests never read the real user's session file.
      loadSession();
      if (previous === undefined) delete process.env.TTYCORD_CONFIG_DIR;
      else process.env.TTYCORD_CONFIG_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function cookieResponse(lines) {
  return { headers: { getSetCookie: () => lines } };
}

test('a missing session file starts empty', () =>
  withSessionDir(() => {
    assert.deepEqual(describeSession(), {
      cookies: 0,
      fingerprint: false,
      installationId: false,
    });
    assert.equal(cookieHeader(), '');
    assert.deepEqual(sessionHeaders(), {});
  }));

test('captured cookies are scoped to Discord hosts and paths', () =>
  withSessionDir(() => {
    const added = captureCookies(
      cookieResponse([
        '__dcfduid=abc123; Path=/; Max-Age=157680000',
        '__sdcfduid=def456; Domain=.discord.com; Path=/; HttpOnly',
        '_cfuvid=ghi789; Domain=discord.com; Path=/api; Secure',
        'unrelated=1; Domain=example.com; Path=/',
      ]),
      'https://discord.com/app',
    );
    assert.equal(added, 3, 'the example.com cookie is dropped');

    const root = cookieHeader('https://discord.com/api/v9/users/@me');
    assert.match(root, /__dcfduid=abc123/);
    assert.match(root, /__sdcfduid=def456/);

    const scoped = cookieHeader('https://discord.com/app');
    assert.doesNotMatch(scoped, /_cfuvid/, 'path /api does not match /app');

    assert.equal(cookieHeader('https://gateway.discord.gg'), '', 'gateway.discord.gg is a different host');
  }));

test('host-only cookies survive a loopback bootstrap URL', () =>
  withSessionDir(() => {
    captureCookies(
      cookieResponse(['__dcfduid=abc123; Path=/; Max-Age=157680000']),
      'http://127.0.0.1:4567/app',
    );
    assert.match(cookieHeader('https://discord.com/api/v9'), /__dcfduid=abc123/);
  }));

test('expired cookies are dropped', () =>
  withSessionDir(() => {
    const added = captureCookies(
      cookieResponse(['session=gone; Path=/; Max-Age=0']),
      'https://discord.com/app',
    );
    assert.equal(added, 0);
    assert.equal(cookieHeader(), '');
  }));

test('refreshSession stores the fingerprint and sends the existing one', () =>
  withSessionDir(async () => {
    const seen = [];
    const state = await refreshSession({
      fetchImpl: async (url, options) => {
        seen.push(options.headers);
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ['_cfuvid=next; Domain=discord.com; Path=/'] },
          json: async () => ({ fingerprint: '1580561511196270725.Pgmuxaftk4p3sYNEAc9gQFg2Dq0' }),
        };
      },
    });
    assert.equal(state.fingerprint, '1580561511196270725.Pgmuxaftk4p3sYNEAc9gQFg2Dq0');
    assert.match(seen[0]['User-Agent'], /Chrome\/154/);
    assert.equal(seen[0].Referer, 'https://discord.com/');
    assert.equal(seen[0]['Sec-Fetch-Site'], 'same-origin');

    await refreshSession({
      fetchImpl: async (url, options) => {
        seen.push(options.headers);
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => [] },
          json: async () => ({ fingerprint: 'unused' }),
        };
      },
    });
    assert.equal(seen[1]['X-Fingerprint'], '1580561511196270725.Pgmuxaftk4p3sYNEAc9gQFg2Dq0');
    assert.match(seen[1].Cookie, /_cfuvid=next/);
  }));

test('invalid identifiers from the network are ignored', () =>
  withSessionDir(async () => {
    const state = await refreshSession({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { getSetCookie: () => [] },
        json: async () => ({ fingerprint: 'not a valid identifier' }),
      }),
    });
    assert.equal(state.fingerprint, '');
  }));

test('READY installation ids are persisted and sent on later requests', () =>
  withSessionDir(async () => {
    assert.equal(
      noteReadySession({ apex_experiments: { installation: 'installation-id-123' } }),
      true,
    );
    assert.equal(
      noteReadySession({ apex_experiments: { installation: 'installation-id-123' } }),
      false,
      'the same id is not reported twice',
    );
    assert.deepEqual(identifySessionProperties(), { installation_id: 'installation-id-123' });
    assert.deepEqual(sessionHeaders(), { 'X-Installation-ID': 'installation-id-123' });

    saveSession();
    loadSession();
    assert.deepEqual(describeSession(), {
      cookies: 0,
      fingerprint: false,
      installationId: true,
    });
  }));

test('cookies and identifiers survive a restart and reach Discord headers', () =>
  withSessionDir(async () => {
    captureCookies(
      cookieResponse(['__dcfduid=abc123; Path=/; Max-Age=157680000']),
      'https://discord.com/app',
    );
    await refreshSession({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { getSetCookie: () => [] },
        json: async () => ({ fingerprint: 'fingerprint-value-123' }),
      }),
    });
    noteReadySession({ apex_experiments: { installation: 'installation-id-123' } });
    saveSession();

    loadSession();
    const headers = discordHeaders({ token: 'x' });
    assert.match(headers.Cookie, /__dcfduid=abc123/);
    assert.equal(headers['X-Installation-ID'], 'installation-id-123');
    assert.ok(headers['X-Super-Properties']);
  }));

test('session files are private and never contain the token', () =>
  withSessionDir((dir) => {
    captureCookies(cookieResponse(['__dcfduid=abc123; Path=/']), 'https://discord.com/app');
    saveSession();
    const file = path.join(dir, 'session.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /token/i);
    assert.match(text, /__dcfduid/);
  }));
