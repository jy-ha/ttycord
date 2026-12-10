/**
 * Anonymous web-session continuity.
 *
 * A real Discord web client is not just a User-Agent and a build number: it
 * keeps a cookie jar from `discord.com/app` (`__dcfduid`, `__sdcfduid`,
 * `_cfuvid`, ...), an anonymous `X-Fingerprint` issued by the experiments
 * endpoint, and an installation id that arrives in the gateway READY payload.
 * The official client reuses all three for the life of the account, and their
 * absence is an easy way to spot a reimplementation.
 *
 * We mirror that: cookies are captured from every bootstrap response, the
 * fingerprint is fetched once and reused, the installation id is learned from
 * READY, and everything is persisted 0600 in the config directory. Values are
 * identifiers, never auth tokens, and are never printed by the CLI.
 */

import fs from 'node:fs';
import path from 'node:path';

import { USER_AGENT, acceptLanguage, discordLocale } from './protocol/properties.js';
import { configDir } from './store.js';

const DISCORD_ORIGIN = 'https://discord.com';
const EXPERIMENTS_URL = 'https://discord.com/api/v9/experiments?with_guild_experiments=true';
const SESSION_FILE = 'session.json';
const MAX_COOKIES = 40;
const IDENTIFIER = /^[A-Za-z0-9._-]{8,256}$/;

/** In-memory state. Only loaded when a command actually talks to Discord. */
let state = emptyState();

function emptyState() {
  return {
    loaded: false,
    cookies: [],
    fingerprint: '',
    installationId: '',
  };
}

function sessionPath() {
  return path.join(configDir(), SESSION_FILE);
}

function sanitizeIdentifier(value) {
  const text = String(value ?? '').trim();
  return IDENTIFIER.test(text) ? text : '';
}

function normalizeDomain(value) {
  return String(value || '').trim().replace(/^\./, '').toLowerCase();
}

function isDiscordDomain(domain) {
  const value = normalizeDomain(domain);
  return (
    value === 'discord.com' ||
    value === 'discordapp.com' ||
    value.endsWith('.discord.com') ||
    value.endsWith('.discordapp.com')
  );
}

/** Load cookies and identifiers from disk. Safe to call more than once. */
export function loadSession() {
  state = emptyState();
  state.loaded = true;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(sessionPath(), 'utf8'));
  } catch {
    return state;
  }
  if (!data || typeof data !== 'object') return state;
  if (Array.isArray(data.cookies)) {
    for (const raw of data.cookies.slice(0, MAX_COOKIES)) {
      const cookie = sanitizeCookie(raw);
      if (cookie) upsertCookie(cookie);
    }
  }
  state.fingerprint = sanitizeIdentifier(data.fingerprint);
  state.installationId = sanitizeIdentifier(data.installationId);
  return state;
}

/** Persist the current state. Best effort: a failure must never block startup. */
export function saveSession() {
  try {
    fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    const file = sessionPath();
    const tmp = `${file}.tmp`;
    const payload = {
      version: 1,
      cookies: state.cookies,
      fingerprint: state.fingerprint,
      installationId: state.installationId,
    };
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* best effort on odd filesystems */
    }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function sanitizeCookie(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name ?? '').trim();
  const value = String(raw.value ?? '').trim();
  if (!name || !value || /[\s;,=]/.test(name)) return null;
  const domain = normalizeDomain(raw.domain);
  if (!isDiscordDomain(domain)) return null;
  return {
    name,
    value,
    domain,
    path: String(raw.path || '/'),
    expires: Number(raw.expires) || 0,
  };
}

function upsertCookie(cookie) {
  const index = state.cookies.findIndex(
    (item) => item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path,
  );
  if (cookie.expires && cookie.expires <= Date.now()) {
    if (index >= 0) state.cookies.splice(index, 1);
    return false;
  }
  if (index >= 0) {
    state.cookies[index] = cookie;
  } else {
    state.cookies.push(cookie);
    if (state.cookies.length > MAX_COOKIES) state.cookies.shift();
  }
  return true;
}

function parseSetCookie(line, requestUrl) {
  const parts = String(line || '').split(';');
  const pair = parts.shift() || '';
  const equals = pair.indexOf('=');
  if (equals <= 0) return null;
  const cookie = {
    name: pair.slice(0, equals).trim(),
    value: pair.slice(equals + 1).trim(),
    domain: '',
    path: '/',
    expires: 0,
  };
  for (const attribute of parts) {
    const index = attribute.indexOf('=');
    const key = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
    const value = index < 0 ? '' : attribute.slice(index + 1).trim();
    if (key === 'domain') {
      cookie.domain = normalizeDomain(value);
    } else if (key === 'path') {
      cookie.path = value || '/';
    } else if (key === 'max-age') {
      const seconds = Number(value);
      if (Number.isFinite(seconds)) cookie.expires = Date.now() + seconds * 1000;
    } else if (key === 'expires' && !cookie.expires) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) cookie.expires = parsed;
    }
  }
  if (!cookie.domain) {
    // Bootstrap requests may go through the loopback TLS helper, whose URL
    // says 127.0.0.1 even though the upstream is discord.com. Host-only
    // cookies such as __dcfduid still belong to discord.com.
    let host = '';
    try {
      host = new URL(requestUrl).hostname.toLowerCase();
    } catch {
      host = '';
    }
    cookie.domain = isDiscordDomain(host) ? host : 'discord.com';
  }
  return sanitizeCookie(cookie);
}

/**
 * Store the `Set-Cookie` headers from a bootstrap response. Redirects may have
 * already added cookies to the response, so callers pass the final response.
 */
export function captureCookies(response, requestUrl = DISCORD_ORIGIN) {
  if (!response?.headers) return 0;
  let lines = [];
  if (typeof response.headers.getSetCookie === 'function') {
    lines = response.headers.getSetCookie();
  } else {
    const combined = response.headers.get('set-cookie');
    if (combined) lines = combined.split(/,(?=\s*[^;=]+=)/);
  }
  let added = 0;
  for (const line of lines) {
    const cookie = parseSetCookie(line, requestUrl);
    if (cookie && upsertCookie(cookie)) added += 1;
  }
  return added;
}

function hostMatches(cookie, host) {
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function pathMatches(cookie, requestPath) {
  if (cookie.path === '/' || cookie.path === '') return true;
  return requestPath === cookie.path || requestPath.startsWith(`${cookie.path.replace(/\/$/, '')}/`);
}

/** `Cookie:` value for a discord.com request, or '' when nothing is stored. */
export function cookieHeader(url = DISCORD_ORIGIN) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  const host = parsed.hostname.toLowerCase();
  const now = Date.now();
  return state.cookies
    .filter((cookie) => (!cookie.expires || cookie.expires > now) && hostMatches(cookie, host))
    .filter((cookie) => pathMatches(cookie, parsed.pathname || '/'))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

/** Extra headers every API request carries once Discord has issued them. */
export function sessionHeaders() {
  const headers = {};
  if (state.installationId) headers['X-Installation-ID'] = state.installationId;
  return headers;
}

/** Fields merged into gateway IDENTIFY once an installation id is known. */
export function identifySessionProperties() {
  return state.installationId ? { installation_id: state.installationId } : {};
}

/** Learn the installation id from the READY dispatch. Returns true if new. */
export function noteReadySession(data) {
  const id = sanitizeIdentifier(data?.apex_experiments?.installation);
  if (!id || id === state.installationId) return false;
  state.installationId = id;
  return true;
}

/**
 * Fetch the anonymous fingerprint (and refresh cookies) from Discord's
 * experiments endpoint, the same call the web client makes before login.
 */
export async function refreshSession({
  fetchImpl = globalThis.fetch,
  timeout = 5_000,
  debug = null,
  url = EXPERIMENTS_URL,
} = {}) {
  if (typeof fetchImpl !== 'function') return state;
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: '*/*',
    'Accept-Language': acceptLanguage(),
    Referer: `${DISCORD_ORIGIN}/`,
    Priority: 'u=1, i',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'X-Discord-Locale': discordLocale(),
  };
  if (state.fingerprint) headers['X-Fingerprint'] = state.fingerprint;
  if (state.installationId) headers['X-Installation-ID'] = state.installationId;
  const cookie = cookieHeader();
  if (cookie) headers.Cookie = cookie;

  try {
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(timeout),
    });
    captureCookies(response, url);
    if (!response.ok) {
      debug?.(`session fingerprint: experiments returned ${response.status}`);
      return state;
    }
    const data = await response.json();
    const fingerprint = sanitizeIdentifier(data?.fingerprint);
    if (fingerprint && fingerprint !== state.fingerprint) {
      state.fingerprint = fingerprint;
      debug?.('session fingerprint updated');
    } else if (!fingerprint) {
      debug?.('session fingerprint: response did not include one');
    }
  } catch (error) {
    debug?.(`session fingerprint: ${error.message}`);
  }
  return state;
}

/** Diagnostics for `ttycord doctor`; never exposes identifier values. */
export function describeSession() {
  return {
    cookies: state.cookies.length,
    fingerprint: Boolean(state.fingerprint),
    installationId: Boolean(state.installationId),
  };
}
