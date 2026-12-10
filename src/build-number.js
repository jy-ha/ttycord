/**
 * Keep `client_build_number` in step with Discord's current web build.
 *
 * The value changes every week or two, and Discord's anti-abuse checks look at
 * it. Sending a build number from an old release makes the client look forged
 * and, in practice, the user token is invalidated shortly after connecting.
 *
 * We read the number Discord publishes on its own login page
 * (`window.GLOBAL_ENV.BUILD_NUMBER` on discord.com/app) at every startup, keep
 * the last value in the config as an offline fallback, and let
 * `DISCORD_CLIENT_BUILD_NUMBER` override everything.
 */

import {
  CLIENT_BUILD_NUMBER,
  USER_AGENT,
  setClientBuildNumber,
} from './protocol/properties.js';
import { loadConfig, saveConfig } from './store.js';

const APP_URL = 'https://discord.com/app';
const FETCH_TIMEOUT = 2_500;

/** Pull `BUILD_NUMBER` out of the login page, plain or JSON-escaped. */
export function parseBuildNumber(text) {
  const source = String(text || '');
  const patterns = [
    /"BUILD_NUMBER"\s*:\s*"(\d+)"/,
    /\\"BUILD_NUMBER\\"\s*:\s*\\"(\d+)\\"/,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    const value = match ? Number(match[1]) : 0;
    if (Number.isInteger(value) && value > 0) return value;
  }
  return 0;
}

/** Ask discord.com/app for the current build number. Returns 0 on failure. */
export async function fetchBuildNumber({
  fetchImpl = globalThis.fetch,
  timeout = FETCH_TIMEOUT,
  // Callers that already started the TLS helper pass its loopback URL so this
  // anonymous fetch also carries the Chrome handshake.
  appUrl = APP_URL,
  // Lets the caller capture the anonymous session cookies Discord sets on the
  // same response, so the login-page fetch does double duty.
  onResponse = null,
} = {}) {
  if (typeof fetchImpl !== 'function') return 0;
  try {
    const response = await fetchImpl(appUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout),
    });
    try {
      onResponse?.(response, appUrl);
    } catch {
      /* cookie capture must never break startup */
    }
    if (!response.ok) return 0;
    return parseBuildNumber(await response.text());
  } catch {
    return 0;
  }
}

/**
 * Resolve the build number for this run: env override, live lookup, last known
 * value, then the baked-in fallback. Returns the number in use.
 */
export async function refreshClientBuildNumber({
  fetchImpl = globalThis.fetch,
  debug = null,
  persist = true,
  onResponse = null,
  appUrl = undefined,
} = {}) {
  const forced = Number(process.env.DISCORD_CLIENT_BUILD_NUMBER);
  if (Number.isInteger(forced) && forced > 0) {
    setClientBuildNumber(forced);
    debug?.(`client build number ${forced} (DISCORD_CLIENT_BUILD_NUMBER)`);
    return forced;
  }

  const config = loadConfig();
  const live = await fetchBuildNumber({ fetchImpl, onResponse, appUrl });
  if (live > 0) {
    setClientBuildNumber(live);
    if (persist && Number(config?.clientBuildNumber) !== live) {
      try {
        saveConfig({ clientBuildNumber: live });
      } catch {
        /* caching must never block startup */
      }
    }
    debug?.(`client build number ${live} (discord.com/app)`);
    return live;
  }

  const cached = Number(config?.clientBuildNumber) || 0;
  if (cached > 0) {
    setClientBuildNumber(cached);
    debug?.(`client build number ${cached} (cached; lookup failed)`);
    return cached;
  }

  debug?.(`client build number ${CLIENT_BUILD_NUMBER} (fallback; lookup failed)`);
  return CLIENT_BUILD_NUMBER;
}
