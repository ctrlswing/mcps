/**
 * Signed, expiring, single-use HMAC proposal tokens.
 *
 * The server stores NO proposals — only an in-memory map of consumed tokens
 * (auto-pruned past expiry) so a token can never execute twice.
 *
 * Token format: v1.<expiresAtEpochSec>.<nonceHex>.<hmacSha256Hex>
 * HMAC covers a stable canonical encoding (sorted keys, length-prefixed fields)
 * of normalized operations, customer_id, login_customer_id, partial_failure,
 * expiry, and nonce.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOKEN_VERSION = 'v1';
export const DEFAULT_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes

// Generated once per process startup; overridden by GOOGLE_ADS_MCP_TOKEN_KEY when set.
const STARTUP_SIGNING_KEY = randomBytes(32);

// Per-process instance nonce tied directly to the lifetime of the in-memory usedTokens
// replay ledger. Even when GOOGLE_ADS_MCP_TOKEN_KEY is stable across restarts or
// processes, binding this nonce into every HMAC guarantees that a token minted by one
// process can never be replayed after a restart or in another process with an empty ledger.
const INSTANCE_NONCE = randomBytes(16).toString('hex');

// In-memory single-use ledger: token -> expiresAtEpochSec
const usedTokens = new Map();

/**
 * Derive a 32-byte HMAC signing key from explicit override, env var, or startup random key.
 * @param {string|Buffer} [keyOverride]
 * @returns {Buffer}
 */
export function getSigningKey(keyOverride) {
  if (keyOverride !== undefined && keyOverride !== null) {
    const buf = Buffer.isBuffer(keyOverride) ? keyOverride : Buffer.from(String(keyOverride), 'utf8');
    if (buf.length === 0) {
      throw new Error('Proposal signing key cannot be empty');
    }
    return createHash('sha256').update(buf).digest();
  }

  const envKey = process.env.GOOGLE_ADS_MCP_TOKEN_KEY;
  if (envKey && envKey.length > 0) {
    return createHash('sha256').update(envKey, 'utf8').digest();
  }

  return STARTUP_SIGNING_KEY;
}

/**
 * Resolve token TTL in seconds from explicit override, GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS, or default (900s).
 * @param {number} [ttlOverride]
 * @returns {number}
 */
export function getTokenTtlSeconds(ttlOverride) {
  if (ttlOverride !== undefined && ttlOverride !== null) {
    const n = Number(ttlOverride);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid token TTL: must be a positive number of seconds, got "${ttlOverride}"`);
    }
    return Math.floor(n);
  }

  const envTtl = process.env.GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS;
  if (envTtl !== undefined && envTtl !== '') {
    const n = Number(envTtl);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(
        `Invalid GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS: must be a positive integer, got "${envTtl}"`
      );
    }
    return n;
  }

  return DEFAULT_TOKEN_TTL_SECONDS;
}

/**
 * Recursively canonicalize a value with sorted object keys (omitting undefined properties)
 * and serialize to compact JSON.
 * @param {any} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']';
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  const entries = keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  return '{' + entries.join(',') + '}';
}

function appendLengthPrefixed(hmac, str) {
  const buf = Buffer.from(str, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(buf.length, 0);
  hmac.update(lenBuf);
  hmac.update(buf);
}

/**
 * Compute the HMAC-SHA256 hex digest over length-prefixed canonical inputs,
 * bound to the active process instance nonce so replay protection matches the
 * lifetime of the in-memory usedTokens ledger.
 */
function computeProposalHmac({
  normalizedOperations,
  customerId,
  loginCustomerId,
  partialFailure,
  expiresAtSec,
  nonce,
  signingKey,
  instanceNonce = INSTANCE_NONCE,
}) {
  const key = getSigningKey(signingKey);
  const hmac = createHmac('sha256', key);

  appendLengthPrefixed(hmac, 'gads-mcp-proposal-v1');
  appendLengthPrefixed(hmac, String(instanceNonce));
  appendLengthPrefixed(hmac, String(customerId));
  appendLengthPrefixed(hmac, loginCustomerId ? String(loginCustomerId) : '');
  appendLengthPrefixed(hmac, partialFailure ? 'true' : 'false');
  appendLengthPrefixed(hmac, String(expiresAtSec));
  appendLengthPrefixed(hmac, String(nonce));
  appendLengthPrefixed(hmac, String(normalizedOperations.length));

  for (const op of normalizedOperations) {
    appendLengthPrefixed(hmac, canonicalJson(op));
  }

  return hmac.digest('hex');
}

function pruneExpiredUsedTokens(nowSec) {
  for (const [tok, exp] of usedTokens.entries()) {
    if (exp <= nowSec) {
      usedTokens.delete(tok);
    }
  }
}

/**
 * Clear the in-memory used-token set (for tests).
 */
export function clearUsedTokens() {
  usedTokens.clear();
}

/**
 * Mint a signed, expiring proposal token bound to the exact normalized payload and routing.
 *
 * @param {Object} options
 * @param {Array} options.normalizedOperations
 * @param {string} options.customerId
 * @param {string|null} options.loginCustomerId
 * @param {boolean} options.partialFailure
 * @param {number} [options.ttlSeconds]
 * @param {number} [options.nowMs]
 * @param {string|Buffer} [options.signingKey]
 * @returns {{ token: string, expiresAt: string, expiresAtEpochSec: number }}
 */
export function createProposalToken({
  normalizedOperations,
  customerId,
  loginCustomerId,
  partialFailure,
  ttlSeconds,
  nowMs = Date.now(),
  signingKey,
  instanceNonce = INSTANCE_NONCE,
}) {
  const ttl = getTokenTtlSeconds(ttlSeconds);
  const nowSec = Math.floor(nowMs / 1000);
  const expiresAtSec = nowSec + ttl;
  const nonce = randomBytes(16).toString('hex');

  const sigHex = computeProposalHmac({
    normalizedOperations,
    customerId,
    loginCustomerId,
    partialFailure,
    expiresAtSec,
    nonce,
    signingKey,
    instanceNonce,
  });

  const token = `${TOKEN_VERSION}.${expiresAtSec}.${nonce}.${sigHex}`;
  return {
    token,
    expiresAt: new Date(expiresAtSec * 1000).toISOString(),
    expiresAtEpochSec: expiresAtSec,
  };
}

/**
 * Verify a proposal token in constant time against payload/routing/expiry/reuse,
 * and atomically record it as used BEFORE returning so a retry can never apply twice.
 *
 * @param {Object} options
 * @param {string} options.token
 * @param {Array} options.normalizedOperations
 * @param {string} options.customerId
 * @param {string|null} options.loginCustomerId
 * @param {boolean} options.partialFailure
 * @param {number} [options.nowMs]
 * @param {string|Buffer} [options.signingKey]
 * @returns {{ valid: true, expiresAt: string }}
 * @throws {Error} On malformed token, signature/payload mismatch, expiry, or reuse
 */
export function verifyAndConsumeProposalToken({
  token,
  normalizedOperations,
  customerId,
  loginCustomerId,
  partialFailure,
  nowMs = Date.now(),
  signingKey,
  instanceNonce = INSTANCE_NONCE,
}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Proposal token is required. Call propose_changes first to obtain a token.');
  }

  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_VERSION) {
    throw new Error('Invalid proposal token format. Call propose_changes again.');
  }

  const [, expStr, nonce, providedHex] = parts;
  // Require strictly canonical positive integer expiry (no leading zeros) and lowercase hex
  if (!/^[1-9]\d*$/.test(expStr) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(providedHex)) {
    throw new Error('Invalid proposal token format. Call propose_changes again.');
  }

  const expiresAtSec = Number(expStr);
  if (!Number.isSafeInteger(expiresAtSec) || String(expiresAtSec) !== expStr) {
    throw new Error('Invalid proposal token format. Call propose_changes again.');
  }

  const nowSec = Math.floor(nowMs / 1000);
  pruneExpiredUsedTokens(nowSec);

  const expectedHex = computeProposalHmac({
    normalizedOperations,
    customerId,
    loginCustomerId,
    partialFailure,
    expiresAtSec,
    nonce,
    signingKey,
    instanceNonce,
  });

  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new Error(
      'Proposal token does not match the operations, customer_id, login_customer_id, partial_failure setting, signing key, or active server instance. Call propose_changes again.'
    );
  }

  if (nowSec >= expiresAtSec) {
    throw new Error('Proposal token has expired. Call propose_changes again.');
  }

  // Key replay ledger by canonical authenticated token tuple (immune to textual/encoding variants)
  const canonicalKey = `${TOKEN_VERSION}.${expiresAtSec}.${nonce}.${expectedHex}`;
  if (usedTokens.has(canonicalKey)) {
    throw new Error('Proposal token has already been used. Call propose_changes again.');
  }

  // Record token as used BEFORE the write RPC runs so retries cannot apply twice.
  usedTokens.set(canonicalKey, expiresAtSec);

  return {
    valid: true,
    expiresAt: new Date(expiresAtSec * 1000).toISOString(),
  };
}
