/**
 * propose_changes tool (read-only)
 * Normalizes operations, validates them against Google Ads with validate_only=true,
 * computes before -> after diffs and reversibility, and mints a signed single-use
 * HMAC token (only when validation reports zero errors).
 */

import { withResolvedCustomer, getCredentials, getCredentialCacheKey } from '../auth.js';
import { formatError, redactSecrets } from '../utils/response-format.js';
import { getMutationContext } from '../utils/validation.js';
import {
  normalizeOperations,
  extractPartialFailureErrors,
  MAX_OPERATIONS_PER_PROPOSAL,
} from '../utils/operation-transform.js';
import { createProposalToken } from '../utils/proposal-token.js';
import { mutateResourcesWithFieldMasks } from '../utils/field-mask.js';
import { buildOperationDiffs, annotateMicrosDiffs } from '../utils/impact-diff.js';
import { buildImpactLookups, getCachedAccountCurrencyCode } from '../utils/impact-lookups.js';
import {
  classifyOperationReversibility,
  summarizeWorstReversibility,
  countReversibilityLevels,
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
    impact_summary: {
      type: 'object',
      properties: {
        trailing_30d_spend: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['available', 'partial', 'not_available', 'not_applicable'] },
            currency: { type: ['string', 'null'] },
            total_amount: { type: 'number' },
            total_cost_micros: { type: 'number' },
            entities: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  entity: { type: 'string' },
                  resource_name: { type: 'string' },
                  name: { type: 'string' },
                  amount: { type: 'number' },
                  cost_micros: { type: 'number' },
                },
                required: ['entity', 'resource_name', 'amount', 'cost_micros'],
              },
            },
            other_entities: {
              type: 'object',
              properties: {
                count: { type: 'integer' },
                amount: { type: 'number' },
                cost_micros: { type: 'number' },
              },
              required: ['count'],
            },
            total_omitted_reason: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['status'],
        },
        reversibility_counts: {
          type: 'object',
          properties: {
            reversible: { type: 'integer' },
            reversible_with_cost: { type: 'integer' },
            irreversible: { type: 'integer' },
            unknown: { type: 'integer' },
          },
          required: ['reversible', 'reversible_with_cost', 'irreversible', 'unknown'],
        },
        unknown_diff_count: { type: 'integer' },
      },
      required: ['trailing_30d_spend', 'reversibility_counts', 'unknown_diff_count'],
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
                display: { type: 'string' },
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
          shared_impact: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['available', 'not_available'] },
              scope: { type: 'string' },
              account_level: { type: 'boolean' },
              is_upper_bound: { type: 'boolean' },
              note: { type: 'string' },
              affected_campaign_count: { type: 'integer' },
              campaigns: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    resource_name: { type: 'string' },
                    id: { type: 'string' },
                    name: { type: 'string' },
                    status: { type: 'string' },
                  },
                  required: ['resource_name', 'id', 'name', 'status'],
                },
              },
              more_campaigns_count: { type: 'integer' },
              reason: { type: 'string' },
            },
            required: ['status', 'scope'],
          },
          trailing_30d_spend: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['available', 'not_available', 'not_applicable'] },
              currency: { type: ['string', 'null'] },
              amount: { type: 'number' },
              cost_micros: { type: 'number' },
              scope: { type: 'string' },
              is_upper_bound: { type: 'boolean' },
              reason: { type: 'string' },
            },
            required: ['status'],
          },
        },
        required: [
          'index',
          'entity',
          'operation',
          'resource_name',
          'diff_status',
          'changes',
          'reversibility',
          'trailing_30d_spend',
        ],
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
    'impact_summary',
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
    const { customerId, partialFailure } = getMutationContext(params);
    const maxOps = _deps.maxOperations ?? MAX_OPERATIONS_PER_PROPOSAL;

    const { operations: normalizedOps, warnings: transformWarnings } = normalizeOperations(
      params.operations,
      { maxOperations: maxOps, customerId }
    );

    // Validate with Google Ads (validate_only=true). Also capture the resolved customer
    // so diff and impact lookups run against the exact same validated routing.
    let resolvedCustomer = null;
    const { result: validationResponse, resolution } = await withResolvedCustomer(
      {
        customerId,
        explicitLoginCustomerId: params.login_customer_id,
        credentials: _deps.credentials,
      },
      async (customer) => {
        resolvedCustomer = customer;
        return mutateResourcesWithFieldMasks(customer, normalizedOps, {
          partial_failure: partialFailure,
          validate_only: true,
        });
      },
      _deps
    );

    // Issue NO token if Google validation reported any partial_failure_error
    if (!validationResponse || typeof validationResponse !== 'object' || Array.isArray(validationResponse)) {
      throw new Error('Missing Google validation response. No token issued.');
    }
    const validationErrors = extractPartialFailureErrors(validationResponse.partial_failure_error);
    if (validationErrors.length > 0) {
      return formatError({
        message: `Validation failed with ${validationErrors.length} error(s) — no token issued.`,
        errors: validationErrors,
      });
    }

    // Build before -> after diffs (best-effort; read failures fall back to 'unknown')
    const { diffs, beforeRecords, warnings: diffWarnings } = await buildOperationDiffs(resolvedCustomer, normalizedOps);

    // Phase 5 summary lookups: shared impact + trailing 30-day spend (best-effort; never fails proposal)
    const creds = getCredentials(_deps.credentials);
    const credentialKey = _deps.credentialKey || getCredentialCacheKey(creds);
    const {
      perOperation: impactPerOp,
      impactSummary,
      warnings: lookupWarnings,
    } = await buildImpactLookups(resolvedCustomer, normalizedOps, {
      customerId,
      credentialKey,
      beforeRecords,
      maxSharedCampaignsDetail: _deps.maxSharedCampaignsDetail,
      maxSpendEntitiesDetail: _deps.maxSpendEntitiesDetail,
    });

    // Classify reversibility from fixed table and attach impact facts
    const operationSummaries = normalizedOps.map((op, index) => {
      const diff = diffs[index];
      const impact = impactPerOp[index] || {};
      const beforeRecord = diff.resource_name ? beforeRecords.get(diff.resource_name) || null : null;
      const reversibility = classifyOperationReversibility(op, beforeRecord);
      const item = {
        index,
        entity: op.entity,
        operation: op.operation,
        resource_name: diff.resource_name,
        diff_status: diff.diff_status,
        changes: diff.changes,
        reversibility,
        trailing_30d_spend: impact.trailing_30d_spend || { status: 'not_available', reason: 'not available' },
      };
      if (diff.diff_reason) {
        item.diff_reason = diff.diff_reason;
      }
      if (impact.shared_impact) {
        item.shared_impact = impact.shared_impact;
      }
      return item;
    });

    const worstReversibility = summarizeWorstReversibility(
      operationSummaries.map(o => o.reversibility)
    );
    const reversibilityCounts = countReversibilityLevels(
      operationSummaries.map(o => o.reversibility)
    );
    const unknownReversibilityIndices = operationSummaries
      .filter(o => o.reversibility.level === 'unknown')
      .map(o => o.index);
    const unknownDiffIndices = operationSummaries
      .filter(o => o.diff_status === 'unknown')
      .map(o => o.index);

    // Annotate money *_micros diffs with factual account-currency display and non-blocking >=10x / <=0.1x warnings
    const displayCurrency =
      impactSummary.trailing_30d_spend?.currency ||
      getCachedAccountCurrencyCode({ credentialKey, customerId });
    const microsWarnings = annotateMicrosDiffs(operationSummaries, displayCurrency);

    const unknownWarnings = [];
    if (unknownReversibilityIndices.length > 0) {
      unknownWarnings.push(
        `${unknownReversibilityIndices.length} operation${unknownReversibilityIndices.length !== 1 ? 's' : ''} ` +
        `have unknown reversibility (op index: ${unknownReversibilityIndices.join(', ')}); verify impact before applying.`
      );
    }
    if (unknownDiffIndices.length > 0) {
      unknownWarnings.push(
        `${unknownDiffIndices.length} operation${unknownDiffIndices.length !== 1 ? 's' : ''} ` +
        `have unknown before/after diff (op index: ${unknownDiffIndices.join(', ')}).`
      );
    }

    const enrichedImpactSummary = {
      ...impactSummary,
      reversibility_counts: reversibilityCounts,
      unknown_diff_count: unknownDiffIndices.length,
    };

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

    const warnings = [
      ...transformWarnings,
      ...diffWarnings,
      ...lookupWarnings,
      ...microsWarnings,
      ...unknownWarnings,
    ].map(w => redactSecrets(String(w)));

    const spendSummary = enrichedImpactSummary.trailing_30d_spend;
    const spendPhrase = (
      (spendSummary.status === 'available' || spendSummary.status === 'partial') &&
      spendSummary.total_amount !== undefined
    )
      ? `; 30d spend: ${spendSummary.total_amount} ${spendSummary.currency}${spendSummary.status === 'partial' ? ' (partial)' : ''}`
      : '';

    const unknownPhrases = [];
    if (unknownReversibilityIndices.length > 0) {
      unknownPhrases.push(`${unknownReversibilityIndices.length} unknown reversibility`);
    }
    if (unknownDiffIndices.length > 0) {
      unknownPhrases.push(`${unknownDiffIndices.length} unknown diff`);
    }
    const unknownPhrase = unknownPhrases.length > 0 ? `; ${unknownPhrases.join(', ')}` : '';
    const microsAlertPhrase = microsWarnings.length > 0
      ? `; WARNING: ${microsWarnings.length} large micros change${microsWarnings.length !== 1 ? 's' : ''} (>=10x or <=0.1x) — check warnings`
      : '';

    const proposal = {
      status: 'PROPOSED',
      summary:
        `Validated ${normalizedOps.length} operation${normalizedOps.length !== 1 ? 's' : ''} ` +
        `for customer ${customerId} (no changes applied; worst reversibility: ${worstReversibility}${unknownPhrase}${spendPhrase}${microsAlertPhrase}). ` +
        `Pass the exact operations and token to apply_changes before ${expiresAt}.`,
      token,
      expires_at: expiresAt,
      customer_id: customerId,
      login_customer_id: resolution.loginCustomerId,
      login_customer_source: resolution.source,
      partial_failure: partialFailure,
      operations_count: normalizedOps.length,
      worst_reversibility: worstReversibility,
      impact_summary: enrichedImpactSummary,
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
