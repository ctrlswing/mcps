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
import { initializeGoogleAdsClient, clearAuthCaches } from '../server/auth.js';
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

describe('Codex review regression tests (write-safety, retries, diffs, reversibility, redaction)', () => {
  test('#1: rejects leading-zero expiration variants and blocks replay even across alternate encodings', async () => {
    let writeCalls = 0;
    const mockCustomer = {
      query: async () => [],
      mutateResources: async (_ops, opts) => {
        if (opts.validate_only) return { mutate_operation_responses: [], partial_failure_error: null };
        writeCalls++;
        return {
          mutate_operation_responses: [
            { campaign_result: { resource_name: 'customers/1234567890/campaigns/1' }, response: 'campaign_result' },
          ],
          partial_failure_error: null,
        };
      },
    };
    const deps = {
      ...createMockRoutingDeps(mockCustomer, { loginCustomerId: '1111111111', source: 'hierarchy' }),
      signingKey: 'replay-test-key',
      nowMs: 1_700_000_000_000,
    };
    const ops = [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }];

    const prop = await proposeChanges({ customer_id: '1234567890', operations: ops }, deps);
    const token = prop.structuredContent.token;
    const [ver, exp, nonce, sig] = token.split('.');

    // Leading-zero expiry variants MUST be rejected up front (never accepted)
    const leadingZero1 = `${ver}.0${exp}.${nonce}.${sig}`;
    const leadingZero2 = `${ver}.00${exp}.${nonce}.${sig}`;
    assert.equal((await applyChanges({ customer_id: '1234567890', operations: ops, token: leadingZero1 }, deps)).isError, true);
    assert.equal(writeCalls, 0);

    // Legitimate canonical token succeeds ONCE
    const okRes = await applyChanges({ customer_id: '1234567890', operations: ops, token }, deps);
    assert.equal(okRes.isError, undefined);
    assert.equal(writeCalls, 1);

    // Replaying canonical, whitespace-padded, or leading-zero variants MUST all fail without writing again
    for (const replayToken of [token, `  ${token}  `, leadingZero1, leadingZero2]) {
      const r = await applyChanges({ customer_id: '1234567890', operations: ops, token: replayToken }, deps);
      assert.equal(r.isError, true);
    }
    assert.equal(writeCalls, 1);
  });

  test('#2: disables automatic GAX retries on GoogleAdsService.Mutate at the real transport boundary', async () => {
    clearAuthCaches();
    const client = initializeGoogleAdsClient({
      client_id: 'retry-cid',
      client_secret: 'retry-sec',
      refresh_token: 'retry-ref',
      developer_token: '',
    });
    const customer = client.Customer({
      customer_id: '1234567890',
      refresh_token: 'retry-ref',
    });

    const svc = customer.loadService('GoogleAdsServiceClient', { skipCache: true });
    // Verify Mutate has empty retryCodes while Search retains transient retries [4, 14]
    assert.deepEqual(svc._defaults.mutate.retry.retryCodes, []);
    assert.deepEqual(svc._defaults.search.retry.retryCodes, [4, 14]);

    let rpcAttempts = 0;
    svc._gaxGrpc.createStub = () => Promise.resolve({
      close: () => {},
      mutate: (_req, ...rest) => {
        const cb = rest[rest.length - 1];
        rpcAttempts++;
        const unavailableErr = Object.assign(new Error('14 UNAVAILABLE: transient'), { code: 14 });
        cb(unavailableErr);
      },
    });
    // Ensure buildMutationRequestAndService uses this instrumented service instance
    customer.loadService = () => svc;

    try {
      await assert.rejects(
        () => customer.mutateResources([
          {
            entity: 'campaign',
            operation: 'update',
            resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' },
          },
        ]),
        /UNAVAILABLE/
      );
      assert.equal(rpcAttempts, 1, `Expected exactly 1 Mutate RPC attempt (no GAX retry), saw ${rpcAttempts}`);
    } finally {
      await svc.close();
      clearAuthCaches();
    }
  });

  test('#4: diffs fetch touched mutable fields dynamically, mark unread fields unknown, preserve untouched nested siblings, and read full portfolio oneofs', async () => {
    const campRn = 'customers/1234567890/campaigns/10';
    const stratRn = 'customers/1234567890/biddingStrategies/20';
    const seenQueries = [];

    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        seenQueries.push(q);
        if (q.includes('FROM campaign WHERE campaign.resource_name IN') && !q.includes('LAST_30_DAYS')) {
          // Simulate dynamic projection failing when a non-selectable field is requested, then succeeding on base
          if (q.includes('campaign.unselectable_custom_field')) {
            throw new Error('UNRECOGNIZED_FIELD: campaign.unselectable_custom_field');
          }
          return [{
            campaign: {
              resource_name: campRn,
              status: enums.CampaignStatus.ENABLED,
              tracking_url_template: 'https://old.example/?id={campaignid}',
              network_settings: {
                target_google_search: true,
                target_search_network: true,
                target_content_network: true,
              },
            },
          }];
        }
        if (q.includes('FROM bidding_strategy WHERE')) {
          return [{
            bidding_strategy: {
              resource_name: stratRn,
              name: 'Portfolio ROAS',
              type: enums.BiddingStrategyType.TARGET_ROAS,
              target_roas: {
                target_roas: 4.0,
                cpc_bid_ceiling_micros: 3_000_000,
                cpc_bid_floor_micros: 500_000,
                target_roas_tolerance_percent_millis: 10000,
              },
            },
          }];
        }
        return [];
      },
    };

    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'diff-test' };

    // 1. Dynamic touched field + partial nested update + same-branch portfolio oneof update
    const prop1 = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [
          {
            entity: 'campaign',
            operation: 'update',
            resource: {
              resource_name: campRn,
              tracking_url_template: 'https://new.example/?id={campaignid}',
              network_settings: { target_content_network: false },
            },
          },
          {
            entity: 'bidding_strategy',
            operation: 'update',
            resource: {
              resource_name: stratRn,
              target_roas: { target_roas: 5.0 },
            },
          },
        ],
      },
      deps
    );
    assert.equal(prop1.isError, undefined);
    // Campaign query dynamically selected campaign.tracking_url_template
    assert.ok(seenQueries.some(q => q.includes('campaign.tracking_url_template')));
    // Portfolio query selected full v26 target_roas ceiling/floor/tolerance fields
    assert.ok(seenQueries.some(q => q.includes('bidding_strategy.target_roas.cpc_bid_ceiling_micros')));

    const campDiff = prop1.structuredContent.operations[0];
    assert.equal(campDiff.diff_status, 'known');
    assert.deepEqual(
      campDiff.changes.find(c => c.field === 'tracking_url_template'),
      {
        field: 'tracking_url_template',
        before: 'https://old.example/?id={campaignid}',
        after: 'https://new.example/?id={campaignid}',
      }
    );
    // Partial nested update preserves untouched sibling flags in after!
    assert.deepEqual(
      campDiff.changes.find(c => c.field === 'network_settings'),
      {
        field: 'network_settings',
        before: { target_google_search: true, target_search_network: true, target_content_network: true },
        after: { target_google_search: true, target_search_network: true, target_content_network: false },
      }
    );

    // Same-branch portfolio oneof update preserves ceiling/floor/tolerance in after!
    const stratDiff = prop1.structuredContent.operations[1];
    const schemeChange = stratDiff.changes.find(c => c.field === 'scheme');
    assert.equal(schemeChange.before.target_roas.cpc_bid_ceiling_micros, 3_000_000);
    assert.equal(schemeChange.before.target_roas.cpc_bid_floor_micros, 500_000);
    assert.equal(schemeChange.after.target_roas.target_roas, 5.0);
    assert.equal(schemeChange.after.target_roas.cpc_bid_ceiling_micros, 3_000_000);
    assert.equal(schemeChange.after.target_roas.cpc_bid_floor_micros, 500_000);

    // 2. When extended SELECT fails and falls back, unread field becomes 'unknown' (NEVER before: null + known)
    const prop2 = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [
          {
            entity: 'campaign',
            operation: 'update',
            resource: { resource_name: campRn, unselectable_custom_field: 'abc' },
          },
        ],
      },
      deps
    );
    assert.equal(prop2.isError, undefined);
    const fallbackOp = prop2.structuredContent.operations[0];
    assert.equal(fallbackOp.diff_status, 'unknown');
    assert.match(fallbackOp.diff_reason, /unselectable_custom_field/);
    assert.deepEqual(
      fallbackOp.changes.find(c => c.field === 'unselectable_custom_field'),
      { field: 'unselectable_custom_field', before: 'unknown', after: 'abc' }
    );
  });

  test('#5 & #13: reversibility classifies permanent budget sharing as irreversible, unclassified fields as unknown, and uses entity-specific status enums', () => {
    // One-way non-shared -> explicitly_shared=true is IRREVERSIBLE
    const sharedTransition = classifyOperationReversibility({
      entity: 'campaign_budget',
      operation: 'update',
      resource: { resource_name: 'customers/1/campaignBudgets/2', name: 'Now Shared', explicitly_shared: true },
    });
    assert.equal(sharedTransition.level, 'irreversible');
    assert.match(sharedTransition.reason, /explicitly_shared=true.*never become non-shared/i);

    // Unclassified field on campaign_budget returns 'unknown' instead of assuming 'reversible'
    const unknownBudgetField = classifyOperationReversibility({
      entity: 'campaign_budget',
      operation: 'update',
      resource: { resource_name: 'customers/1/campaignBudgets/2', type: 'HOTEL_ADS_COMMISSION' },
    });
    assert.equal(unknownBudgetField.level, 'unknown');

    // Entity-specific REMOVED enum values: BudgetStatus.REMOVED=3, SharedSetStatus.REMOVED=3, ConversionActionStatus.REMOVED=3 (4=HIDDEN)
    assert.equal(
      classifyOperationReversibility({
        entity: 'campaign_budget',
        operation: 'update',
        resource: { resource_name: 'customers/1/campaignBudgets/2', status: enums.BudgetStatus.REMOVED },
      }).level,
      'irreversible'
    );
    assert.equal(
      classifyOperationReversibility({
        entity: 'shared_set',
        operation: 'update',
        resource: { resource_name: 'customers/1/sharedSets/2', status: enums.SharedSetStatus.REMOVED },
      }).level,
      'irreversible'
    );

    // Removed/hidden conversion actions CAN be re-enabled -> reversible_with_cost (NOT irreversible)
    for (const convOp of [
      { entity: 'conversion_action', operation: 'remove', resource: 'customers/1/conversionActions/2' },
      { entity: 'conversion_action', operation: 'update', resource: { resource_name: 'customers/1/conversionActions/2', status: enums.ConversionActionStatus.REMOVED } },
      { entity: 'conversion_action', operation: 'update', resource: { resource_name: 'customers/1/conversionActions/2', status: enums.ConversionActionStatus.HIDDEN } },
    ]) {
      const r = classifyOperationReversibility(convOp);
      assert.equal(r.level, 'reversible_with_cost');
      assert.match(r.reason, /re-enabled/i);
    }

    // Same-branch target tweak vs strategy-type switch produces distinct accurate messaging
    const targetTweak = classifyOperationReversibility(
      { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1/campaigns/2', target_roas: { target_roas: 4.2 } } },
      { bidding_strategy_type: 'TARGET_ROAS' }
    );
    assert.equal(targetTweak.level, 'reversible_with_cost');
    assert.match(targetTweak.reason, /minor target adjustments typically do not restart/i);

    const strategySwitch = classifyOperationReversibility(
      { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1/campaigns/2', maximize_conversions: { target_cpa_micros: 10000000 } } },
      { bidding_strategy_type: 'TARGET_ROAS' }
    );
    assert.equal(strategySwitch.level, 'reversible_with_cost');
    assert.match(strategySwitch.reason, /Switching campaign bidding strategy type restarts/i);
  });

  test('#12 & #15: redacts secrets in partial failures and preserves operation_index + field_path in propose_changes validation errors', async () => {
    const partialErrPayload = {
      errors: [
        {
          message: 'Invalid status with Bearer SYNTHETIC_SECRET_TOKEN',
          error_code: { campaign_error: 'CANNOT_MODIFY_REMOVED' },
          location: {
            field_path_elements: [
              { field_name: 'mutate_operations', index: 0 },
              { field_name: 'campaign_operation' },
              { field_name: 'update' },
              { field_name: 'status' },
            ],
          },
          trigger: { string_value: 'Bearer SYNTHETIC_TRIGGER_TOKEN' },
        },
      ],
    };

    // 1. propose_changes validation partial failure preserves operation_index & field_path AND redacts secrets
    const mockValFail = {
      query: async () => [],
      mutateResources: async () => ({
        mutate_operation_responses: [],
        partial_failure_error: partialErrPayload,
      }),
    };
    const propErr = await proposeChanges(
      {
        customer_id: '1234567890',
        partial_failure: true,
        operations: [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }],
      },
      createMockRoutingDeps(mockValFail)
    );
    assert.equal(propErr.isError, true);
    const propErrText = propErr.content[0].text;
    assert.equal(propErrText.includes('SYNTHETIC_SECRET_TOKEN'), false);
    assert.equal(propErrText.includes('SYNTHETIC_TRIGGER_TOKEN'), false);
    const propErrBody = JSON.parse(propErrText);
    assert.equal(propErrBody.error.details[0].operation_index, 0);
    assert.equal(propErrBody.error.details[0].field_path, 'mutate_operations[0].campaign_operation.update.status');

    // 2. apply_changes partial failure redacts secrets in both message and trigger
    const mockApplyPartial = {
      query: async () => [],
      mutateResources: async (_ops, opts) => {
        if (opts.validate_only) return { mutate_operation_responses: [], partial_failure_error: null };
        return {
          mutate_operation_responses: [{}],
          partial_failure_error: partialErrPayload,
        };
      },
    };
    const deps = { ...createMockRoutingDeps(mockApplyPartial), signingKey: 'redact-k' };
    const ops = [{ entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' } }];
    const propOk = await proposeChanges({ customer_id: '1234567890', partial_failure: true, operations: ops }, deps);
    const applyRes = await applyChanges(
      { customer_id: '1234567890', partial_failure: true, operations: ops, token: propOk.structuredContent.token },
      deps
    );
    const applyText = applyRes.content[0].text;
    assert.equal(applyText.includes('SYNTHETIC_SECRET_TOKEN'), false);
    assert.equal(applyText.includes('SYNTHETIC_TRIGGER_TOKEN'), false);
    const applyBody = JSON.parse(applyText);
    assert.match(applyBody.metadata.errors[0].message, /Bearer \[REDACTED\]/);
    assert.match(applyBody.metadata.errors[0].trigger, /Bearer \[REDACTED\]/);
    assert.equal(applyBody.metadata.errors[0].operation_index, 0);
  });
});
