/**
 * apply_changes tool (destructive)
 * Verifies the signed single-use HMAC token against the exact normalized operations,
 * customer_id, login_customer_id, and partial_failure setting; records the token as
 * consumed BEFORE sending the write RPC; and returns the IDs/resource_names of what changed.
 */

import { getCustomerClient, resolveCustomerRouting } from '../auth.js';
import { formatSuccess, formatError } from '../utils/response-format.js';
import { getMutationContext, readOnlyEnabled } from '../utils/validation.js';
import {
  normalizeOperations,
  extractResultResourceName,
  extractIdFromResourceName,
  extractPartialFailureErrors,
  MAX_OPERATIONS_PER_PROPOSAL,
} from '../utils/operation-transform.js';
import { verifyAndConsumeProposalToken } from '../utils/proposal-token.js';
import { mutateResourcesWithFieldMasks } from '../utils/field-mask.js';

/**
 * Apply previously proposed changes after verifying the single-use signed token.
 *
 * @param {Object} params
 * @param {string} [params.customer_id]
 * @param {string} [params.login_customer_id]
 * @param {Array} params.operations
 * @param {string} params.token
 * @param {boolean} [params.partial_failure=false]
 * @param {Object} [_deps] - Optional dependency overrides for testing
 * @returns {Promise<Object>} MCP CallToolResult
 */
export async function applyChanges(params = {}, _deps = {}) {
  try {
    if (readOnlyEnabled()) throw new Error('apply_changes is disabled in read-only mode (GOOGLE_ADS_READ_ONLY)');
    const { customerId, partialFailure } = getMutationContext(params, { apply: true });
    const maxOps = _deps.maxOperations ?? MAX_OPERATIONS_PER_PROPOSAL;

    if (typeof params.token !== 'string' || !params.token.trim()) {
      throw new Error('token parameter is required. Call propose_changes first to obtain a valid token.');
    }

    const { operations: normalizedOps } = normalizeOperations(
      params.operations,
      { maxOperations: maxOps, customerId }
    );

    // Resolve login_customer_id before checking the token so the exact routing
    // is verified against what was bound into the HMAC.
    // Note: apply_changes intentionally does NOT use withResolvedCustomer — it executes
    // strictly against the exact login_customer_id bound into the verified token.
    const resolution = _deps.resolveRouting
      ? await _deps.resolveRouting({
          customerId,
          explicitLoginCustomerId: params.login_customer_id,
          credentials: _deps.credentials,
          forceRefresh: false,
        })
      : await resolveCustomerRouting(
          {
            customerId,
            explicitLoginCustomerId: params.login_customer_id,
            credentials: _deps.credentials,
            forceRefresh: false,
          },
          _deps
        );

    // Constant-time verification + single-use consumption BEFORE sending the write RPC
    verifyAndConsumeProposalToken({
      token: params.token,
      normalizedOperations: normalizedOps,
      customerId,
      loginCustomerId: resolution.loginCustomerId,
      partialFailure,
      nowMs: _deps.nowMs,
      signingKey: _deps.signingKey,
    });

    const createClient = _deps.createCustomerClient || getCustomerClient;
    const customer = createClient(customerId, resolution.loginCustomerId, _deps.credentials);

    const response = await mutateResourcesWithFieldMasks(customer, normalizedOps, {
      partial_failure: partialFailure,
      validate_only: false,
    });

    const rawResponses = response?.mutate_operation_responses || [];
    const partialFailureErrors = extractPartialFailureErrors(response?.partial_failure_error);

    const results = normalizedOps.map((op, index) => {
      const rn = extractResultResourceName(rawResponses[index]);
      return {
        index,
        entity: op.entity,
        operation: op.operation,
        resource_name: rn,
        id: extractIdFromResourceName(rn),
        applied: Boolean(rn),
      };
    });

    // Count successes strictly from actual populated operation results
    const successCount = results.filter(r => r.applied).length;
    const failureCount = Math.max(0, normalizedOps.length - successCount);
    const metadata = {
      customer_id: customerId,
      login_customer_id: resolution.loginCustomerId,
      login_customer_source: resolution.source,
      partial_failure: partialFailure,
      operations_count: normalizedOps.length,
      success_count: successCount,
      failure_count: failureCount,
      ...(partialFailureErrors.length > 0 ? { errors: partialFailureErrors } : {}),
    };
    if (successCount === 0) {
      return formatError({
        message: 'Google confirmed no operations. The proposal token is consumed. Check live state before proposing again.',
        errors: partialFailureErrors,
      }, { data: results, metadata });
    }
    const summary = failureCount > 0
      ? `Applied ${successCount} of ${normalizedOps.length} operation(s). ${failureCount} unconfirmed. Check live state before retrying.`
      : `Applied ${successCount} operation${successCount !== 1 ? 's' : ''} successfully`;
    return formatSuccess({ summary, data: results, metadata });
  } catch (error) {
    return formatError(error);
  }
}
