/**
 * Unit tests for mutate tool logic
 * Tests real mutate() execution, partial failure handling, and per-operation success counting
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  mutate,
  processMutateResponse,
  extractResultResourceName,
} from '../server/tools/mutate.js';

describe('extractResultResourceName', () => {
  test('extracts from campaign_result via response discriminant', () => {
    const item = {
      campaign_result: { resource_name: 'customers/1234567890/campaigns/111' },
      response: 'campaign_result',
    };
    assert.equal(extractResultResourceName(item), 'customers/1234567890/campaigns/111');
  });

  test('extracts from *_result key even without response discriminant', () => {
    const item = {
      ad_group_criterion_result: { resource_name: 'customers/1234567890/adGroupCriteria/1~2' },
    };
    assert.equal(extractResultResourceName(item), 'customers/1234567890/adGroupCriteria/1~2');
  });

  test('returns null for empty failed slot', () => {
    assert.equal(extractResultResourceName({}), null);
    assert.equal(extractResultResourceName({ response: null }), null);
  });
});

describe('processMutateResponse', () => {
  test('counts successes directly from populated results, not operations minus errors', () => {
    // 3 operations: 2 succeeded (indices 0 and 2), 1 failed (index 1) emitting TWO errors!
    const response = {
      mutate_operation_responses: [
        { campaign_result: { resource_name: 'customers/1234567890/campaigns/111' }, response: 'campaign_result' },
        {}, // failed operation slot
        { campaign_result: { resource_name: 'customers/1234567890/campaigns/333' }, response: 'campaign_result' },
      ],
      partial_failure_error: {
        errors: [
          {
            message: 'Error A on op 1',
            error_code: { field_error: 'REQUIRED' },
            location: { field_path_elements: [{ field_name: 'mutate_operations', index: 1 }] },
          },
          {
            message: 'Error B on op 1',
            error_code: { field_error: 'INVALID_VALUE' },
            location: { field_path_elements: [{ field_name: 'mutate_operations', index: 1 }] },
          },
        ],
      },
    };

    const res = processMutateResponse(response, 3, false);
    assert.equal(res.successCount, 2);
    assert.equal(res.failCount, 1);
    assert.equal(res.partialFailureErrors.length, 2);
    assert.equal(res.extractedResults[0].resource_name, 'customers/1234567890/campaigns/111');
    assert.equal(res.extractedResults[1].resource_name, null);
    assert.equal(res.extractedResults[2].resource_name, 'customers/1234567890/campaigns/333');
  });

  test('counts 0 successes on dry_run=false when mutate_operation_responses is empty', () => {
    const res = processMutateResponse({ mutate_operation_responses: [], partial_failure_error: null }, 2, false);
    assert.equal(res.successCount, 0);
    assert.equal(res.failCount, 2);
  });

  test('handles dry_run=true with empty mutate_operation_responses and no errors', () => {
    const res = processMutateResponse({ mutate_operation_responses: [], partial_failure_error: null }, 2, true);
    assert.equal(res.successCount, 2);
    assert.equal(res.failCount, 0);
  });

  test('handles dry_run=true with partial failure errors grouped by operation index', () => {
    const response = {
      mutate_operation_responses: [],
      partial_failure_error: {
        errors: [
          { message: 'Err 1', location: { field_path_elements: [{ index: 1 }] } },
          { message: 'Err 2', location: { field_path_elements: [{ index: 1 }] } },
        ],
      },
    };
    const res = processMutateResponse(response, 3, true);
    assert.equal(res.successCount, 2);
    assert.equal(res.failCount, 1);
  });
});

describe('mutate tool', () => {
  test('never reports success when customer.mutateResources throws (even with partial_failure=true and fewer errors than ops)', async () => {
    const thrownGoogleAdsFailure = {
      errors: [
        {
          error_code: { request_error: 'RESOURCE_NAME_MALFORMED' },
          message: 'Resource name is malformed.',
          location: { field_path_elements: [{ field_name: 'mutate_operations', index: 0 }] },
        },
      ],
      request_id: 'req-failed-rpc',
    };

    const mockGetCustomerClient = () => ({
      mutateResources: async () => {
        throw thrownGoogleAdsFailure;
      },
    });

    const result = await mutate(
      {
        customer_id: '1234567890',
        partial_failure: true,
        dry_run: false,
        operations: [
          { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } },
          { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/2', status: 'PAUSED' } },
        ],
      },
      { getCustomerClient: mockGetCustomerClient }
    );

    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.success, false);
    assert.match(body.error.message, /Resource name is malformed/);
    assert.equal(body.error.request_id, 'req-failed-rpc');
    assert.equal(body.error.details.length, 1);
  });

  test('reports accurate partial success from normal API response', async () => {
    const mockGetCustomerClient = () => ({
      mutateResources: async () => ({
        mutate_operation_responses: [
          { campaign_result: { resource_name: 'customers/1234567890/campaigns/1' }, response: 'campaign_result' },
          {},
        ],
        partial_failure_error: {
          errors: [
            {
              error_code: { mutate_error: 'RESOURCE_NOT_FOUND' },
              message: 'Resource was not found.',
              location: { field_path_elements: [{ field_name: 'mutate_operations', index: 1 }] },
            },
          ],
        },
      }),
    });

    const result = await mutate(
      {
        customer_id: '123-456-7890',
        partial_failure: true,
        dry_run: false,
        operations: [
          { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } },
          { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/2', status: 'PAUSED' } },
        ],
      },
      { getCustomerClient: mockGetCustomerClient }
    );

    assert.equal(result.isError, undefined);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.success, true);
    assert.equal(body.metadata.success_count, 1);
    assert.equal(body.metadata.failure_count, 1);
    assert.equal(body.metadata.errors.length, 1);
    assert.equal(body.metadata.errors[0].operation_index, 1);
    assert.equal(body.data[0].resource_name, 'customers/1234567890/campaigns/1');
    assert.equal(body.data[1].resource_name, null);
  });

  test('returns isError tool result when operations array is empty', async () => {
    const result = await mutate({ customer_id: '1234567890', operations: [] });
    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0].text);
    assert.match(body.error.message, /operations array is required/);
  });
});
