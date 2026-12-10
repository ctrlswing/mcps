/**
 * Account discovery and automatic login_customer_id routing.
 *
 * Resolution order:
 *   1. Explicit login_customer_id parameter (forced)
 *   2. GOOGLE_ADS_LOGIN_CUSTOMER_ID env var (preferred — its hierarchy is checked first in 1 query)
 *   3. The single top-level accessible MCC hierarchy containing the target customer
 *   4. Direct access to the customer
 *
 * Refuses when two separate top-level MCCs could own the customer.
 * Nesting inside a single hierarchy (parent MCC -> sub-MCC -> client) is not ambiguous.
 * All caches are keyed by credential hash so multi-user execution is never blocked.
 */

import { enums } from 'google-ads-api';
import { normalizeCustomerId } from './validation.js';
import { buildQuery, TEMPLATES } from './gaql-templates.js';
import { redactSecrets } from './response-format.js';

export const DEFAULT_WALK_CONCURRENCY = 8;
export const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes

const CLOSED_OR_CANCELED_STATUSES = new Set(['CLOSED', 'CANCELED', 'CANCELLED']);
const SUSPENDED_STATUS = 'SUSPENDED';

/**
 * Per-credential cache entries:
 *   credentialKey -> {
 *     preferredHierarchies: Map<mccId, { accounts: Array, fetchedAt: number }>,
 *     fullDiscovery: {
 *       accessibleRootIds: string[],
 *       hierarchies: Map<rootId, Array>,
 *       failedRoots: Array<{ id: string, error: string }>,
 *       fetchedAt: number
 *     } | null
 *   }
 */
const resolverCaches = new Map();

function getCredentialCache(credentialKey) {
  let entry = resolverCaches.get(credentialKey);
  if (!entry) {
    entry = {
      preferredHierarchies: new Map(),
      fullDiscovery: null,
    };
    resolverCaches.set(credentialKey, entry);
  }
  return entry;
}

/**
 * Clear resolver caches (for a specific credential key, or all keys).
 * @param {string} [credentialKey]
 */
export function clearAccountResolverCache(credentialKey) {
  if (credentialKey) {
    resolverCaches.delete(credentialKey);
  } else {
    resolverCaches.clear();
  }
}

/**
 * Normalize a CustomerStatus enum value (number or string) to a canonical string.
 * @param {string|number|null|undefined} rawStatus
 * @returns {string}
 */
export function normalizeCustomerStatus(rawStatus) {
  if (typeof rawStatus === 'number') {
    return enums.CustomerStatus?.[rawStatus] || String(rawStatus);
  }
  if (typeof rawStatus === 'string' && rawStatus.trim()) {
    return rawStatus.trim().toUpperCase();
  }
  return 'UNKNOWN';
}

/**
 * Return true if an account status is closed or canceled.
 * @param {string|number} status
 * @returns {boolean}
 */
export function isClosedOrCanceledStatus(status) {
  return CLOSED_OR_CANCELED_STATUSES.has(normalizeCustomerStatus(status));
}

/**
 * Return true if an account status is suspended.
 * @param {string|number} status
 * @returns {boolean}
 */
export function isSuspendedStatus(status) {
  return normalizeCustomerStatus(status) === SUSPENDED_STATUS;
}

/**
 * Parse a customer_client GAQL row into a normalized account record.
 * @param {Object} row
 * @returns {Object|null}
 */
function parseCustomerClientRow(row) {
  const cc = row?.customer_client;
  if (!cc || cc.id === undefined || cc.id === null) {
    return null;
  }

  let id;
  try {
    id = normalizeCustomerId(String(cc.id), 'customer_client.id');
  } catch {
    id = String(cc.id);
  }

  return {
    id,
    name: cc.descriptive_name || '',
    is_manager: Boolean(cc.manager),
    currency: cc.currency_code || null,
    timezone: cc.time_zone || null,
    status: normalizeCustomerStatus(cc.status),
    level: typeof cc.level === 'number' ? cc.level : null,
  };
}

/**
 * Run an async worker over items with bounded concurrency.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency || DEFAULT_WALK_CONCURRENCY, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: limit }, () => runWorker());
  await Promise.all(workers);
  return results;
}

/**
 * Extract 10-digit customer IDs from listAccessibleCustomers response.
 * @param {Object} response
 * @returns {string[]}
 */
function parseAccessibleCustomerIds(response) {
  const resourceNames = response?.resource_names || [];
  const ids = [];
  const seen = new Set();

  for (const rn of resourceNames) {
    if (typeof rn !== 'string') continue;
    const rawId = rn.replace(/^customers\//, '');
    try {
      const normalized = normalizeCustomerId(rawId, 'accessible_customer_id');
      if (!seen.has(normalized)) {
        seen.add(normalized);
        ids.push(normalized);
      }
    } catch {
      // Ignore malformed entries
    }
  }

  return ids;
}

/**
 * Query a single root customer's customer_client hierarchy.
 * @param {string} rootId
 * @param {(customerId: string, loginCustomerId?: string) => Object} createCustomerClient
 * @returns {Promise<Array<Object>>}
 */
async function queryHierarchy(rootId, createCustomerClient) {
  const query = buildQuery(TEMPLATES.LIST_ACCOUNTS, { filters: '' });
  const customer = createCustomerClient(rootId, rootId);
  const rows = await customer.query(query);
  return (rows || []).map(parseCustomerClientRow).filter(Boolean);
}

/**
 * Detect whether an error indicates an authorization/permission failure
 * (e.g., wrong/stale login_customer_id or revoked MCC link).
 * @param {any} error
 * @returns {boolean}
 */
export function isPermissionError(error) {
  if (!error) return false;

  // gRPC PERMISSION_DENIED = 7, HTTP 403
  if (error.code === 7 || error.code === 'PERMISSION_DENIED' || error.status === 403 || error.response?.status === 403) {
    return true;
  }

  const checkErrorItem = (item) => {
    const code = item?.error_code;
    if (code && typeof code === 'object') {
      if (code.authorization_error !== undefined && code.authorization_error !== null) {
        return true;
      }
    }
    const msg = String(item?.message || '');
    return /USER_PERMISSION_DENIED|PERMISSION_DENIED|ACTION_NOT_PERMITTED|login-customer-id/i.test(msg);
  };

  if (Array.isArray(error.errors) && error.errors.some(checkErrorItem)) {
    return true;
  }
  if (Array.isArray(error.failures) && error.failures.some(checkErrorItem)) {
    return true;
  }
  if (Array.isArray(error.cause?.details)) {
    for (const detail of error.cause.details) {
      if (Array.isArray(detail?.errors) && detail.errors.some(checkErrorItem)) {
        return true;
      }
    }
  }

  const combinedMessage = `${error.message || ''} ${error.details || ''}`;
  return /USER_PERMISSION_DENIED|PERMISSION_DENIED|ACTION_NOT_PERMITTED|does not have permission|login-customer-id/i.test(combinedMessage);
}

/**
 * Compute top-level MCCs from a map of rootId -> accounts.
 * A manager root M2 is nested inside manager root M1 if M2 !== M1 and M2 appears
 * in M1's customer_client list (and M1 is a manager).
 *
 * @param {Map<string, Array<Object>>} hierarchies
 * @returns {{
 *   managerRoots: Set<string>,
 *   topLevelManagersForAccount: Map<string, string[]>,
 *   accountInfoById: Map<string, Object>
 * }}
 */
export function analyzeHierarchies(hierarchies) {
  const managerRoots = new Set();
  const rootChildrenMap = new Map(); // managerRootId -> Set<childAccountId>
  const accountInfoById = new Map();

  for (const [rootId, accounts] of hierarchies.entries()) {
    const selfRow = accounts.find(a => a.id === rootId);
    const isManagerRoot = selfRow ? selfRow.is_manager : accounts.some(a => a.id !== rootId);

    for (const account of accounts) {
      if (!accountInfoById.has(account.id)) {
        accountInfoById.set(account.id, account);
      } else {
        // Prefer richer/non-empty name
        const existing = accountInfoById.get(account.id);
        if (!existing.name && account.name) {
          accountInfoById.set(account.id, account);
        }
      }
    }

    if (isManagerRoot) {
      managerRoots.add(rootId);
      const children = new Set(accounts.map(a => a.id));
      rootChildrenMap.set(rootId, children);
    }
  }

  // For each target account, find all accessible manager roots containing it,
  // then collapse nested sub-MCCs so only top-level MCCs remain.
  const managersContainingAccount = new Map();
  for (const [managerId, children] of rootChildrenMap.entries()) {
    for (const childId of children) {
      if (!managersContainingAccount.has(childId)) {
        managersContainingAccount.set(childId, []);
      }
      managersContainingAccount.get(childId).push(managerId);
    }
  }

  const topLevelManagersForAccount = new Map();
  for (const [accountId, containingManagers] of managersContainingAccount.entries()) {
    const topLevel = containingManagers.filter(candidateId => {
      // candidateId is NOT top-level if another containing manager strictly contains candidateId
      // (without mutual cycle)
      return !containingManagers.some(otherId =>
        otherId !== candidateId &&
        rootChildrenMap.get(otherId)?.has(candidateId) &&
        !rootChildrenMap.get(candidateId)?.has(otherId)
      );
    });
    topLevel.sort();
    topLevelManagersForAccount.set(accountId, topLevel);
  }

  return { managerRoots, topLevelManagersForAccount, accountInfoById };
}

/**
 * Discover all accessible accounts by calling listAccessibleCustomers and walking
 * each accessible root with bounded concurrency. A failure on one account does
 * not fail the walk.
 *
 * @param {Object} options
 * @param {string} options.credentialKey
 * @param {() => Promise<{ resource_names: string[] }>} options.listAccessibleCustomers
 * @param {(customerId: string, loginCustomerId?: string) => Object} options.createCustomerClient
 * @param {boolean} [options.forceRefresh=false]
 * @param {number} [options.concurrency=4]
 * @param {number} [options.cacheTtlMs=300000]
 * @returns {Promise<{
 *   accessibleRootIds: string[],
 *   hierarchies: Map<string, Array<Object>>,
 *   failedRoots: Array<{ id: string, error: string }>,
 *   fromCache: boolean
 * }>}
 */
export async function discoverAccessibleHierarchies({
  credentialKey,
  listAccessibleCustomers,
  createCustomerClient,
  preferredRootId = null,
  forceRefresh = false,
  concurrency = DEFAULT_WALK_CONCURRENCY,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
}) {
  const cache = getCredentialCache(credentialKey);
  const now = Date.now();

  if (!forceRefresh && cache.fullDiscovery && (now - cache.fullDiscovery.fetchedAt) < cacheTtlMs) {
    return {
      accessibleRootIds: cache.fullDiscovery.accessibleRootIds,
      hierarchies: cache.fullDiscovery.hierarchies,
      failedRoots: cache.fullDiscovery.failedRoots,
      fromCache: true,
    };
  }

  const accessibleResponse = await listAccessibleCustomers();
  const accessibleRootIds = parseAccessibleCustomerIds(accessibleResponse);

  const hierarchies = new Map();
  const failedRoots = [];
  // Non-manager client accounts already discovered inside an MCC hierarchy can never
  // manage other accounts; skipping direct customer_client queries on them avoids
  // dozens of redundant round trips on cold start while preserving full ambiguity detection.
  const knownNonManagers = new Set();

  const recordDiscoveredNonManagers = (parentRootId, accounts) => {
    for (const acc of accounts) {
      if (acc.id !== parentRootId && !acc.is_manager) {
        knownNonManagers.add(acc.id);
      }
    }
  };

  // Pre-seed from any fresh cached preferred hierarchies so we skip querying their
  // non-manager child accounts immediately when falling through from Step 2 -> Step 3.
  if (!forceRefresh) {
    for (const rootId of accessibleRootIds) {
      const pref = cache.preferredHierarchies.get(rootId);
      if (pref && (now - pref.fetchedAt) < cacheTtlMs) {
        hierarchies.set(rootId, pref.accounts);
        recordDiscoveredNonManagers(rootId, pref.accounts);
      }
    }
  }

  // Prioritize preferredRootId (when present) so its MCC hierarchy is walked first.
  const walkOrder = [...accessibleRootIds];
  if (preferredRootId) {
    const idx = walkOrder.indexOf(preferredRootId);
    if (idx > 0) {
      walkOrder.splice(idx, 1);
      walkOrder.unshift(preferredRootId);
    }
  }

  await mapWithConcurrency(walkOrder, concurrency, async (rootId) => {
    if (hierarchies.has(rootId) || knownNonManagers.has(rootId)) {
      return;
    }

    try {
      const accounts = await queryHierarchy(rootId, createCustomerClient);
      hierarchies.set(rootId, accounts);
      cache.preferredHierarchies.set(rootId, { accounts, fetchedAt: Date.now() });
      recordDiscoveredNonManagers(rootId, accounts);
    } catch (error) {
      // Evict any previously cached hierarchy for this root so failed refreshes never leave stale data
      cache.preferredHierarchies.delete(rootId);
      const msg = redactSecrets(error?.message || String(error));
      failedRoots.push({
        id: rootId,
        error: msg,
        isPermissionError: isPermissionError(error),
      });
    }
  });

  cache.fullDiscovery = {
    accessibleRootIds,
    hierarchies,
    failedRoots,
    fetchedAt: Date.now(),
  };

  return {
    accessibleRootIds,
    hierarchies,
    failedRoots,
    fromCache: false,
  };
}

/**
 * Walk a single explicit MCC hierarchy (used when list_accounts receives an explicit login_customer_id).
 * @param {Object} options
 * @param {string} options.loginCustomerId
 * @param {(customerId: string, loginCustomerId?: string) => Object} options.createCustomerClient
 * @returns {Promise<Array<Object>>}
 */
export async function listAccountsUnderMcc({ loginCustomerId, createCustomerClient }) {
  const normalizedMcc = normalizeCustomerId(loginCustomerId, 'login_customer_id');
  const accounts = await queryHierarchy(normalizedMcc, createCustomerClient);
  return accounts.map(acc => ({
    ...acc,
    login_customer_id: normalizedMcc,
  }));
}

/**
 * Resolve login_customer_id for a target customer_id following the 4-step order:
 *   1. Explicit login_customer_id (forced)
 *   2. Preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID env var (1-query hierarchy check first)
 *   3. Single top-level accessible MCC hierarchy containing customerId (refuses if ambiguous)
 *   4. Direct access to customerId
 *
 * @param {Object} options
 * @param {string} options.customerId - Target 10-digit customer ID
 * @param {string} [options.explicitLoginCustomerId] - Explicit tool param login_customer_id
 * @param {string} [options.preferredLoginCustomerId] - Preferred env var GOOGLE_ADS_LOGIN_CUSTOMER_ID
 * @param {string} options.credentialKey - Stable hash key for the active credential
 * @param {() => Promise<{ resource_names: string[] }>} options.listAccessibleCustomers
 * @param {(customerId: string, loginCustomerId?: string) => Object} options.createCustomerClient
 * @param {boolean} [options.forceRefresh=false]
 * @param {number} [options.concurrency=4]
 * @param {number} [options.cacheTtlMs=300000]
 * @returns {Promise<{ loginCustomerId: string | null, source: 'explicit' | 'preferred_env' | 'hierarchy' | 'direct', fromCache: boolean }>}
 */
export async function resolveLoginCustomerId({
  customerId,
  explicitLoginCustomerId,
  preferredLoginCustomerId,
  credentialKey,
  listAccessibleCustomers,
  createCustomerClient,
  forceRefresh = false,
  concurrency = DEFAULT_WALK_CONCURRENCY,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
}) {
  const targetId = normalizeCustomerId(customerId, 'customer_id');

  // Step 1: Explicit login_customer_id (forced)
  if (explicitLoginCustomerId) {
    const normalizedExplicit = normalizeCustomerId(explicitLoginCustomerId, 'login_customer_id');
    return {
      loginCustomerId: normalizedExplicit,
      source: 'explicit',
      fromCache: false,
    };
  }

  const cache = getCredentialCache(credentialKey);
  const now = Date.now();

  // Step 2: Preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID env var (check its hierarchy first in 1 query)
  let preferredFailure = null;
  if (preferredLoginCustomerId) {
    const preferredId = normalizeCustomerId(preferredLoginCustomerId, 'GOOGLE_ADS_LOGIN_CUSTOMER_ID');
    let preferredAccounts = null;
    let preferredFromCache = false;

    if (!forceRefresh) {
      const cached = cache.preferredHierarchies.get(preferredId);
      if (cached && (now - cached.fetchedAt) < cacheTtlMs) {
        preferredAccounts = cached.accounts;
        preferredFromCache = true;
      }
    }

    if (!preferredAccounts) {
      try {
        preferredAccounts = await queryHierarchy(preferredId, createCustomerClient);
        cache.preferredHierarchies.set(preferredId, {
          accounts: preferredAccounts,
          fetchedAt: Date.now(),
        });
      } catch (err) {
        // Invalidate cached preferred hierarchy so subsequent calls do not rely on stale entries
        cache.preferredHierarchies.delete(preferredId);
        const redactedMsg = redactSecrets(err?.message || String(err));

        if (isPermissionError(err)) {
          // Do NOT silently fall through to another MCC when the preferred MCC denies permission
          cache.fullDiscovery = null;
          const wrapped = new Error(
            `Permission denied while checking preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID ${preferredId} for customer ${targetId}: ` +
            `${redactedMsg}. Refusing to fall back to another MCC automatically — pass login_customer_id explicitly ` +
            `or update GOOGLE_ADS_LOGIN_CUSTOMER_ID.`
          );
          if (err && typeof err === 'object') {
            if (err.errors) wrapped.errors = err.errors;
            if (err.code !== undefined) wrapped.code = err.code;
            wrapped.cause = err;
          }
          throw wrapped;
        }

        // Non-permission failure: record so wider discovery does not conceal ambiguity
        preferredFailure = {
          id: preferredId,
          error: redactedMsg,
          isPermissionError: false,
        };
      }
    }

    if (preferredAccounts && preferredAccounts.some(acc => acc.id === targetId)) {
      return {
        loginCustomerId: preferredId,
        source: 'preferred_env',
        fromCache: preferredFromCache,
      };
    }
  }

  // Step 3 & Step 4: Wider discovery across accessible customers
  const normalizedPreferredRoot = preferredLoginCustomerId
    ? normalizeCustomerId(preferredLoginCustomerId, 'GOOGLE_ADS_LOGIN_CUSTOMER_ID')
    : null;
  const evaluateDiscovery = async (refresh) => {
    const discovery = await discoverAccessibleHierarchies({
      credentialKey,
      listAccessibleCustomers,
      createCustomerClient,
      preferredRootId: normalizedPreferredRoot,
      forceRefresh: refresh,
      concurrency,
      cacheTtlMs,
    });

    const { topLevelManagersForAccount, accountInfoById } = analyzeHierarchies(discovery.hierarchies);
    const candidateMccs = topLevelManagersForAccount.get(targetId) || [];

    if (candidateMccs.length > 1) {
      const candidateDescriptions = candidateMccs.map(id => {
        const info = accountInfoById.get(id);
        return info?.name ? `${id} (${info.name})` : id;
      });
      throw new Error(
        `Ambiguous login_customer_id for customer ${targetId}: reachable from multiple top-level MCCs: ` +
        `${candidateDescriptions.join(', ')}. Pass login_customer_id explicitly to select one.`
      );
    }

    const unresolvedRoots = [...discovery.failedRoots];
    if (
      preferredFailure &&
      !discovery.hierarchies.has(preferredFailure.id) &&
      !unresolvedRoots.some(r => r.id === preferredFailure.id)
    ) {
      unresolvedRoots.push(preferredFailure);
    }

    // If any accessible root failed inspection, we cannot guarantee uniqueness (an uninspected
    // root could be a second MCC managing targetId, or a revoked/denied hierarchy).
    if (unresolvedRoots.length > 0) {
      return {
        found: false,
        incomplete: true,
        unresolvedRoots,
        candidateMccs,
        discovery,
      };
    }

    if (candidateMccs.length === 1) {
      return {
        found: true,
        result: {
          loginCustomerId: candidateMccs[0],
          source: 'hierarchy',
          fromCache: discovery.fromCache,
        },
      };
    }

    // Step 4: Direct access to the customer
    if (discovery.accessibleRootIds.includes(targetId)) {
      return {
        found: true,
        result: {
          loginCustomerId: null,
          source: 'direct',
          fromCache: discovery.fromCache,
        },
      };
    }

    return { found: false, incomplete: false, unresolvedRoots: [], candidateMccs, discovery };
  };

  let attempt = await evaluateDiscovery(forceRefresh);
  if (attempt.found) {
    return attempt.result;
  }

  // If the first attempt came from a stale cache, refresh once before failing
  if (attempt.discovery.fromCache && !forceRefresh) {
    attempt = await evaluateDiscovery(true);
    if (attempt.found) {
      return attempt.result;
    }
  }

  if (attempt.incomplete && attempt.unresolvedRoots.length > 0) {
    const failedSummary = attempt.unresolvedRoots
      .map(r => `${r.id} (${r.error})`)
      .join('; ');
    const foundHint = attempt.candidateMccs.length === 1
      ? ` Found candidate MCC ${attempt.candidateMccs[0]}, but uniqueness cannot be verified because some accessible accounts failed inspection.`
      : '';
    const hasPerm = attempt.unresolvedRoots.some(r => r.isPermissionError);
    const err = new Error(
      `Could not safely resolve login_customer_id for customer ${targetId}: ` +
      `${hasPerm ? 'permission error during account discovery' : 'incomplete account discovery'} ` +
      `(failed roots: ${failedSummary}).${foundHint} Pass login_customer_id explicitly to select a route.`
    );
    if (hasPerm) {
      err.code = 7;
    }
    throw err;
  }

  throw new Error(
    `Could not resolve access to customer ${targetId}: not found in any accessible MCC hierarchy or directly accessible accounts. ` +
    `Run list_accounts to inspect accessible accounts, or pass login_customer_id explicitly.`
  );
}
