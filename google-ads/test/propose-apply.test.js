/**
 * Phase 4 tests: propose_changes, apply_changes, HMAC proposal tokens,
 * before -> after diffs (including oneof reads), reversibility table,
 * operation cap, and read-only mode behavior.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { enums, Customer } from 'google-ads-api';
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
  countReversibilityLevels,
} from '../server/utils/reversibility.js';
import {
  buildUpdateMaskPaths,
  mutateResourcesWithFieldMasks,
} from '../server/utils/field-mask.js';
import { formatMicrosAsCurrency } from '../server/utils/impact-diff.js';
import {
  proposeChanges,
  PROPOSE_CHANGES_OUTPUT_SCHEMA,
} from '../server/tools/propose-changes.js';
import { clearImpactLookupCache } from '../server/utils/impact-lookups.js';
import { applyChanges } from '../server/tools/apply-changes.js';
import {
  MAX_OPERATIONS_PER_PROPOSAL,
  normalizeOperations,
} from '../server/utils/operation-transform.js';
import { getTools } from '../server/tools/definitions.js';
import { handleToolCall } from '../server/index.js';
import { initializeGoogleAdsClient, clearAuthCaches } from '../server/auth.js';
import { createMockRoutingDeps } from './fixtures.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  delete process.env.GOOGLE_ADS_READ_ONLY;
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
    assert.equal(applyRes.isError, true);
    assert.equal(applyBody.success, false);
    assert.equal(applyBody.metadata.success_count, 0);
    assert.equal(applyBody.metadata.failure_count, 1);
    assert.match(applyBody.metadata.errors[0].message, /Bearer \[REDACTED\]/);
    assert.match(applyBody.metadata.errors[0].trigger, /Bearer \[REDACTED\]/);
    assert.equal(applyBody.metadata.errors[0].operation_index, 0);
  });

  test('ambiguous operations, bad routes and non-boolean partial failure never reach validation', async () => {
    let requests = 0;
    const deps = createMockRoutingDeps({
      query: async () => [],
      mutateResources: async () => { requests++; return {}; },
    });
    const customer_id = '1234567890';
    const update = { resource_name: 'customers/1234567890/campaigns/1', status: 'PAUSED' };
    const params = { customer_id, operations: [{ update }] };
    for (const invalid of [
      { partial_failure: 'false' }, { partial_failure: null }, { dry_run: false },
      { customer_id: '' }, { login_customer_id: '' },
      { operations: [{ update, remove: update.resource_name }] },
      { operations: [{ update, _entity: 'ad_group' }] },
      { operations: [{ update, entity: 'ad_group', operation: 'remove', resource: update.resource_name }] },
      { operations: [{ remove: 'customers/9999999999/campaigns/1' }] },
      { operations: [{ entity: 'campaign', operation: 'update', resource: { status: 'PAUSED' } }] },
    ]) {
      const response = await proposeChanges({ ...params, ...invalid }, deps);
      assert.equal(response.isError, true);
      assert.equal(response.structuredContent, undefined);
    }
    assert.equal(requests, 0);
  });

  test('empty or undecoded validation failures never issue a token', async () => {
    const operations = [{ remove: 'customers/1234567890/labels/1' }];
    for (const response of [undefined, null, { partial_failure_error: { code: 3, details: [] } },
      { partial_failure_error: { message: 'Bad update', errors: [] } }, { partial_failure_error: {} }]) {
      const result = await proposeChanges({ customer_id: '1234567890', operations },
        createMockRoutingDeps({ query: async () => [], mutateResources: async () => response }));
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent, undefined);
    }
  });

  test('read-only settings are case insensitive and disable direct apply calls too', async () => {
    let calls = 0;
    for (const value of ['true', 'TRUE', '1', ' yes ', 'on', '', 'invalid']) {
      process.env.GOOGLE_ADS_READ_ONLY = value;
      const reply = await handleToolCall('apply_changes', {}, { handlers: { apply_changes: () => calls++ } });
      assert.equal(reply.isError, true);
      assert.match((await applyChanges({})).content[0].text, /read-only mode/);
    }
    assert.equal(calls, 0);
  });
});

describe('Live-test regression fixes (field masks, micros display/warnings, unknown visibility, shared_criterion diffs)', () => {
  test('Item 2: buildUpdateMaskPaths expands empty bidding sub-objects with subfields, preserves subfield-less empty messages, and skips resource_name', () => {
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', manual_cpc: {} },
        { entity: 'campaign' }
      ),
      ['manual_cpc.enhanced_cpc_enabled']
    );
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', maximize_conversions: {} },
        { entity: 'campaign' }
      ),
      ['maximize_conversions.target_cpa_micros']
    );
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', maximize_conversion_value: {} },
        { entity: 'campaign' }
      ),
      ['maximize_conversion_value.target_roas']
    );
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', target_spend: {} },
        { entity: 'campaign' }
      ),
      ['target_spend.cpc_bid_ceiling_micros']
    );
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', percent_cpc: {} },
        { entity: 'campaign' }
      ),
      ['percent_cpc.enhanced_cpc_enabled']
    );
    // Truly subfield-less messages keep their parent path
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', manual_cpm: {} },
        { entity: 'campaign' }
      ),
      ['manual_cpm']
    );
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resource_name: 'customers/1234567890/campaigns/1', manual_cpv: {}, status: 'PAUSED' },
        { entity: 'campaign' }
      ),
      ['manual_cpv', 'status']
    );
    // Explicit nested fields still emit leaf paths and omit resourceName / resource_name
    assert.deepEqual(
      buildUpdateMaskPaths(
        { resourceName: 'customers/1234567890/campaigns/1', manual_cpc: { enhanced_cpc_enabled: false } },
        { entity: 'campaign' }
      ),
      ['manual_cpc.enhanced_cpc_enabled']
    );
  });

  test('Item 2: mutateResourcesWithFieldMasks patches update_mask on real Customer MutateGoogleAdsRequest for propose_changes and apply_changes', async () => {
    const sentRequests = [];
    const realLikeCustomer = Object.create(Customer.prototype);
    realLikeCustomer.customerOptions = { customer_id: '1234567890', refresh_token: 'r' };
    realLikeCustomer.clientOptions = { client_id: 'c', client_secret: 's', developer_token: '' };
    realLikeCustomer.loadService = () => ({
      mutate: async (req) => {
        sentRequests.push(req);
        return [{
          mutate_operation_responses: [
            { campaign_result: { resource_name: 'customers/1234567890/campaigns/1' }, response: 'campaign_result' },
          ],
          partial_failure_error: null,
        }];
      },
    });
    realLikeCustomer.query = async (q) => {
      if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
      if (q.includes('FROM campaign ')) {
        return [{
          campaign: {
            resource_name: 'customers/1234567890/campaigns/1',
            id: 1,
            name: 'Shopping',
            status: enums.CampaignStatus.ENABLED,
            bidding_strategy_type: enums.BiddingStrategyType.TARGET_ROAS,
            target_roas: { target_roas: 4.0 },
          },
        }];
      }
      return [];
    };

    const ops = [
      {
        entity: 'campaign',
        operation: 'update',
        resource: { resource_name: 'customers/1234567890/campaigns/1', manual_cpc: {} },
      },
    ];
    const deps = { ...createMockRoutingDeps(realLikeCustomer), signingKey: 'mask-test-key' };

    const prop = await proposeChanges({ customer_id: '1234567890', operations: ops }, deps);
    assert.equal(prop.isError, undefined);
    assert.equal(sentRequests.length, 1);
    assert.equal(sentRequests[0].validate_only, true);
    assert.deepEqual(
      sentRequests[0].mutate_operations[0].campaign_operation.update_mask.paths,
      ['manual_cpc.enhanced_cpc_enabled']
    );

    const applied = await applyChanges(
      { customer_id: '1234567890', operations: ops, token: prop.structuredContent.token },
      deps
    );
    assert.equal(applied.isError, undefined);
    assert.equal(sentRequests.length, 2);
    assert.equal(sentRequests[1].validate_only, false);
    assert.deepEqual(
      sentRequests[1].mutate_operations[0].campaign_operation.update_mask.paths,
      ['manual_cpc.enhanced_cpc_enabled']
    );
  });

  test('Item 3: 1,000x budget typo keeps raw micros, displays account currency + ratio, and emits non-blocking >=10x/<=0.1x warning', async () => {
    const budgetRn = 'customers/1234567890/campaignBudgets/99';
    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
        if (q.includes('FROM campaign_budget')) {
          return [{ campaign_budget: { resource_name: budgetRn, name: 'Main Budget', amount_micros: 200_000_000, status: 'ENABLED' } }];
        }
        return [];
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'typo-key' };

    // 1. 1,000x increase ($200/day -> $200,000/day)
    const propJump = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{ entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 200_000_000_000 } }],
      },
      deps
    );
    assert.equal(propJump.isError, undefined);
    const sc = propJump.structuredContent;
    assert.ok(sc.token.startsWith('v1.'), 'Warning is non-blocking; token is still issued');
    const change = sc.operations[0].changes.find(c => c.field === 'amount_micros');
    assert.equal(change.before, 200_000_000);
    assert.equal(change.after, 200_000_000_000);
    assert.equal(change.display, '200.00 USD -> 200,000.00 USD (1000x)');
    assert.ok(
      sc.warnings.some(w => /1000x increase/.test(w) && /200\.00 USD -> 200,000\.00 USD/.test(w) && /Verify micros units/.test(w)),
      `Expected 1000x micros warning, got: ${JSON.stringify(sc.warnings)}`
    );
    assert.match(sc.summary, /WARNING: 1 large micros change/);

    // 2. 1,000x decrease ($200/day -> $0.20/day) also warns
    const propDrop = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{ entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 200_000 } }],
      },
      deps
    );
    assert.ok(
      propDrop.structuredContent.warnings.some(w => /1000x decrease/.test(w) && /200\.00 USD -> 0\.20 USD/.test(w))
    );

    // 3. Modest 25% change ($200/day -> $250/day) displays currency without jump warning
    const propSmall = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{ entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 250_000_000 } }],
      },
      deps
    );
    const smallChange = propSmall.structuredContent.operations[0].changes.find(c => c.field === 'amount_micros');
    assert.equal(smallChange.display, '200.00 USD -> 250.00 USD (+25%)');
    assert.equal(propSmall.structuredContent.warnings.some(w => /Verify micros units/.test(w)), false);

    // 4. Sub-cent precision preserved (e.g., $0.005 CPC bid)
    assert.equal(formatMicrosAsCurrency(5_000, 'USD'), '0.005 USD');
  });

  test('Item 4: unknown reversibility and unknown diffs are NEVER hidden at the batch summary level', async () => {
    assert.equal(
      summarizeWorstReversibility([{ level: 'reversible_with_cost' }, { level: 'unknown' }]),
      'unknown'
    );
    assert.equal(
      summarizeWorstReversibility([{ level: 'irreversible' }, { level: 'unknown' }]),
      'irreversible'
    );
    assert.deepEqual(
      countReversibilityLevels([
        { level: 'reversible' },
        { level: 'reversible_with_cost' },
        { level: 'unknown' },
        { level: 'irreversible' },
      ]),
      { reversible: 1, reversible_with_cost: 1, irreversible: 1, unknown: 1 }
    );

    const budgetRn = 'customers/1234567890/campaignBudgets/99';
    const bidModRn = 'customers/1234567890/adGroupBidModifiers/10~30001';
    const campRn = 'customers/1234567890/campaigns/1';
    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
        if (q.includes('FROM campaign_budget')) {
          return [{ campaign_budget: { resource_name: budgetRn, name: 'Budget', amount_micros: 50_000_000, status: 'ENABLED' } }];
        }
        if (q.includes('FROM campaign ')) {
          return [{ campaign: { resource_name: campRn, name: 'Search', status: 'ENABLED' } }];
        }
        return [];
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'unknown-batch-key' };

    // Case A: [budget update (reversible_with_cost), ad_group_bid_modifier (unknown)]
    const propA = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [
          { entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 60_000_000 } },
          { entity: 'ad_group_bid_modifier', operation: 'update', resource: { resource_name: bidModRn, bid_modifier: 1.2 } },
        ],
      },
      deps
    );
    const scA = propA.structuredContent;
    assert.equal(scA.worst_reversibility, 'unknown');
    assert.deepEqual(scA.impact_summary.reversibility_counts, {
      reversible: 0,
      reversible_with_cost: 1,
      irreversible: 0,
      unknown: 1,
    });
    assert.equal(scA.impact_summary.unknown_diff_count, 1);
    assert.match(scA.summary, /worst reversibility: unknown/);
    assert.match(scA.summary, /1 unknown reversibility, 1 unknown diff/);
    assert.ok(scA.warnings.some(w => /unknown reversibility \(op index: 1\)/.test(w)));
    assert.ok(scA.warnings.some(w => /unknown before\/after diff \(op index: 1\)/.test(w)));

    // Case B: [campaign remove (irreversible), ad_group_bid_modifier (unknown)] -> still surfaces unknown at top level!
    const propB = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [
          { entity: 'campaign', operation: 'remove', resource: campRn },
          { entity: 'ad_group_bid_modifier', operation: 'update', resource: { resource_name: bidModRn, bid_modifier: 1.2 } },
        ],
      },
      deps
    );
    const scB = propB.structuredContent;
    assert.equal(scB.worst_reversibility, 'irreversible');
    assert.equal(scB.impact_summary.reversibility_counts.unknown, 1);
    assert.equal(scB.impact_summary.unknown_diff_count, 1);
    assert.match(scB.summary, /worst reversibility: irreversible; 1 unknown reversibility, 1 unknown diff/);
  });

  test('Item 5: removing a shared_criterion (shared negative keyword) or customer_negative_criterion shows known diff with keyword details', async () => {
    const scRn = 'customers/1234567890/sharedCriteria/500~888';
    const cncRn = 'customers/1234567890/customerNegativeCriteria/777';
    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
        if (q.includes('FROM shared_criterion')) {
          return [{
            shared_criterion: {
              resource_name: scRn,
              criterion_id: 888,
              shared_set: 'customers/1234567890/sharedSets/500',
              type: enums.CriterionType.KEYWORD,
              negative: true,
              keyword: { text: 'xl', match_type: enums.KeywordMatchType.BROAD },
              placement: {}, // empty sibling sub-object should be skipped cleanly
            },
          }];
        }
        if (q.includes('FROM customer_negative_criterion')) {
          return [{
            customer_negative_criterion: {
              resource_name: cncRn,
              id: 777,
              type: enums.CriterionType.IP_BLOCK,
              ip_block: { ip_address: '203.0.113.5' },
              placement: {},
            },
          }];
        }
        return [];
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'neg-diff-key' };

    const prop = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [
          { entity: 'shared_criterion', operation: 'remove', resource: scRn },
          { entity: 'customer_negative_criterion', operation: 'remove', resource: cncRn },
        ],
      },
      deps
    );
    assert.equal(prop.isError, undefined);
    const [op0, op1] = prop.structuredContent.operations;

    assert.equal(op0.diff_status, 'known');
    const kwChange = op0.changes.find(c => c.field === 'keyword');
    assert.deepEqual(kwChange, {
      field: 'keyword',
      before: { text: 'xl', match_type: 'BROAD' },
      after: null,
    });
    assert.equal(op0.changes.find(c => c.field === 'type').before, 'KEYWORD');
    assert.equal(op0.changes.find(c => c.field === 'placement'), undefined, 'Empty sibling sub-object omitted');

    assert.equal(op1.diff_status, 'known');
    assert.deepEqual(op1.changes.find(c => c.field === 'ip_block'), {
      field: 'ip_block',
      before: { ip_address: '203.0.113.5' },
      after: null,
    });
    assert.equal(op1.changes.find(c => c.field === 'placement'), undefined);
  });

  test('empty bidding sub-objects like manual_cpc: {} do not add unselectable parent fields to before-state SELECT queries', async () => {
    const campRn = 'customers/1234567890/campaigns/555';
    const seenQueries = [];
    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        seenQueries.push(q);
        if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
        if (q.includes('FROM campaign') && q.includes('WHERE campaign.resource_name IN')) {
          // Simulate Google Ads rejecting unselectable parent fields like campaign.manual_cpc
          if (/(?:SELECT|,)\s*campaign\.manual_cpc(?:\s*,|\s+FROM)/.test(q)) {
            throw new Error('Unrecognized field campaign.manual_cpc');
          }
          return [{
            campaign: {
              resource_name: campRn,
              name: 'Search Campaign',
              status: enums.CampaignStatus.ENABLED,
              bidding_strategy_type: enums.BiddingStrategyType.TARGET_CPA,
              target_cpa: { target_cpa_micros: 15_000_000 },
              tracking_url_template: 'https://old.example.com/{lpurl}',
            },
          }];
        }
        return [];
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'empty-subobj-select-key' };

    const prop = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{
          entity: 'campaign',
          operation: 'update',
          resource: {
            resource_name: campRn,
            manual_cpc: {},
            tracking_url_template: 'https://new.example.com/{lpurl}',
          },
        }],
      },
      deps
    );

    assert.equal(prop.isError, undefined);
    const sc = prop.structuredContent;
    const beforeQueries = seenQueries.filter(q => q.includes('FROM campaign') && !q.includes('LAST_30_DAYS'));
    assert.equal(beforeQueries.length, 1, 'Should succeed in 1 query without fallback');
    assert.equal(sc.warnings.some(w => /Extended before-state fields/i.test(w)), false);
    assert.equal(sc.operations[0].diff_status, 'known');
    assert.deepEqual(
      sc.operations[0].changes.find(c => c.field === 'tracking_url_template'),
      {
        field: 'tracking_url_template',
        before: 'https://old.example.com/{lpurl}',
        after: 'https://new.example.com/{lpurl}',
      }
    );
  });

  test('partial nested-object update marks unread extra leaves unknown instead of reporting diff_status=known', async () => {
    const campRn = 'customers/1234567890/campaigns/556';
    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
        if (q.includes('FROM campaign') && q.includes('WHERE campaign.resource_name IN')) {
          if (q.includes('campaign.network_settings.target_partner_search_network')) {
            throw new Error('Field not selectable');
          }
          return [{
            campaign: {
              resource_name: campRn,
              name: 'Search Campaign',
              status: enums.CampaignStatus.ENABLED,
              network_settings: {
                target_google_search: true,
                target_search_network: true,
                target_content_network: false,
              },
            },
          }];
        }
        return [];
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'nested-unread-key' };

    const prop = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{
          entity: 'campaign',
          operation: 'update',
          resource: {
            resource_name: campRn,
            network_settings: {
              target_google_search: false,
              target_partner_search_network: true,
            },
          },
        }],
      },
      deps
    );

    assert.equal(prop.isError, undefined);
    const op = prop.structuredContent.operations[0];
    assert.equal(op.diff_status, 'unknown');
    assert.match(op.diff_reason, /network_settings\.target_partner_search_network/);
    const nsChange = op.changes.find(c => c.field === 'network_settings');
    assert.equal(nsChange.before.target_google_search, true);
    assert.equal(nsChange.before.target_partner_search_network, 'unknown');
    assert.equal(nsChange.after.target_google_search, false);
    assert.equal(nsChange.after.target_partner_search_network, true);
  });

  test('reversibility preserves irreversible > unknown > reversible_with_cost on single-operation mixed updates', () => {
    // Mixed reversible_with_cost + unclassified field MUST return 'unknown' (not hide behind reversible_with_cost)
    const mixedCases = [
      {
        entity: 'campaign',
        operation: 'update',
        resource: { resource_name: 'customers/1/campaigns/2', campaign_budget: 'customers/1/campaignBudgets/3', some_unclassified_flag: true },
      },
      {
        entity: 'campaign',
        operation: 'update',
        resource: { resource_name: 'customers/1/campaigns/2', manual_cpc: {}, some_unclassified_flag: true },
      },
      {
        entity: 'campaign_budget',
        operation: 'update',
        resource: { resource_name: 'customers/1/campaignBudgets/2', amount_micros: 50_000_000, some_unclassified_flag: true },
      },
      {
        entity: 'ad_group',
        operation: 'update',
        resource: { resource_name: 'customers/1/adGroups/2', target_cpa_micros: 5_000_000, some_unclassified_flag: true },
      },
      {
        entity: 'bidding_strategy',
        operation: 'update',
        resource: { resource_name: 'customers/1/biddingStrategies/2', target_cpa: { target_cpa_micros: 5_000_000 }, some_unclassified_flag: true },
      },
      {
        entity: 'asset_group',
        operation: 'update',
        resource: { resource_name: 'customers/1/assetGroups/2', final_urls: ['https://example.com'], some_unclassified_flag: true },
      },
      {
        entity: 'conversion_action',
        operation: 'update',
        resource: { resource_name: 'customers/1/conversionActions/2', status: 'HIDDEN', some_unclassified_flag: true },
      },
    ];
    for (const op of mixedCases) {
      const result = classifyOperationReversibility(op);
      assert.equal(result.level, 'unknown', `Expected unknown for ${op.entity}, got ${result.level}`);
      assert.match(result.reason, /some_unclassified_flag/);
    }

    // Irreversible + unclassified field MUST still remain 'irreversible'
    const irrevMixed = classifyOperationReversibility({
      entity: 'campaign_budget',
      operation: 'update',
      resource: { resource_name: 'customers/1/campaignBudgets/2', explicitly_shared: true, some_unclassified_flag: true },
    });
    assert.equal(irrevMixed.level, 'irreversible');
  });

  test('normalizeOperations rejects malformed resource types in Opteo format', () => {
    assert.throws(
      () => normalizeOperations([{ entity: 'campaign', operation: 'update', resource: null }]),
      /'update' resource must be an object/
    );
    assert.throws(
      () => normalizeOperations([{ entity: 'campaign', operation: 'create', resource: 'not-an-object' }]),
      /'create' resource must be an object/
    );
    assert.throws(
      () => normalizeOperations([{ entity: 'campaign', operation: 'remove', resource: {} }]),
      /'remove' resource must be a non-empty resource_name string/
    );
  });

  test('tokens signed with stable GOOGLE_ADS_MCP_TOKEN_KEY cannot replay across restarts or other processes', () => {
    const t0 = 1_700_000_000_000;
    const ops = [
      {
        entity: 'campaign',
        operation: 'create',
        resource: {
          name: 'Launch Campaign',
          advertising_channel_type: 'SEARCH',
          campaign_budget: 'customers/1234567890/campaignBudgets/1',
          manual_cpc: {},
          contains_eu_political_advertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
        },
      },
    ];

    // 1. Different instanceNonce with identical stable signing key MUST be rejected
    const { token: proc1Token } = createProposalToken({
      normalizedOperations: ops,
      customerId: '1234567890',
      loginCustomerId: '1111111111',
      partialFailure: false,
      signingKey: 'stable-shared-env-key',
      instanceNonce: 'instance-process-a',
      nowMs: t0,
    });
    assert.throws(
      () => verifyAndConsumeProposalToken({
        token: proc1Token,
        normalizedOperations: ops,
        customerId: '1234567890',
        loginCustomerId: '1111111111',
        partialFailure: false,
        signingKey: 'stable-shared-env-key',
        instanceNonce: 'instance-process-b',
        nowMs: t0 + 1000,
      }),
      /does not match.*active server instance.*Call propose_changes again/
    );

    // 2. Real cross-process check: mint token in a separate Node process with GOOGLE_ADS_MCP_TOKEN_KEY
    // and verify this process (with the exact same env key and an empty replay ledger) rejects it.
    const tokenModulePath = fileURLToPath(new URL('../server/utils/proposal-token.js', import.meta.url));
    const childEnv = { ...process.env, GOOGLE_ADS_MCP_TOKEN_KEY: 'stable-cross-process-secret' };
    process.env.GOOGLE_ADS_MCP_TOKEN_KEY = 'stable-cross-process-secret';

    const mintedInOtherProcess = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { createProposalToken } from ${JSON.stringify(tokenModulePath)};` +
        `const res = createProposalToken({ normalizedOperations: ${JSON.stringify(ops)}, customerId: '1234567890', loginCustomerId: '1111111111', partialFailure: false, nowMs: ${t0} });` +
        `process.stdout.write(res.token);`,
      ],
      { env: childEnv, encoding: 'utf8' }
    ).trim();

    assert.match(mintedInOtherProcess, /^v1\./);
    assert.throws(
      () => verifyAndConsumeProposalToken({
        token: mintedInOtherProcess,
        normalizedOperations: ops,
        customerId: '1234567890',
        loginCustomerId: '1111111111',
        partialFailure: false,
        nowMs: t0 + 1000,
      }),
      /does not match.*active server instance/
    );
  });

  test('same-branch empty-object bidding diffs match buildUpdateMaskPaths (clearing only masked leaf while preserving ceilings/floors)', async () => {
    const bsRn = 'customers/1234567890/biddingStrategies/900';
    const campSameRn = 'customers/1234567890/campaigns/901';
    const campSwitchRn = 'customers/1234567890/campaigns/902';

    const mockCustomer = {
      mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
      query: async (q) => {
        if (q.includes('customer.currency_code')) return [{ customer: { currency_code: 'USD' } }];
        if (q.includes('FROM bidding_strategy')) {
          return [{
            bidding_strategy: {
              resource_name: bsRn,
              name: 'Portfolio MaxConv',
              status: enums.BiddingStrategyStatus.ENABLED,
              type: enums.BiddingStrategyType.MAXIMIZE_CONVERSIONS,
              maximize_conversions: {
                target_cpa_micros: 12_000_000,
                cpc_bid_ceiling_micros: 5_000_000,
                cpc_bid_floor_micros: 1_000_000,
              },
            },
          }];
        }
        if (q.includes('FROM campaign') && q.includes('WHERE campaign.resource_name IN')) {
          return [
            {
              campaign: {
                resource_name: campSameRn,
                name: 'Same Branch Camp',
                status: enums.CampaignStatus.ENABLED,
                bidding_strategy_type: enums.BiddingStrategyType.TARGET_CPA,
                target_cpa: {
                  target_cpa_micros: 15_000_000,
                  cpc_bid_ceiling_micros: 4_000_000,
                },
              },
            },
            {
              campaign: {
                resource_name: campSwitchRn,
                name: 'Switch Branch Camp',
                status: enums.CampaignStatus.ENABLED,
                bidding_strategy_type: enums.BiddingStrategyType.TARGET_ROAS,
                target_roas: { target_roas: 4.0, cpc_bid_ceiling_micros: 3_000_000 },
              },
            },
          ];
        }
        return [];
      },
    };
    const deps = { ...createMockRoutingDeps(mockCustomer), signingKey: 'empty-mask-diff-key' };

    const prop = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [
          // Same-branch empty object on portfolio bidding_strategy: only target_cpa_micros is cleared!
          { entity: 'bidding_strategy', operation: 'update', resource: { resource_name: bsRn, maximize_conversions: {} } },
          // Same-branch empty object on campaign target_cpa: only target_cpa_micros is cleared, ceiling preserved!
          { entity: 'campaign', operation: 'update', resource: { resource_name: campSameRn, target_cpa: {} } },
          // Cross-branch switch from target_roas to maximize_conversions: {}: whole branch replaced cleanly!
          { entity: 'campaign', operation: 'update', resource: { resource_name: campSwitchRn, maximize_conversions: {} } },
        ],
      },
      deps
    );

    assert.equal(prop.isError, undefined);
    const [opBs, opSame, opSwitch] = prop.structuredContent.operations;

    const bsChange = opBs.changes.find(c => c.field === 'scheme');
    assert.deepEqual(bsChange.after, {
      maximize_conversions: {
        cpc_bid_ceiling_micros: 5_000_000,
        cpc_bid_floor_micros: 1_000_000,
      },
    });
    assert.match(bsChange.display, /maximize_conversions\.target_cpa_micros: 12\.00 USD -> unset/);
    assert.equal(/cpc_bid_ceiling_micros:.*-> unset/.test(bsChange.display), false);

    const sameChange = opSame.changes.find(c => c.field === 'bidding_strategy');
    assert.deepEqual(sameChange.after, {
      target_cpa: {
        cpc_bid_ceiling_micros: 4_000_000,
      },
    });

    const switchChange = opSwitch.changes.find(c => c.field === 'bidding_strategy');
    assert.deepEqual(switchChange.after, {
      maximize_conversions: {},
    });
  });
});
