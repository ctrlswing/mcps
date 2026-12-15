import { bingRequest } from '../http.js';
import { formatError, formatSuccess, redactSecrets } from '../utils/response-format.js';
import { getAccountId, getCustomerId, readOnlyEnabled } from '../utils/validation.js';
import {
  validateOperations,
  groupOperations,
  buildApiRequest,
  normalizeResponse,
  buildRequestPreview
} from '../utils/mutate-operations.js';

export const MUTATE_TOOL = {
  name: 'mutate',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  description: 'Execute write operations on Microsoft Advertising entities. Supports campaigns, ad_groups, keywords, ads, and negative_keywords. Default dry_run=true previews the request locally. Only an explicit JSON false writes. Inspect the preview first.\n\nOperation format examples:\n- Campaign update: { entity: "campaigns", update: { Id: "123", DailyBudget: 50 } }\n- Keyword create: { entity: "keywords", create: { ad_group_id: "456", Text: "shoes", MatchType: "Exact", Bid: { Amount: 1.5 } } }\n- Negative keyword create: { entity: "negative_keywords", create: { entity_id: "789", entity_type: "Campaign", Text: "free", MatchType: "Phrase" } }\n- Remove: { entity: "keywords", remove: { Id: "321", ad_group_id: "456" } }',
  inputSchema: {
    type: 'object',
    properties: {
      account_id: {
        type: 'string',
        description: 'Account ID (uses BING_ADS_ACCOUNT_ID when omitted)'
      },
      customer_id: {
        type: 'string',
        description: 'Customer ID (uses BING_ADS_CUSTOMER_ID when omitted)'
      },
      operations: {
        type: 'array',
        description: 'Array of operations. Each needs "entity" (campaigns|ad_groups|keywords|ads|negative_keywords) and one of "create", "update", or "remove". Keywords and ads require ad_group_id inside the action object. Ad groups require campaign_id. Negative keywords require entity_id and entity_type (Campaign or AdGroup).',
        minItems: 1,
        items: { type: 'object' }
      },
      partial_failure: {
        type: 'boolean',
        description: 'Continue after group failures (default: true). False stops later groups and cannot roll back writes.',
        default: true
      },
      dry_run: {
        type: 'boolean',
        description: 'Validate only, no API calls (default: true)',
        default: true
      }
    },
    required: ['operations'],
    additionalProperties: false
  }
};

export async function mutate(params = {}, dependencies = {}) {
  const request = dependencies.request || bingRequest;

  try {
    if (!params || typeof params !== 'object' || Object.keys(params).some(key => !Object.hasOwn(MUTATE_TOOL.inputSchema.properties, key))) {
      throw new Error('Invalid mutate parameters. Check account_id, customer_id, operations, dry_run, and partial_failure.');
    }
    const operations = params.operations;
    const accountId = getAccountId(params);
    const customerId = getCustomerId(params);
    if (readOnlyEnabled()) throw new Error('mutate is disabled in read-only mode (BING_ADS_READ_ONLY)');
    const { partial_failure: partialFailure = true, dry_run: dryRun = true } = params;
    if (typeof dryRun !== 'boolean' || typeof partialFailure !== 'boolean') {
      throw new Error('Invalid dry_run or partial_failure: expected JSON booleans. Only dry_run: false executes writes.');
    }

    // Validate all operations
    const validationErrors = validateOperations(operations, accountId);
    if (validationErrors.length > 0) {
      const errorMsg = validationErrors
        .map((e) => `[${e.index}] ${e.message}`)
        .join('; ');
      throw new Error(`Invalid operations: ${errorMsg}`);
    }

    // Dry-run: preview what would be sent
    if (dryRun) {
      const preview = buildRequestPreview(operations, accountId);
      return formatSuccess({
        summary: `Dry run: ${operations.length} operation(s) validated. ${preview.requests.length} API call(s) would be made. Client-side validation only — no changes applied.`,
        data: preview.requests,
        metadata: {
          dryRun: true,
          operationCount: operations.length,
          apiCallCount: preview.requests.length,
          accountId,
          customerId
        }
      });
    }

    // Live execution
    // Build every request before the first write. An invalid later group must
    // not leave earlier changes applied without a result.
    const groups = groupOperations(operations, accountId).map(group => ({
      request: buildApiRequest(group, accountId),
      indices: group.items.map(item => item.index),
      entity: group.entity,
      action: group.action,
    }));
    const allResults = [];
    let totalSucceeded = 0;
    let totalFailed = 0;

    for (const group of groups) {
      const { request: apiRequest, indices } = group;

      try {
        const response = await request(
          apiRequest.url,
          apiRequest.body,
          {
            method: apiRequest.method,
            accountId,
            customerId
          }
        );

        const results = normalizeResponse(response, group.entity, group.action, indices);
        for (const result of results) {
          if (result.error) result.error.message = redactSecrets(result.error.message);
          allResults.push(result);
          if (result.success) {
            totalSucceeded++;
          } else {
            totalFailed++;
          }
        }

        if (!partialFailure && totalFailed > 0) {
          break;
        }
      } catch (error) {
        // Whole-group failure — mark all operations in this group as failed
        for (const idx of indices) {
          allResults.push({
            index: idx,
            success: false,
            error: { code: 0, message: redactSecrets(error.message), error_code: 'RequestFailed' }
          });
          totalFailed++;
        }

        if (!partialFailure) {
          break;
        }
      }
    }

    const skipped = operations.length - allResults.length;
    if (skipped) {
      const attempted = new Set(allResults.map(result => result.index));
      for (let index = 0; index < operations.length; index++) {
        if (!attempted.has(index)) allResults.push({ index, success: false, skipped: true });
      }
    }
    // Sort results by original index
    allResults.sort((a, b) => a.index - b.index);

    if (totalSucceeded === 0 && totalFailed > 0) {
      throw new Error(`All ${totalFailed} attempted operation(s) failed (${skipped} skipped). First error: ${allResults[0]?.error?.message || 'Unknown'}. Check live state before retrying.`);
    }

    return formatSuccess({
      summary: `Executed ${totalSucceeded + totalFailed} operation(s): ${totalSucceeded} succeeded, ${totalFailed} failed, ${skipped} skipped`,
      data: allResults,
      metadata: {
        dryRun: false,
        operationCount: allResults.length,
        succeeded: totalSucceeded,
        failed: totalFailed,
        skipped,
        warnings: totalFailed ? ['Some operations failed. Check each result and live state before retrying.'] : [],
        accountId,
        customerId
      }
    });
  } catch (error) {
    return formatError(error);
  }
}
