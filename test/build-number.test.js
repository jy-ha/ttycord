import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  fetchBuildNumber,
  parseBuildNumber,
  refreshClientBuildNumber,
} from '../src/build-number.js';
import {
  CLIENT_BUILD_NUMBER,
  setClientBuildNumber,
  superProperties,
} from '../src/protocol/properties.js';
import { loadConfig, saveConfig } from '../src/store.js';

function withConfigDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttycord-build-'));
  const previousDir = process.env.TTYCORD_CONFIG_DIR;
  const previousBuild = process.env.DISCORD_CLIENT_BUILD_NUMBER;
  process.env.TTYCORD_CONFIG_DIR = dir;
  delete process.env.DISCORD_CLIENT_BUILD_NUMBER;
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (previousDir === undefined) delete process.env.TTYCORD_CONFIG_DIR;
      else process.env.TTYCORD_CONFIG_DIR = previousDir;
      if (previousBuild === undefined) delete process.env.DISCORD_CLIENT_BUILD_NUMBER;
      else process.env.DISCORD_CLIENT_BUILD_NUMBER = previousBuild;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

const html = (value) =>
  `<script>window.GLOBAL_ENV = {"BUILD_NUMBER":"${value}","RELEASE_CHANNEL":"stable"};</script>`;

test('parseBuildNumber reads the plain and JSON-escaped forms', () => {
  assert.equal(parseBuildNumber(html('690964')), 690964);
  assert.equal(
    parseBuildNumber('{"html":"<script>{\\"BUILD_NUMBER\\":\\"701234\\"}</script>"}'),
    701234,
  );
  assert.equal(parseBuildNumber('BUILD_NUMBER: 12'), 0);
  assert.equal(parseBuildNumber(''), 0);
  assert.equal(parseBuildNumber(null), 0);
});

test('fetchBuildNumber returns 0 instead of throwing', async () => {
  const ok = await fetchBuildNumber({
    fetchImpl: async () => ({ ok: true, text: async () => html('699999') }),
  });
  assert.equal(ok, 699999);

  assert.equal(
    await fetchBuildNumber({ fetchImpl: async () => ({ ok: false, text: async () => '' }) }),
    0,
  );
  assert.equal(
    await fetchBuildNumber({
      fetchImpl: async () => {
        throw new Error('offline');
      },
    }),
    0,
  );
});

test('refreshClientBuildNumber prefers the environment variable', () =>
  withConfigDir(async () => {
    process.env.DISCORD_CLIENT_BUILD_NUMBER = '700001';
    let fetched = false;
    const value = await refreshClientBuildNumber({
      fetchImpl: async () => {
        fetched = true;
        return { ok: true, text: async () => html('123456') };
      },
    });
    assert.equal(value, 700001);
    assert.equal(CLIENT_BUILD_NUMBER, 700001);
    assert.equal(fetched, false, 'the override skips the network');
  }));

test('refreshClientBuildNumber uses the live value and caches it', () =>
  withConfigDir(async () => {
    const value = await refreshClientBuildNumber({
      fetchImpl: async () => ({ ok: true, text: async () => html('702468') }),
    });
    assert.equal(value, 702468);
    assert.equal(CLIENT_BUILD_NUMBER, 702468);
    assert.equal(loadConfig().clientBuildNumber, 702468);
    assert.equal(superProperties().client_build_number, 702468);

    setClientBuildNumber(690964);
  }));

test('refreshClientBuildNumber falls back to the cached value offline', () =>
  withConfigDir(async () => {
    saveConfig({ clientBuildNumber: 703210 });
    const value = await refreshClientBuildNumber({
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    assert.equal(value, 703210);
    assert.equal(CLIENT_BUILD_NUMBER, 703210);

    setClientBuildNumber(690964);
  }));

test('refreshClientBuildNumber falls back to the baked-in value on a cold start', () =>
  withConfigDir(async () => {
    const value = await refreshClientBuildNumber({
      fetchImpl: async () => ({ ok: false, text: async () => '' }),
    });
    assert.equal(value, 690964);
    assert.equal(CLIENT_BUILD_NUMBER, 690964);
    assert.equal(loadConfig(), null);
  }));

test('clientBuildNumber round-trips through the config', () =>
  withConfigDir(async () => {
    saveConfig({ token: 'secret', clientBuildNumber: 704000 });
    assert.equal(loadConfig().clientBuildNumber, 704000);
    saveConfig({ clientBuildNumber: 'not a number' });
    assert.equal(loadConfig().clientBuildNumber, 0);
  }));
