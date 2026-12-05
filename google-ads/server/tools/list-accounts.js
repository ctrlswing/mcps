import { discoverAccounts, enumerateMccAccounts } from '../auth.js';
import { analyzeHierarchies, isClosedOrCanceledStatus } from '../utils/account-resolver.js';
import { formatSuccess, formatError } from '../utils/response-format.js';
import { normalizeCustomerId } from '../utils/validation.js';

/**
 * List all accessible Google Ads accounts.
 *
 * Without explicit login_customer_id:
 *   Calls listAccessibleCustomers, then walks each reachable MCC/account with
 *   bounded concurrency. A failure on one root does not fail the walk.
 * With explicit login_customer_id:
 *   Enumerates only that MCC's hierarchy.
 *
 * Closed and canceled accounts are omitted unless include_closed_accounts=true.
 * Manager accounts are omitted unless include_manager_accounts=true.
 *
 * @param {Object} [params]
 * @param {string} [params.login_customer_id] - Optional explicit MCC ID to enumerate
 * @param {boolean} [params.include_manager_accounts=false] - Include MCC accounts
 * @param {boolean} [params.include_closed_accounts=false] - Include CLOSED/CANCELED accounts
 * @param {Object} [_deps] - Optional dependency overrides for testing
 * @returns {Promise<Object>} MCP response with account list
 */
export async function listAccounts(params = {}, _deps = {}) {
  try {
    const includeManagers = Boolean(params.include_manager_accounts);
    const includeClosed = Boolean(params.include_closed_accounts);
    const warnings = [];

    let allAccounts = [];
    let loginCustomerId = null;
    let loginCustomerSource = 'accessible_customers';
    let accessibleRootsChecked = 0;
    let failedRoots = [];

    if (params.login_customer_id) {
      loginCustomerId = normalizeCustomerId(params.login_customer_id, 'login_customer_id');
      loginCustomerSource = 'explicit';
      allAccounts = await enumerateMccAccounts({ loginCustomerId }, _deps);
      accessibleRootsChecked = 1;
    } else {
      const discovery = await discoverAccounts({ forceRefresh: Boolean(params.refresh) }, _deps);
      accessibleRootsChecked = discovery.accessibleRootIds.length;
      failedRoots = discovery.failedRoots;

      for (const failed of failedRoots) {
        warnings.push(`Failed to query accessible account ${failed.id}: ${failed.error}`);
      }

      const { topLevelManagersForAccount, accountInfoById } = analyzeHierarchies(discovery.hierarchies);

      for (const account of accountInfoById.values()) {
        const topMccs = topLevelManagersForAccount.get(account.id) || [];
        const entry = {
          id: account.id,
          name: account.name,
          is_manager: account.is_manager,
          currency: account.currency,
          timezone: account.timezone,
          status: account.status,
          login_customer_id: topMccs.length === 1 ? topMccs[0] : null,
        };
        if (topMccs.length > 1) {
          entry.candidate_login_customer_ids = topMccs;
        }
        allAccounts.push(entry);
      }

      allAccounts.sort((a, b) => a.id.localeCompare(b.id));
    }

    const totalDiscovered = allAccounts.length;
    const closedExcluded = includeClosed
      ? 0
      : allAccounts.filter(a => isClosedOrCanceledStatus(a.status)).length;

    let accounts = includeClosed
      ? allAccounts
      : allAccounts.filter(a => !isClosedOrCanceledStatus(a.status));

    if (!includeManagers) {
      accounts = accounts.filter(a => !a.is_manager);
    }

    const managerCount = accounts.filter(a => a.is_manager).length;
    const clientCount = accounts.length - managerCount;

    return formatSuccess({
      summary: `Found ${accounts.length} accessible account${accounts.length !== 1 ? 's' : ''} (${clientCount} client, ${managerCount} manager)`,
      data: accounts,
      metadata: {
        login_customer_id: loginCustomerId,
        login_customer_source: loginCustomerSource,
        totalAccounts: accounts.length,
        clientAccounts: clientCount,
        managerAccounts: managerCount,
        totalDiscovered,
        closedExcluded,
        accessibleRootsChecked,
        ...(failedRoots.length > 0 ? { failedRoots } : {}),
        warnings,
      }
    });
  } catch (error) {
    return formatError(error);
  }
}
