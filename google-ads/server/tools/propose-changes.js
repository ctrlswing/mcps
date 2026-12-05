/**
 * propose_changes tool (read-only)
 * Normalizes operations, validates them against Google Ads with validate_only=true,
 * computes before -> after diffs and reversibility, and mints a signed single-use
 * HMAC token (only when validation reports zero errors).
 */

import { withResolvedCustomer } from '../auth.js';
import { formatError, redactSecrets } from '../utils/response-format.js';
import { getCustomerId } from '../utils/validation.js';
import {
  normalizeOperations,
  extractPartialFailureErrors,
  MAX_OPERATIONS_PER_PROPOSAL,
} from '../utils/operation-transform.js';
import { createProposalToken } from '../utils/proposal-token.js';
import { buildOperationDiffs } from '../utils/impact-diff.js';
import {
  classifyOperationReversibility,
  summarizeWorstReversibility,
} from '../utils/reversibility.js';

/**
 * Published JSON Schema for propose_changes structuredContent output.
 */
export const PROPOSE_CHANGES_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['PROPOSED'] },
    summary: { type: 'string' },
    token: { type: 'string' },
    expires_at: { type: 'string' },
    customer_id: { type: 'string' },
    login_customer_id: { type: ['string', 'null'] },
    login_customer_source: { type: 'string' },
    partial_failure: { type: 'boolean' },
    operations_count: { type: 'integer' },
    worst_reversibility: {
      type: 'string',
      enum: ['reversible', 'reversible_with_cost', 'irreversible', 'unknown'],
    },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          entity: { type: 'string' },
          operation: { type: 'string', enum: ['create', 'update', 'remove'] },
          resource_name: { type: ['string', 'null'] },
          diff_status: { type: 'string', enum: ['known', 'unknown'] },
          diff_reason: { type: 'string' },
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string' },
                before: {},
                after: {},
              },
              required: ['field', 'before', 'after'],
            },
          },
          reversibility: {
            type: 'object',
            properties: {
              level: {
                type: 'string',
                enum: ['reversible', 'reversible_with_cost', 'irreversible', 'unknown'],
              },
              reason: { type: ['string', 'null'] },
            },
            required: ['level', 'reason'],
          },
        },
        required: ['index', 'entity', 'operation', 'resource_name', 'diff_status', 'changes', 'reversibility'],
      },
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: [
    'status',
    'summary',
    'token',
    'expires_at',
    'customer_id',
    'login_customer_id',
    'login_customer_source',
    'partial_failure',
    'operations_count',
    'worst_reversibility',
    'operations',
    'warnings',
  ],
};

/**
 * Validate operations with Google without applying, compute factual impact summary,
 * and return a signed single-use token in both structuredContent and text content.
 *
 * @param {Object} params
 * @param {string} [params.customer_id]
 * @param {string} [params.login_customer_id]
 * @param {Array} params.operations
 * @param {boolean} [params.partial_failure=false]
 * @param {Object} [_deps] - Optional dependency overrides for testing
 * @returns {Promise<Object>} MCP CallToolResult
 */
export async function proposeChanges(params = {}, _deps = {}) {
  try {
    const customerId = getCustomerId(params);
    const partialFailure = Boolean(params.partial_failure); // default: false (all-or-nothing)
    const maxOps = _deps.maxOperations ?? MAX_OPERATIONS_PER_PROPOSAL;

    const { operations: normalizedOps, warnings: transformWarnings } = normalizeOperations(
      params.operations,
      { maxOperations: maxOps }
    );

    // Validate with Google Ads (validate_only=true). Also capture the resolved customer
    // so diff lookups run against the exact same validated routing.
    let resolvedCustomer = null;
    const { result: validationResponse, resolution } = await withResolvedCustomer(
      {
        customerId,
        explicitLoginCustomerId: params.login_customer_id,
      },
      async (customer) => {
        resolvedCustomer = customer;
        return customer.mutateResources(normalizedOps, {
          partial_failure: partialFailure,
          validate_only: true,
        });
      },
      _deps
    );

    // Issue NO token if Google validation reported any partial_failure_error
    const validationErrors = extractPartialFailureErrors(validationResponse?.partial_failure_error);
    if (validationErrors.length > 0) {
      return formatError({
        message: `Validation failed with ${validationErrors.length} error(s) — no token issued.`,
        errors: validationErrors,
      });
    }

    // Build before -> after diffs (best-effort; read failures fall back to 'unknown')
    const { diffs, warnings: diffWarnings } = await buildOperationDiffs(resolvedCustomer, normalizedOps);

    // Classify reversibility from fixed table
    const operationSummaries = normalizedOps.map((op, index) => {
      const diff = diffs[index];
      const reversibility = classifyOperationReversibility(op);
      const item = {
        index,
        entity: op.entity,
        operation: op.operation,
        resource_name: diff.resource_name,
        diff_status: diff.diff_status,
        changes: diff.changes,
        reversibility,
      };
      if (diff.diff_reason) {
        item.diff_reason = diff.diff_reason;
      }
      return item;
    });

    const worstReversibility = summarizeWorstReversibility(
      operationSummaries.map(o => o.reversibility)
    );

    // Mint HMAC token bound to normalized operations, customer_id, login_customer_id, partial_failure, expiry
    const { token, expiresAt } = createProposalToken({
      normalizedOperations: normalizedOps,
      customerId,
      loginCustomerId: resolution.loginCustomerId,
      partialFailure,
      ttlSeconds: _deps.ttlSeconds,
      nowMs: _deps.nowMs,
      signingKey: _deps.signingKey,
    });

    const warnings = [...transformWarnings, ...diffWarnings].map(w => redactSecrets(String(w)));

    const proposal = {
      status: 'PROPOSED',
      summary:
        `Validated ${normalizedOps.length} operation${normalizedOps.length !== 1 ? 's' : ''} ` +
        `for customer ${customerId} (no changes applied; worst reversibility: ${worstReversibility}). ` +
        `Pass the exact operations and token to apply_changes before ${expiresAt}.`,
      token,
      expires_at: expiresAt,
      customer_id: customerId,
      login_customer_id: resolution.loginCustomerId,
      login_customer_source: resolution.source,
      partial_failure: partialFailure,
      operations_count: normalizedOps.length,
      worst_reversibility: worstReversibility,
      operations: operationSummaries,
      warnings,
    };

    return {
      structuredContent: proposal,
      content: [{
        type: 'text',
        text: JSON.stringify(proposal),
      }],
    };
  } catch (error) {
    return formatError(error);
  }
}
