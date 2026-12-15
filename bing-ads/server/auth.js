import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const TOKEN_SCOPE = 'https://ads.microsoft.com/msads.manage offline_access';
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

const REQUIRED_ENV_VARS = [
  'BING_ADS_CLIENT_ID',
  'BING_ADS_REFRESH_TOKEN',
  'BING_ADS_DEVELOPER_TOKEN'
];

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;
let refreshPromise = null;
let currentRefreshToken = process.env.BING_ADS_REFRESH_TOKEN || null;

// Opt-in local persistence. Read the latest value on each refresh, including
// rotations made by another session. Never echo file contents or OAuth replies.
function loadStore(path) {
  if (!isAbsolute(path)) throw new Error('BING_ADS_TOKEN_STORE must be an absolute path');
  try {
    if (!lstatSync(path).isFile()) throw new Error();
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof data?.refresh_token !== 'string' || !data.refresh_token.trim()) throw new Error();
    return data;
  } catch (error) {
    if (error.code === 'ENOENT' && process.env.BING_ADS_REFRESH_TOKEN) return {};
    throw new Error('BING_ADS_TOKEN_STORE must be a readable JSON file with a refresh_token');
  }
}

function saveRotation(path, previous, replacement) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    const data = loadStore(path);
    // Do not replace a token that changed while the OAuth request was in flight.
    if (data.refresh_token && data.refresh_token !== previous) return;
    const next = { ...data, refresh_token: replacement, updated_at: new Date().toISOString(), source: 'bing-ads-mcp' };
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    try { unlinkSync(tmp); } catch { /* Temp file absent. */ }
    throw new Error('Could not persist rotated token to BING_ADS_TOKEN_STORE. Check the path and permissions.');
  }
}

export function validateEnvironment() {
  const missing = REQUIRED_ENV_VARS.filter((name) => !process.env[name]
    && !(name === 'BING_ADS_REFRESH_TOKEN' && process.env.BING_ADS_TOKEN_STORE));
  return {
    valid: missing.length === 0,
    missing
  };
}

function isTokenValid() {
  return Boolean(cachedAccessToken) && Date.now() < accessTokenExpiresAt - REFRESH_BUFFER_MS;
}

async function parseTokenResponse(response) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Failed parsing OAuth token response');
  }

  if (!response.ok) {
    const errorCode = typeof payload?.error === 'string' && /^[a-z_]{1,64}$/.test(payload.error)
      ? payload.error : 'unknown_error';
    throw new Error(`OAuth token refresh failed (${response.status}): ${errorCode}`);
  }

  if (typeof payload?.access_token !== 'string' || !payload.access_token.trim()) {
    throw new Error('OAuth token response missing access_token');
  }

  return payload;
}

async function performAccessTokenRefresh() {
  const { valid, missing } = validateEnvironment();
  if (!valid) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const store = process.env.BING_ADS_TOKEN_STORE;
  if (store) currentRefreshToken = loadStore(store).refresh_token || process.env.BING_ADS_REFRESH_TOKEN;
  else currentRefreshToken ||= process.env.BING_ADS_REFRESH_TOKEN;

  if (!currentRefreshToken) {
    throw new Error('Missing refresh token for Microsoft Advertising OAuth flow');
  }

  const params = {
    client_id: process.env.BING_ADS_CLIENT_ID,
    refresh_token: currentRefreshToken,
    grant_type: 'refresh_token',
    scope: TOKEN_SCOPE
  };

  if (process.env.BING_ADS_CLIENT_SECRET) {
    params.client_secret = process.env.BING_ADS_CLIENT_SECRET;
  }

  const body = new URLSearchParams(params);

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body
  });

  const payload = await parseTokenResponse(response);
  const expiresInMs = Number(payload.expires_in ?? 3600) * 1000;

  if (payload.refresh_token != null && (typeof payload.refresh_token !== 'string' || !payload.refresh_token.trim())) {
    throw new Error('Invalid OAuth refresh_token in response');
  }
  if (payload.refresh_token && payload.refresh_token !== currentRefreshToken) {
    if (store) saveRotation(store, currentRefreshToken, payload.refresh_token);
    else console.error('BING_ADS_REFRESH_TOKEN rotated. Configure BING_ADS_TOKEN_STORE to persist rotations.');
    currentRefreshToken = payload.refresh_token;
  }

  cachedAccessToken = payload.access_token;
  accessTokenExpiresAt = Date.now() + expiresInMs;
  return cachedAccessToken;
}

export async function refreshAccessToken() {
  if (!refreshPromise) {
    refreshPromise = performAccessTokenRefresh().finally(() => {
      refreshPromise = null;
    });
  }

  return refreshPromise;
}

export async function getAccessToken() {
  if (isTokenValid()) {
    return cachedAccessToken;
  }

  return refreshAccessToken();
}

export function clearAuthCacheForTests() {
  cachedAccessToken = null;
  accessTokenExpiresAt = 0;
  refreshPromise = null;
  currentRefreshToken = process.env.BING_ADS_REFRESH_TOKEN || null;
}
