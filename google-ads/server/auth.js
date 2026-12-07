import { createHash } from 'node:crypto';
import { GoogleAdsApi, googleAdsVersion } from 'google-ads-api';
import { normalizeCustomerId } from './utils/validation.js';
import {
  resolveLoginCustomerId,
  discoverAccessibleHierarchies,
  listAccountsUnderMcc,
  isPermissionError,
  clearAccountResolverCache,
} from './utils/account-resolver.js';

/**
 * Build a google-gax clientConfig override that disables automatic gRPC retries
 * specifically for GoogleAdsService.Mutate (keeping Search/SearchStream retries intact).
 * Without this override, google-ads-node marks Mutate as "idempotent" and silently
 * retries DEADLINE_EXCEEDED / UNAVAILABLE underneath apply_changes, which can duplicate
 * non-idempotent creates even after the single-use proposal token is consumed.
 */
export function buildNoMutateRetryClientConfig(apiVersion = googleAdsVersion || 'v26') {
  return {
    interfaces: {
      [`google.ads.googleads.${apiVersion}.services.GoogleAdsService`]: {
        retry_codes: {
          non_idempotent: [],
        },
        methods: {
          Mutate: {
            retry_codes_name: 'non_idempotent',
            retry_params_name: 'default',
            timeout_millis: 14400000,
          },
        },
      },
    },
  };
}

// Required environment variables for OAuth 2.0 authentication.
// Note: Google sunset Google Ads API developer tokens on September 9, 2026;
// GOOGLE_ADS_DEVELOPER_TOKEN is optional and kept only for legacy configs.
const REQUIRED_ENV_VARS = [
  'GOOGLE_ADS_CLIENT_ID',
  'GOOGLE_ADS_CLIENT_SECRET',
  'GOOGLE_ADS_REFRESH_TOKEN',
];

/**
 * Validate all required environment variables are present
 * @returns {{ valid: boolean, missing: string[] }}
 */
export function validateEnvironment() {
  const missing = REQUIRED_ENV_VARS.filter(varName => !process.env[varName]);

  return {
    valid: missing.length === 0,
    missing
  };
}

/**
 * Resolve active credentials from explicit overrides or environment variables.
 * Keeping credentials as an explicit object avoids process-global assumptions
 * so future multi-user HTTP transports are not blocked.
 *
 * @param {Object} [overrides]
 * @returns {{
 *   client_id: string|undefined,
 *   client_secret: string|undefined,
 *   refresh_token: string|undefined,
 *   developer_token: string,
 *   preferred_login_customer_id: string|undefined
 * }}
 */
export function getCredentials(overrides = {}) {
  return {
    client_id: overrides.client_id ?? process.env.GOOGLE_ADS_CLIENT_ID,
    client_secret: overrides.client_secret ?? process.env.GOOGLE_ADS_CLIENT_SECRET,
    refresh_token: overrides.refresh_token ?? process.env.GOOGLE_ADS_REFRESH_TOKEN,
    developer_token: overrides.developer_token ?? (process.env.GOOGLE_ADS_DEVELOPER_TOKEN || ''),
    preferred_login_customer_id:
      overrides.preferred_login_customer_id !== undefined
        ? overrides.preferred_login_customer_id
        : process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID,
  };
}

function hashKey(parts) {
  const hash = createHash('sha256');
  for (const part of parts) {
    const str = String(part ?? '');
    hash.update(`${str.length}:${str}|`);
  }
  return hash.digest('hex');
}

/**
 * Compute a stable, non-secret cache key for a GoogleAdsApi client configuration.
 * @param {Object} creds
 * @returns {string}
 */
export function getClientCacheKey(creds) {
  return hashKey([creds.client_id, creds.client_secret, creds.developer_token]);
}

/**
 * Compute a stable, non-secret cache key for a full user credential set.
 * Used to key account discovery, routing, and per-customer caches.
 * @param {Object} creds
 * @returns {string}
 */
export function getCredentialCacheKey(creds) {
  return hashKey([
    creds.client_id,
    creds.client_secret,
    creds.refresh_token,
    creds.developer_token,
  ]);
}

// Credential-keyed GoogleAdsApi client cache (never a single process-wide global)
const clientCache = new Map();

/**
 * Clear all auth and routing caches (for tests or forced reset).
 * @param {string} [credentialKey]
 */
export function clearAuthCaches(credentialKey) {
  if (credentialKey) {
    clearAccountResolverCache(credentialKey);
  } else {
    clientCache.clear();
    clearAccountResolverCache();
  }
}

/**
 * Initialize and return Google Ads API client, cached by credential key.
 * @param {Object} [credentialOverrides]
 * @returns {GoogleAdsApi}
 * @throws {Error} If required credentials are missing or initialization fails
 */
export function initializeGoogleAdsClient(credentialOverrides = {}) {
  const creds = getCredentials(credentialOverrides);

  const missing = [];
  if (!creds.client_id) missing.push('GOOGLE_ADS_CLIENT_ID');
  if (!creds.client_secret) missing.push('GOOGLE_ADS_CLIENT_SECRET');
  if (!creds.refresh_token) missing.push('GOOGLE_ADS_REFRESH_TOKEN');

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}\n` +
      `Please set these variables before starting the server.`
    );
  }

  const key = getClientCacheKey(creds);
  const existing = clientCache.get(key);
  if (existing) {
    return existing;
  }

  try {
    // Pass empty string when developer token is omitted so google-ads-api's
    // callHeaders omits the developer-token header cleanly.
    // Disable automatic gRPC retries specifically on GoogleAdsService.Mutate so
    // transient UNAVAILABLE/DEADLINE_EXCEEDED responses cannot duplicate writes.
    const client = new GoogleAdsApi({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      developer_token: creds.developer_token || '',
      grpc_channel_options: {
        clientConfig: buildNoMutateRetryClientConfig(),
      },
    });

    clientCache.set(key, client);
    return client;
  } catch (error) {
    throw new Error(`Failed to initialize Google Ads client: ${error.message}`);
  }
}

/**
 * Create a Customer client for an already-resolved customerId and optional loginCustomerId.
 * Does NOT implicitly fall back to GOOGLE_ADS_LOGIN_CUSTOMER_ID when loginCustomerId is null/omitted.
 *
 * @param {string} customerId - Google Ads account ID
 * @param {string|null|undefined} [loginCustomerId] - Resolved MCC login_customer_id (or null/undefined for direct access)
 * @param {Object} [credentialOverrides]
 * @returns {Customer}
 */
export function getCustomerClient(customerId, loginCustomerId = null, credentialOverrides = {}) {
  const creds = getCredentials(credentialOverrides);
  const client = initializeGoogleAdsClient(creds);
  const normalizedCustomerId = normalizeCustomerId(customerId, 'customer_id');
  const normalizedLoginId = loginCustomerId
    ? normalizeCustomerId(loginCustomerId, 'login_customer_id')
    : undefined;

  return client.Customer({
    customer_id: normalizedCustomerId,
    refresh_token: creds.refresh_token,
    login_customer_id: normalizedLoginId,
  });
}

/**
 * Resolve login_customer_id for a target account using the 4-step resolver.
 *
 * @param {Object} options
 * @param {string} options.customerId
 * @param {string} [options.explicitLoginCustomerId]
 * @param {Object} [options.credentials]
 * @param {boolean} [options.forceRefresh=false]
 * @param {Object} [deps] - Optional dependency overrides for testing
 * @returns {Promise<{ loginCustomerId: string|null, source: string, fromCache: boolean }>}
 */
export async function resolveCustomerRouting(
  { customerId, explicitLoginCustomerId, credentials, forceRefresh = false },
  deps = {}
) {
  const creds = getCredentials(credentials);
  const credentialKey = deps.credentialKey || getCredentialCacheKey(creds);

  const createClientForResolver = deps.createCustomerClient ||
    ((cid, lid) => getCustomerClient(cid, lid, creds));

  const listAccessible = deps.listAccessibleCustomers || (async () => {
    const client = initializeGoogleAdsClient(creds);
    return client.listAccessibleCustomers(creds.refresh_token);
  });

  return resolveLoginCustomerId({
    customerId,
    explicitLoginCustomerId,
    preferredLoginCustomerId: creds.preferred_login_customer_id,
    credentialKey,
    listAccessibleCustomers: listAccessible,
    createCustomerClient: createClientForResolver,
    forceRefresh,
    concurrency: deps.concurrency,
    cacheTtlMs: deps.cacheTtlMs,
  });
}

/**
 * Resolve login_customer_id, create a Customer client, and run operationFn(customer, resolution).
 * On a permission error when login_customer_id was not forced explicitly, refreshes the
 * routing cache once, then ALWAYS refuses (never silently retries through a different MCC).
 *
 * @template T
 * @param {Object} options
 * @param {string} options.customerId
 * @param {string} [options.explicitLoginCustomerId]
 * @param {Object} [options.credentials]
 * @param {(customer: Object, resolution: { loginCustomerId: string|null, source: string, fromCache: boolean }) => Promise<T>} operationFn
 * @param {Object} [deps] - Optional dependency overrides for testing
 * @returns {Promise<{ result: T, resolution: { loginCustomerId: string|null, source: string, fromCache: boolean } }>}
 */
export async function withResolvedCustomer(
  { customerId, explicitLoginCustomerId, credentials },
  operationFn,
  deps = {}
) {
  const creds = getCredentials(credentials);
  const normalizedCustomerId = normalizeCustomerId(customerId, 'customer_id');

  const createClient = deps.createCustomerClient ||
    ((cid, lid) => getCustomerClient(cid, lid, creds));

  const runResolve = (forceRefresh) => (
    deps.resolveRouting
      ? deps.resolveRouting({
          customerId: normalizedCustomerId,
          explicitLoginCustomerId,
          credentials: creds,
          forceRefresh,
        })
      : resolveCustomerRouting(
          {
            customerId: normalizedCustomerId,
            explicitLoginCustomerId,
            credentials: creds,
            forceRefresh,
          },
          deps
        )
  );

  const resolution = await runResolve(false);
  const customer = createClient(normalizedCustomerId, resolution.loginCustomerId);

  try {
    const result = await operationFn(customer, resolution);
    return { result, resolution };
  } catch (error) {
    // Only refresh cache on permission errors when login_customer_id wasn't forced explicitly.
    if (!isPermissionError(error) || resolution.source === 'explicit') {
      throw error;
    }

    // Refresh the routing cache once, then refuse — never silently retry through a different route.
    let refreshed = null;
    try {
      refreshed = await runResolve(true);
    } catch (refreshError) {
      // If refresh uncovered routing ambiguity (multiple top-level MCCs), surface that actionable error.
      if (/Ambiguous login_customer_id/i.test(refreshError?.message || '')) {
        throw refreshError;
      }
      throw error;
    }

    if (refreshed && refreshed.loginCustomerId !== resolution.loginCustomerId) {
      const routeHint = refreshed.loginCustomerId
        ? `login_customer_id ${refreshed.loginCustomerId}`
        : 'direct access';
      const baseMsg = error?.message || (Array.isArray(error?.errors) ? error.errors.map(e => e?.message).filter(Boolean).join('; ') : String(error));
      const enriched = new Error(
        `${baseMsg} (Routing cache refreshed: customer ${normalizedCustomerId} now resolves via ${routeHint}; retry the request to use the updated route.)`
      );
      if (error && typeof error === 'object') {
        if (error.errors) enriched.errors = error.errors;
        if (error.request_id) enriched.request_id = error.request_id;
        if (error.code !== undefined) enriched.code = error.code;
        enriched.cause = error;
      }
      throw enriched;
    }

    throw error;
  }
}

/**
 * Helper for list_accounts to discover all accessible hierarchies with credential-keyed caching.
 * @param {Object} [options]
 * @param {Object} [deps]
 */
export async function discoverAccounts({ credentials, forceRefresh = false } = {}, deps = {}) {
  const creds = getCredentials(credentials);
  const credentialKey = deps.credentialKey || getCredentialCacheKey(creds);

  const createClientForResolver = deps.createCustomerClient ||
    ((cid, lid) => getCustomerClient(cid, lid, creds));

  const listAccessible = deps.listAccessibleCustomers || (async () => {
    const client = initializeGoogleAdsClient(creds);
    return client.listAccessibleCustomers(creds.refresh_token);
  });

  let preferredRootId = null;
  if (creds.preferred_login_customer_id) {
    try {
      preferredRootId = normalizeCustomerId(creds.preferred_login_customer_id, 'GOOGLE_ADS_LOGIN_CUSTOMER_ID');
    } catch {
      preferredRootId = null;
    }
  }

  return discoverAccessibleHierarchies({
    credentialKey,
    listAccessibleCustomers: listAccessible,
    createCustomerClient: createClientForResolver,
    preferredRootId,
    forceRefresh,
    concurrency: deps.concurrency,
    cacheTtlMs: deps.cacheTtlMs,
  });
}

/**
 * Helper for list_accounts to enumerate a single explicit MCC.
 * @param {{ loginCustomerId: string, credentials?: Object }} options
 * @param {Object} [deps]
 */
export async function enumerateMccAccounts({ loginCustomerId, credentials }, deps = {}) {
  const creds = getCredentials(credentials);
  const createClientForResolver = deps.createCustomerClient ||
    ((cid, lid) => getCustomerClient(cid, lid, creds));

  return listAccountsUnderMcc({
    loginCustomerId,
    createCustomerClient: createClientForResolver,
  });
}
