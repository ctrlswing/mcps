/**
 * Phase 4 tests: propose_changes, apply_changes, HMAC proposal tokens,
 * before -> after diffs (including oneof reads), reversibility table,
 * operation cap, and read-only mode behavior.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { enums } from 'google-ads-api';
import {
  createProposalToken,
  verifyAndConsumeProposalToken,
  clearUsedTokens,
  canonicalJson,
  DEFAULT_TOKEN_TTL_SECONDS,
} from '../server/utils/proposal-token.js';
import {
  classifyOperationReversibility,
  summarizeWorstReversibility,
} from '../server/utils/reversibility.js';
import {
  proposeChanges,
  PROPOSE_CHANGES_OUTPUT_SCHEMA,
} from '../server/tools/propose-changes.js';
import { clearImpactLookupCache } from '../server/utils/impact-lookups.js';
import { applyChanges } from '../server/tools/apply-changes.js';
import { MAX_OPERATIONS_PER_PROPOSAL } from '../server/utils/operation-transform.js';
import { getTools } from '../server/tools/definitions.js';
import { handleToolCall } from '../server/index.js';
import { createMockRoutingDeps } from './fixtures.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  clearUsedTokens();
  clearImpactLookupCache();
  delete process.env.GOOGLE_ADS_MCP_TOKEN_KEY;
  delete process.env.GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS;
});

afterEach(() => {
  clearUsedTokens();
  clearImpactLookupCache();
  process.env = { ...originalEnv };
});

describe('HMAC proposal token', () => {
  const baseOps = [
    {
      entity: 'campaign',
      operation: 'update',
      resource: { resource_name: 'customers/1234567890/campaigns/111', status: 'PAUSED' },
    },
  ];

  test('canonicalJson sorts object keys deterministically', () => {
    const a = canonicalJson({ b: 1, a: { d: 2, c: 3 } });
    const b = canonicalJson({ a: { c: 3, d: 2 }, b: 1 });
    assert.equal(a, b);
    assert.equal(a, '{"a":{"c":3,"d":2},"b":1}');
  });

  test('accepts matching payload regardless of object key order and defaults to 15-minute expiry', () => {
    const t0 = 1_700_000_000_000;
    const { token, expiresAtEpochSec } = createProposalToken({
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: '1111111111',
      partialFailure: false,
      nowMs: t0,
    });
    assert.equal(expiresAtEpochSec, Math.floor(t0 / 1000) + DEFAULT_TOKEN_TTL_SECONDS);
    assert.equal(DEFAULT_TOKEN_TTL_SECONDS, 900);

    // Same payload with reordered keys verifies cleanly
    const reorderedOps = [
      {
        resource: { status: 'PAUSED', resource_name: 'customers/1234567890/campaigns/111' },
        operation: 'update',
        entity: 'campaign',
      },
    ];
    const verified = verifyAndConsumeProposalToken({
      token,
      normalizedOperations: reorderedOps,
      customerId: '1234567890',
      loginCustomerId: '1111111111',
      partialFailure: false,
      nowMs: t0 + 60_000,
    });
    assert.equal(verified.valid, true);
  });

  test('rejects a changed payload', () => {
    const t0 = 1_700_000_000_000;
    const { token } = createProposalToken({
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: '1111111111',
      partialFailure: false,
      nowMs: t0,
    });

    const tamperedOps = [
      {
        entity: 'campaign',
        operation: 'update',
        resource: { resource_name: 'customers/1234567890/campaigns/111', status: 'ENABLED' },
      },
    ];

    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: tamperedOps,
        customerId: '1234567890',
        loginCustomerId: '1111111111',
        partialFailure: false,
        nowMs: t0 + 1000,
      }),
      /does not match.*Call propose_changes again/
    );
  });

  test('rejects an expired token (default 15m and env GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS)', () => {
    process.env.GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS = '60';
    const t0 = 1_700_000_000_000;
    const { token } = createProposalToken({
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: null,
      partialFailure: false,
      nowMs: t0,
    });

    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: baseOps,
        customerId: '1234567890',
        loginCustomerId: null,
        partialFailure: false,
        nowMs: t0 + 61_000,
      }),
      /has expired.*Call propose_changes again/
    );
  });

  test('rejects a reused token', () => {
    const t0 = 1_700_000_000_000;
    const { token } = createProposalToken({
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: null,
      partialFailure: false,
      nowMs: t0,
    });

    verifyAndConsumeProposalToken({
      token,
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: null,
      partialFailure: false,
      nowMs: t0 + 1000,
    });

    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: baseOps,
        customerId: '1234567890',
        loginCustomerId: null,
        partialFailure: false,
        nowMs: t0 + 2000,
      }),
      /already been used.*Call propose_changes again/
    );
  });

  test('rejects wrong account (customer_id), wrong login_customer_id, and wrong partial_failure', () => {
    const t0 = 1_700_000_000_000;
    const { token } = createProposalToken({
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: '1111111111',
      partialFailure: false,
      nowMs: t0,
    });

    // Wrong customer_id
    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: baseOps,
        customerId: '9999999999',
        loginCustomerId: '1111111111',
        partialFailure: false,
        nowMs: t0 + 1000,
      }),
      /does not match/
    );

    // Wrong login_customer_id
    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: baseOps,
        customerId: '1234567890',
        loginCustomerId: '2222222222',
        partialFailure: false,
        nowMs: t0 + 1000,
      }),
      /does not match/
    );

    // Wrong partial_failure
    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: baseOps,
        customerId: '1234567890',
        loginCustomerId: '1111111111',
        partialFailure: true,
        nowMs: t0 + 1000,
      }),
      /does not match/
    );
  });

  test('rejects wrong signing key (GOOGLE_ADS_MCP_TOKEN_KEY mismatch)', () => {
    const t0 = 1_700_000_000_000;
    const { token } = createProposalToken({
      normalizedOperations: baseOps,
      customerId: '1234567890',
      loginCustomerId: '1111111111',
      partialFailure: false,
      signingKey: 'key-alpha',
      nowMs: t0,
    });

    assert.throws(
      () => verifyAndConsumeProposalToken({
        token,
        normalizedOperations: baseOps,
        customerId: '1234567890',
        loginCustomerId: '1111111111',
        partialFailure: false,
        signingKey: 'key-beta',
        nowMs: t0 + 1000,
      }),
      /does not match/
    );
  });
});

describe('Fixed reversibility table', () => {
  test('classifies reversible, reversible_with_cost, irreversible, and unknown', () => {
    assert.equal(
      classifyOperationReversibility({
        entity: 'campaign',
        operation: 'update',
        resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' },
      }).level,
      'reversible'
    );

    const biddingChange = classifyOperationReversibility({
      entity: 'campaign',
      operation: 'update',
      resource: { resource_name: 'customers/1234567890/campaigns/1', maximize_conversions: { target_cpa_micros: 15000000 } },
    });
    assert.equal(biddingChange.level, 'reversible_with_cost');
    assert.match(biddingChange.reason, /Smart Bidding learning/i);

    const kwRemove = classifyOperationReversibility({
      entity: 'ad_group_criterion',
      operation: 'remove',
      resource: 'customers/1234567890/adGroupCriteria/1~2',
    });
    assert.equal(kwRemove.level, 'reversible_with_cost');
    assert.match(kwRemove.reason, /new criterion ID/i);

    const campRemove = classifyOperationReversibility({
      entity: 'campaign',
      operation: 'remove',
      resource: 'customers/1234567890/campaigns/1',
    });
    assert.equal(campRemove.level, 'irreversible');
    assert.match(campRemove.reason, /cannot be re-enabled/i);

    const campStatusRemoved = classifyOperationReversibility({
      entity: 'campaign',
      operation: 'update',
      resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'REMOVED' },
    });
    assert.equal(campStatusRemoved.level, 'irreversible');

    const unknownEntity = classifyOperationReversibility({
      entity: 'experiment_arm',
      operation: 'update',
      resource: { resource_name: 'customers/1234567890/experimentArms/1~2' },
    });
    assert.equal(unknownEntity.level, 'unknown');

    assert.equal(
      summarizeWorstReversibility([
        { level: 'reversible' },
        { level: 'reversible_with_cost' },
        { level: 'irreversible' },
      ]),
      'irreversible'
    );
  });
});

describe('propose_changes and apply_changes end-to-end', () => {
  test('propose_changes returns diffs (with full oneof before-state), reversibility, routing, and token in both structuredContent and text', async () => {
    let mutateCallOptions = null;
    const mockCustomer = {
      mutateResources: async (_ops, opts) => {
        mutateCallOptions = opts;
        return { mutate_operation_responses: [], partial_failure_error: null };
      },
      query: async (q) => {
        if (q.includes('FROM campaign ')) {
          return [{
            campaign: {
              resource_name: 'customers/1234567890/campaigns/111',
              id: '111',
              name: 'Brand Search',
              status: enums.CampaignStatus.ENABLED, // numeric enum as returned by REST parser
              bidding_strategy_type: enums.BiddingStrategyType.TARGET_ROAS,
              target_roas: { target_roas: 4.5 },
            },
          }];
        }
        return [];
      },
    };

    const deps = {
      ...createMockRoutingDeps(mockCustomer, { loginCustomerId: '1111111111', source: 'hierarchy' }),
      signingKey: 'test-signing-key',
      nowMs: 1_700_000_000_000,
    };

    const res = await proposeChanges(
      {
        customer_id: '123-456-7890',
        operations: [
          {
            update: {
              resource_name: 'customers/1234567890/campaigns/111',
              status: 'PAUSED',
              maximize_conversions: { target_cpa_micros: 20000000 },
            },
          },
          {
            entity: 'experiment',
            operation: 'update',
            resource: { resource_name: 'customers/1234567890/experiments/999', name: 'Exp 2' },
          },
        ],
      },
      deps
    );

    assert.equal(res.isError, undefined);
    // Default partial_failure is false (all-or-nothing) and validate_only is true
    assert.deepEqual(mutateCallOptions, { partial_failure: false, validate_only: true });

    // Token present in BOTH structuredContent and text result
    assert.ok(res.structuredContent);
    const textPayload = JSON.parse(res.content[0].text);
    assert.equal(res.structuredContent.token, textPayload.token);
    assert.ok(res.structuredContent.token.startsWith('v1.'));
    assert.equal(res.structuredContent.customer_id, '1234567890');
    assert.equal(res.structuredContent.login_customer_id, '1111111111');
    assert.equal(res.structuredContent.login_customer_source, 'hierarchy');
    assert.equal(res.structuredContent.partial_failure, false);

    // Every required field from PROPOSE_CHANGES_OUTPUT_SCHEMA is present
    for (const reqField of PROPOSE_CHANGES_OUTPUT_SCHEMA.required) {
      assert.ok(reqField in res.structuredContent, `Missing schema required field: ${reqField}`);
    }

    // Operation 0: campaign before -> after diff shows full old bidding strategy oneof + normalized status enum
    const op0 = res.structuredContent.operations[0];
    assert.equal(op0.diff_status, 'known');
    const statusChange = op0.changes.find(c => c.field === 'status');
    assert.deepEqual(statusChange, { field: 'status', before: 'ENABLED', after: 'PAUSED' });

    const biddingChange = op0.changes.find(c => c.field === 'bidding_strategy');
    assert.equal(biddingChange.before.type, 'TARGET_ROAS');
    assert.deepEqual(biddingChange.before.target_roas, { target_roas: 4.5 });
    assert.deepEqual(biddingChange.after, { maximize_conversions: { target_cpa_micros: 20000000 } });
    assert.equal(op0.reversibility.level, 'reversible_with_cost');

    // Operation 1: non-core entity marked diff_status='unknown'
    const op1 = res.structuredContent.operations[1];
    assert.equal(op1.diff_status, 'unknown');
    assert.equal(op1.reversibility.level, 'unknown');
  });

  test('propose_changes issues NO token if validation reports an error (thrown or partial_failure_error)', async () => {
    const mockPartialErr = {
      mutateResources: async () => ({
        mutate_operation_responses: [],
        partial_failure_error: {
          errors: [{ message: 'Invalid budget amount', location: { field_path_elements: [{ index: 0 }] } }],
        },
      }),
      query: async () => [],
    };

    const res1 = await proposeChanges(
      {
        customer_id: '1234567890',
        partial_failure: true,
        operations: [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }],
      },
      createMockRoutingDeps(mockPartialErr)
    );
    assert.equal(res1.isError, true);
    assert.equal(res1.structuredContent, undefined);
    assert.equal(res1.content[0].text.includes('v1.'), false);

    const mockThrown = {
      mutateResources: async () => {
        throw { errors: [{ message: 'FIELD_REQUIRED' }], request_id: 'req-val-fail' };
      },
      query: async () => [],
    };
    const res2 = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }],
      },
      createMockRoutingDeps(mockThrown)
    );
    assert.equal(res2.isError, true);
    assert.equal(res2.structuredContent, undefined);
  });

  test('propose_changes -> apply_changes succeeds with exact ops, returns changed IDs, and refuses token reuse', async () => {
    let writeCalls = 0;
    const mockCustomer = {
      query: async () => [{
        campaign: {
          resource_name: 'customers/1234567890/campaigns/111',
          status: 'ENABLED',
        },
      }],
      mutateResources: async (_ops, opts) => {
        if (opts.validate_only) {
          return { mutate_operation_responses: [], partial_failure_error: null };
        }
        writeCalls++;
        return {
          mutate_operation_responses: [
            { campaign_result: { resource_name: 'customers/1234567890/campaigns/111' }, response: 'campaign_result' },
          ],
          partial_failure_error: null,
        };
      },
    };

    const deps = {
      ...createMockRoutingDeps(mockCustomer, { loginCustomerId: '1111111111', source: 'preferred_env' }),
      signingKey: 'test-key',
      nowMs: 1_700_000_000_000,
    };

    const ops = [
      { update: { resource_name: 'customers/1234567890/campaigns/111', status: 'PAUSED' } },
    ];

    const proposal = await proposeChanges({ customer_id: '1234567890', operations: ops }, deps);
    const token = proposal.structuredContent.token;

    // Apply with equivalent normalized Opteo format & reordered keys
    const applyRes = await applyChanges(
      {
        customer_id: '123-456-7890',
        token,
        operations: [
          { resource: { status: 'PAUSED', resource_name: 'customers/1234567890/campaigns/111' }, operation: 'update', entity: 'campaign' },
        ],
      },
      { ...deps, nowMs: 1_700_000_005_000 }
    );

    assert.equal(applyRes.isError, undefined);
    assert.equal(writeCalls, 1);
    const body = JSON.parse(applyRes.content[0].text);
    assert.equal(body.success, true);
    assert.equal(body.metadata.success_count, 1);
    assert.equal(body.metadata.failure_count, 0);
    assert.equal(body.metadata.login_customer_id, '1111111111');
    assert.equal(body.data[0].resource_name, 'customers/1234567890/campaigns/111');
    assert.equal(body.data[0].id, '111');

    // Reusing the same token must refuse and NOT call write again
    const reuseRes = await applyChanges(
      { customer_id: '1234567890', token, operations: ops },
      { ...deps, nowMs: 1_700_000_010_000 }
    );
    assert.equal(reuseRes.isError, true);
    assert.equal(writeCalls, 1);
    assert.match(JSON.parse(reuseRes.content[0].text).error.message, /already been used/i);
  });

  test('apply_changes consumes token BEFORE sending write so a retry after write error cannot execute twice', async () => {
    let writeAttempts = 0;
    const mockCustomer = {
      query: async () => [],
      mutateResources: async (_ops, opts) => {
        if (opts.validate_only) return { mutate_operation_responses: [], partial_failure_error: null };
        writeAttempts++;
        throw new Error('Deadline exceeded (timeout)');
      },
    };
    const deps = {
      ...createMockRoutingDeps(mockCustomer),
      signingKey: 'test-key',
      nowMs: 1_700_000_000_000,
    };
    const ops = [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }];

    const proposal = await proposeChanges({ customer_id: '1234567890', operations: ops }, deps);
    const token = proposal.structuredContent.token;

    const firstTry = await applyChanges({ customer_id: '1234567890', token, operations: ops }, deps);
    assert.equal(firstTry.isError, true);
    assert.equal(writeAttempts, 1);

    const retry = await applyChanges({ customer_id: '1234567890', token, operations: ops }, deps);
    assert.equal(retry.isError, true);
    assert.equal(writeAttempts, 1); // MUST NOT send write again!
    assert.match(JSON.parse(retry.content[0].text).error.message, /already been used/i);
  });

  test('apply_changes refuses changed payload, expired token, wrong account, wrong login_customer_id, and wrong key without calling API', async () => {
    let writeCalls = 0;
    const mockCustomer = {
      query: async () => [],
      mutateResources: async (_ops, opts) => {
        if (opts.validate_only) return { mutate_operation_responses: [], partial_failure_error: null };
        writeCalls++;
        return { mutate_operation_responses: [] };
      },
    };
    const ops = [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }];
    const baseDeps = {
      ...createMockRoutingDeps(mockCustomer, { loginCustomerId: '1111111111', source: 'hierarchy' }),
      signingKey: 'key-1',
      ttlSeconds: 300,
      nowMs: 1_700_000_000_000,
    };

    const { structuredContent: { token } } = await proposeChanges({ customer_id: '1234567890', operations: ops }, baseDeps);

    // 1. Changed payload
    const badPayload = await applyChanges(
      {
        customer_id: '1234567890',
        token,
        operations: [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'ENABLED' } }],
      },
      baseDeps
    );
    assert.equal(badPayload.isError, true);

    // 2. Expired token
    const expired = await applyChanges(
      { customer_id: '1234567890', token, operations: ops },
      { ...baseDeps, nowMs: 1_700_000_000_000 + 301_000 }
    );
    assert.equal(expired.isError, true);
    assert.match(JSON.parse(expired.content[0].text).error.message, /expired/i);

    // 3. Wrong account
    const wrongAccount = await applyChanges(
      { customer_id: '9876543210', token, operations: ops },
      baseDeps
    );
    assert.equal(wrongAccount.isError, true);

    // 4. Wrong login_customer_id
    const wrongMcc = await applyChanges(
      { customer_id: '1234567890', token, operations: ops },
      { ...baseDeps, ...createMockRoutingDeps(mockCustomer, { loginCustomerId: '2222222222', source: 'hierarchy' }) }
    );
    assert.equal(wrongMcc.isError, true);

    // 5. Wrong signing key
    const wrongKey = await applyChanges(
      { customer_id: '1234567890', token, operations: ops },
      { ...baseDeps, signingKey: 'key-2' }
    );
    assert.equal(wrongKey.isError, true);

    assert.equal(writeCalls, 0);
  });

  test('enforces MAX_OPERATIONS_PER_PROPOSAL cap in both propose_changes and apply_changes', async () => {
    const tooManyOps = Array.from({ length: MAX_OPERATIONS_PER_PROPOSAL + 1 }, (_, i) => ({
      entity: 'campaign',
      operation: 'update',
      resource: { resource_name: `customers/1234567890/campaigns/${i + 1}`, status: 'PAUSED' },
    }));

    const propRes = await proposeChanges({ customer_id: '1234567890', operations: tooManyOps });
    assert.equal(propRes.isError, true);
    assert.match(JSON.parse(propRes.content[0].text).error.message, /Too many operations/i);

    const applyRes = await applyChanges({ customer_id: '1234567890', token: 'v1.0.a.b', operations: tooManyOps });
    assert.equal(applyRes.isError, true);
    assert.match(JSON.parse(applyRes.content[0].text).error.message, /Too many operations/i);
  });

  test('GOOGLE_ADS_READ_ONLY hides apply_changes while keeping propose_changes available', async () => {
    const roTools = getTools({ readOnly: true }).map(t => t.name);
    assert.ok(roTools.includes('propose_changes'));
    assert.equal(roTools.includes('apply_changes'), false);

    const applyBlocked = await handleToolCall(
      'apply_changes',
      { customer_id: '1234567890', token: 'v1.1.a.b', operations: [] },
      { readOnly: true }
    );
    assert.equal(applyBlocked.isError, true);
    assert.match(JSON.parse(applyBlocked.content[0].text).error.message, /read-only mode/i);

    let proposeInvoked = false;
    const proposeAllowed = await handleToolCall(
      'propose_changes',
      { customer_id: '1234567890', operations: [] },
      {
        readOnly: true,
        handlers: {
          propose_changes: async () => {
            proposeInvoked = true;
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          },
        },
      }
    );
    assert.equal(proposeInvoked, true);
    assert.equal(proposeAllowed.isError, undefined);
  });

  test('apply_changes counts successes directly from populated operation results on partial failure', async () => {
    const mockCustomer = {
      query: async () => [],
      mutateResources: async (_ops, opts) => {
        if (opts.validate_only) return { mutate_operation_responses: [], partial_failure_error: null };
        return {
          mutate_operation_responses: [
            { campaign_result: { resource_name: 'customers/1234567890/campaigns/1' }, response: 'campaign_result' },
            {},
            { campaign_result: { resource_name: 'customers/1234567890/campaigns/3' }, response: 'campaign_result' },
          ],
          partial_failure_error: {
            errors: [
              { message: 'Err A', location: { field_path_elements: [{ index: 1 }] } },
              { message: 'Err B', location: { field_path_elements: [{ index: 1 }] } },
            ],
          },
        };
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'k' };
    const ops = [
      { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } },
      { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/2', status: 'PAUSED' } },
      { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/3', status: 'PAUSED' } },
    ];

    const prop = await proposeChanges({ customer_id: '1234567890', partial_failure: true, operations: ops }, deps);
    const res = await applyChanges(
      { customer_id: '1234567890', partial_failure: true, token: prop.structuredContent.token, operations: ops },
      deps
    );
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.metadata.success_count, 2);
    assert.equal(body.metadata.failure_count, 1);
    assert.equal(body.metadata.errors.length, 2);
  });
});
