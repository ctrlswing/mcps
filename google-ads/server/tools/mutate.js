import { withResolvedCustomer } from '../auth.js';
import { formatSuccess, formatError } from '../utils/response-format.js';
import { normalizeOperations } from '../utils/operation-transform.js';
import { getCustomerId } from '../utils/validation.js';

/**
 * Extract resource_name from a single Google Ads MutateOperationResponse item.
 * @param {Object} item
 * @returns {string|null}
 */
export function extractResultResourceName(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }
  if (item.response && item[item.response]?.resource_name) {
    return item[item.response].resource_name;
  }
  if (typeof item.resource_name === 'string' && item.resource_name) {
    return item.resource_name;
  }
  for (const [key, value] of Object.entries(item)) {
    if (
      key.endsWith('_result') &&
      value &&
      typeof value === 'object' &&
      typeof value.resource_name === 'string' &&
      value.resource_name
    ) {
      return value.resource_name;
    }
  }
  return null;
}

/**
 * Extract normalized error entries from response.partial_failure_error.
 * @param {Object|null|undefined} partialFailureError
 * @returns {Array<Object>}
 */
export function extractPartialFailureErrors(partialFailureError) {
  if (!partialFailureError) {
    return [];
  }

  const errorDetails = partialFailureError.errors
    || partialFailureError.details
    || [];

  return errorDetails.map(error => {
    const fieldPath = error.location?.field_path_elements?.map(e => e.field_name).join('.') || null;
    return {
      message: error.message || error.error_message || JSON.stringify(error),
      error_code: error.error_code || error.code,
      operation_index: error.location?.field_path_elements?.[0]?.index ?? -1,
      field_path: fieldPath,
      trigger: error.trigger?.string_value || null,
    };
  });
}

/**
 * Process a GoogleAdsService.Mutate response into extracted results and accurate counts.
 * For real executions (dry_run=false), success_count is counted directly from the
 * populated per-operation results rather than operations.length - errorCount.
 *
 * @param {Object} response
 * @param {number} operationCount
 * @param {boolean} dryRun
 * @returns {{ extractedResults: Array, partialFailureErrors: Array, successCount: number, failCount: number }}
 */
export function processMutateResponse(response, operationCount, dryRun) {
  const results = response?.mutate_operation_responses || [];
  const partialFailureErrors = extractPartialFailureErrors(response?.partial_failure_error);

  const extractedResults = results.map(r => ({
    resource_name: extractResultResourceName(r),
  }));

  let successCount;
  let failCount;

  if (dryRun) {
    // validate_only=true returns an empty mutate_operation_responses array.
    if (partialFailureErrors.length === 0) {
      successCount = operationCount;
      failCount = 0;
    } else {
      const failedIndices = new Set(
        partialFailureErrors
          .map(e => e.operation_index)
          .filter(idx => typeof idx === 'number' && idx >= 0 && idx < operationCount)
      );
      failCount = failedIndices.size > 0
        ? failedIndices.size
        : Math.min(partialFailureErrors.length, operationCount);
      successCount = Math.max(0, operationCount - failCount);
    }
  } else {
    // Count successes from actual per-operation results (non-empty resource_name).
    successCount = extractedResults.filter(r => Boolean(r.resource_name)).length;
    failCount = Math.max(0, operationCount - successCount);
  }

  return {
    extractedResults,
    partialFailureErrors,
    successCount,
    failCount,
  };
}

/**
 * Execute mutation operations using GoogleAdsService.Mutate
 * Supports any write operation with dry_run validation
 *
 * @param {Object} params - Mutation parameters
 * @param {string} [params.customer_id] - Google Ads customer ID (optional, uses env default)
 * @param {string} [params.login_customer_id] - Optional MCC login customer ID
 * @param {Array} params.operations - Array of mutation operation objects
 * @param {boolean} [params.partial_failure=true] - Enable partial failure mode
 * @param {boolean} [params.dry_run=true] - Validate only, don't execute
 * @param {Object} [_deps] - Optional dependency overrides for testing
 * @returns {Promise<Object>} Mutation results
 */
export async function mutate(params = {}, _deps = {}) {
  const {
    login_customer_id,
    operations,
    partial_failure = true,
    dry_run = true
  } = params;

  let customer_id;
  try {
    customer_id = getCustomerId(params);
  } catch (error) {
    return formatError(error);
  }

  if (!operations || !Array.isArray(operations) || operations.length === 0) {
    return formatError(new Error('operations array is required and must contain at least one operation'));
  }

  let normalizedOps;
  try {
    const result = normalizeOperations(operations);
    normalizedOps = result.operations;
    if (result.warnings.length > 0) {
      console.error('Operation format transformations:', result.warnings);
    }
  } catch (transformError) {
    return formatError(transformError);
  }

  let response;
  let resolution;
  try {
    const routingDeps = { ..._deps };
    if (_deps.getCustomerClient && !_deps.resolveRouting && !_deps.listAccessibleCustomers) {
      routingDeps.resolveRouting = async ({ explicitLoginCustomerId }) => ({
        loginCustomerId: explicitLoginCustomerId || null,
        source: explicitLoginCustomerId ? 'explicit' : 'direct',
        fromCache: false,
      });
    }

    const outcome = await withResolvedCustomer(
      {
        customerId: customer_id,
        explicitLoginCustomerId: login_customer_id,
      },
      (customer) => customer.mutateResources(normalizedOps, {
        partial_failure,
        validate_only: dry_run
      }),
      routingDeps
    );
    response = outcome.result;
    resolution = outcome.resolution;
  } catch (error) {
    // A thrown exception means the entire RPC failed — zero operations succeeded.
    return formatError(error);
  }

  const {
    extractedResults,
    partialFailureErrors,
    successCount,
    failCount,
  } = processMutateResponse(response, operations.length, dry_run);

  let message;
  if (dry_run) {
    message = failCount > 0
      ? `Validation completed with ${failCount} failed operation(s) (${partialFailureErrors.length} error(s)) - no changes made`
      : 'Validation successful - no changes made';
  } else {
    message = failCount > 0
      ? `Mutations completed: ${successCount} succeeded, ${failCount} failed`
      : 'Mutations applied successfully';
  }

  return formatSuccess({
    summary: `${message} (${operations.length} operation${operations.length !== 1 ? 's' : ''})`,
    data: extractedResults,
    metadata: {
      dry_run,
      operations_count: operations.length,
      success_count: successCount,
      failure_count: failCount,
      customer_id,
      login_customer_id: resolution.loginCustomerId,
      login_customer_source: resolution.source,
      ...(partialFailureErrors.length > 0 && { errors: partialFailureErrors })
    }
  });
}
