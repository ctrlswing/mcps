/**
 * Phase 5 tests: shared impact lookups, trailing 30-day spend in account currency
 * (with per-customer currency caching, no status filter, shared-item summation,
 * non-overlapping union totals, capped per-entity detail), and graceful "not available" degradation.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { enums } from 'google-ads-api';
import {
  buildImpactLookups,
  getAccountCurrencyCode,
  clearImpactLookupCache,
  MAX_SHARED_CAMPAIGNS_DETAIL,
  MAX_SPEND_ENTITIES_DETAIL,
} from '../server/utils/impact-lookups.js';
import {
  proposeChanges,
  PROPOSE_CHANGES_OUTPUT_SCHEMA,
} from '../server/tools/propose-changes.js';
import { applyChanges } from '../server/tools/apply-changes.js';
import { clearUsedTokens } from '../server/utils/proposal-token.js';
import { createMockRoutingDeps } from './fixtures.js';

beforeEach(() => {
  clearImpactLookupCache();
  clearUsedTokens();
});

afterEach(() => {
  clearImpactLookupCache();
  clearUsedTokens();
});

/**
 * Strict route-matching mock customer.query that FAILS the test on any unexpected query
 * (never silently returns [] for unmatched GAQL).
 */
function createQueryMock(handlers) {
  const queries = [];
  const customer = {
    query: async (gaql) => {
      queries.push(gaql);
      for (const [matcher, handler] of handlers) {
        const matched = typeof matcher === 'function' ? matcher(gaql) : matcher.test(gaql);
        if (matched) {
          return typeof handler === 'function' ? await handler(gaql) : handler;
        }
      }
      throw new Error(`Unexpected GAQL query in test mock: ${gaql}`);
    },
    mutateResources: async (_ops, opts) => {
      if (opts?.validate_only) {
        return { mutate_operation_responses: [], partial_failure_error: null };
      }
      return {
        mutate_operation_responses: [
          { campaign_budget_result: { resource_name: 'customers/1234567890/campaignBudgets/99' }, response: 'campaign_budget_result' },
        ],
        partial_failure_error: null,
      };
    },
  };
  return { customer, queries };
}

describe('Account currency code caching', () => {
  test('a shared budget, a portfolio and a direct campaign count the same spend once', async () => {
    const id = '1234567890';
    const campaign = { resource_name: `customers/${id}/campaigns/88`, status: 'PAUSED',
      campaign_budget: `customers/${id}/campaignBudgets/1`, bidding_strategy: `customers/${id}/biddingStrategies/2` };
    const { customer, queries } = createQueryMock([
      [/customer.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign WHERE/, sql => [{ campaign, ...(sql.includes('LAST_30_DAYS') ? { metrics: { cost_micros: 22000000 } } : {}) }]],
    ]);
    const ops = ['campaign_budget', 'bidding_strategy', 'campaign'].map(entity => ({
      entity, operation: 'update', resource: { resource_name: campaign[entity] || campaign.resource_name },
    }));
    const result = await buildImpactLookups(customer, ops, { customerId: id });
    assert.equal(queries.length, 6);
    assert.deepEqual(result.perOperation.map(op => op.trailing_30d_spend.amount), [22, 22, 22]);
    assert.equal(result.impactSummary.trailing_30d_spend.total_amount, 22);
    assert.deepEqual(result.warnings, []);
  });
  test('caches currency_code per (credentialKey, customerId) and isolates across credentials', async () => {
    let calls = 0;
    const customer = {
      query: async (gaql) => {
        calls++;
        assert.match(gaql, /SELECT customer\.currency_code FROM customer LIMIT 1/);
        return [{ customer: { currency_code: calls === 1 ? 'usd' : 'EUR' } }];
      },
    };

    const r1 = await getAccountCurrencyCode(customer, { credentialKey: 'cred-A', customerId: '1234567890' });
    assert.equal(r1.currency, 'USD');
    assert.equal(r1.cached, false);
    assert.equal(calls, 1);

    const r2 = await getAccountCurrencyCode(customer, { credentialKey: 'cred-A', customerId: '1234567890' });
    assert.equal(r2.currency, 'USD');
    assert.equal(r2.cached, true);
    assert.equal(calls, 1);

    const r3 = await getAccountCurrencyCode(customer, { credentialKey: 'cred-B', customerId: '1234567890' });
    assert.equal(r3.currency, 'EUR');
    assert.equal(r3.cached, false);
    assert.equal(calls, 2);

    const r4 = await getAccountCurrencyCode(customer, { credentialKey: 'cred-A', customerId: '9876543210' });
    assert.equal(r4.currency, 'EUR');
    assert.equal(r4.cached, false);
    assert.equal(calls, 3);
  });

  test('skips currency lookup when batch contains only new creates or temp IDs', async () => {
    const { customer, queries } = createQueryMock([]);
    const ops = [
      {
        entity: 'campaign_budget',
        operation: 'create',
        resource: { resource_name: 'customers/1234567890/campaignBudgets/-1', name: 'New', amount_micros: 10000000 },
      },
      {
        entity: 'campaign',
        operation: 'create',
        resource: {
          resource_name: 'customers/1234567890/campaigns/-2',
          name: 'New Camp',
          campaign_budget: 'customers/1234567890/campaignBudgets/-1',
          advertising_channel_type: 'SEARCH',
          contains_eu_political_advertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
          manual_cpc: {},
        },
      },
      {
        entity: 'shared_criterion',
        operation: 'create',
        resource: { shared_set: 'customers/1234567890/sharedSets/-3', keyword: { text: 'free', match_type: 'BROAD' } },
      },
    ];

    const res = await buildImpactLookups(customer, ops, { customerId: '1234567890', credentialKey: 'c1' });
    assert.equal(queries.length, 0);
    assert.equal(res.impactSummary.trailing_30d_spend.status, 'not_applicable');
    for (const opOut of res.perOperation) {
      assert.equal(opOut.trailing_30d_spend.status, 'not_applicable');
      assert.equal(opOut.shared_impact, undefined);
    }
  });
});

describe('Shared impact lookups', () => {
  test('shared budget: lists affected campaigns (incl. 0-impression, excl. REMOVED), caps detail, sums 30d spend across all statuses', async () => {
    const budgetRn = 'customers/1234567890/campaignBudgets/99';
    const membershipRows = [
      { campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'Search Brand', status: enums.CampaignStatus.ENABLED, campaign_budget: budgetRn } },
      { campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'Search Generic', status: enums.CampaignStatus.PAUSED, campaign_budget: budgetRn } },
      { campaign: { resource_name: 'customers/1234567890/campaigns/3', id: 3, name: 'Zero Impressions', status: enums.CampaignStatus.ENABLED, campaign_budget: budgetRn } },
      { campaign: { resource_name: 'customers/1234567890/campaigns/4', id: 4, name: 'Display', status: enums.CampaignStatus.ENABLED, campaign_budget: budgetRn } },
      { campaign: { resource_name: 'customers/1234567890/campaigns/5', id: 5, name: 'Old Removed', status: enums.CampaignStatus.REMOVED, campaign_budget: budgetRn } },
    ];
    const spendRows = [
      { campaign: { resource_name: 'customers/1234567890/campaigns/1', campaign_budget: budgetRn }, metrics: { cost_micros: 150_000_000 } },
      { campaign: { resource_name: 'customers/1234567890/campaigns/2', campaign_budget: budgetRn }, metrics: { cost_micros: 50_250_000 } },
      { campaign: { resource_name: 'customers/1234567890/campaigns/5', campaign_budget: budgetRn }, metrics: { cost_micros: 25_000_000 } },
    ];

    const { customer, queries } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'GBP' } }]],
      [/campaign\.campaign_budget IN.*LAST_30_DAYS/, spendRows],
      [/campaign\.campaign_budget IN/, membershipRows],
    ]);

    const res = await buildImpactLookups(
      customer,
      [{ entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 20_000_000 } }],
      {
        customerId: '1234567890',
        credentialKey: 'cred-1',
        beforeRecords: new Map([[budgetRn, { name: 'Shared Search Budget' }]]),
        maxSharedCampaignsDetail: 2,
      }
    );

    const spendQuery = queries.find(q => q.includes('LAST_30_DAYS'));
    assert.ok(spendQuery);
    assert.equal(/status/i.test(spendQuery), false, `Spend query must not filter by status: ${spendQuery}`);

    const memberQuery = queries.find(q => q.includes('campaign.campaign_budget IN') && !q.includes('LAST_30_DAYS'));
    assert.ok(memberQuery);
    assert.equal(/metrics\./i.test(memberQuery), false);

    const op0 = res.perOperation[0];
    assert.equal(op0.shared_impact.status, 'available');
    assert.equal(op0.shared_impact.scope, 'shared_budget');
    assert.equal(op0.shared_impact.affected_campaign_count, 4);
    assert.equal(op0.shared_impact.campaigns.length, 2);
    assert.equal(op0.shared_impact.more_campaigns_count, 2);

    assert.equal(op0.trailing_30d_spend.status, 'available');
    assert.equal(op0.trailing_30d_spend.currency, 'GBP');
    assert.equal(op0.trailing_30d_spend.amount, 225.25);
    assert.equal(op0.trailing_30d_spend.cost_micros, 225_250_000);
    assert.equal(op0.trailing_30d_spend.scope, 'shared_campaigns');
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 225.25);
    assert.equal(res.impactSummary.trailing_30d_spend.entities[0].name, 'Shared Search Budget');
  });

  test('portfolio bidding strategy: counts affected campaigns and sums 30d spend', async () => {
    const stratRn = 'customers/1234567890/biddingStrategies/77';
    const { customer, queries } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/campaign\.bidding_strategy IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/10', bidding_strategy: stratRn }, metrics: { cost_micros: 80_000_000 } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/11', bidding_strategy: stratRn }, metrics: { cost_micros: 120_000_000 } },
      ]],
      [/campaign\.bidding_strategy IN/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/10', id: 10, name: 'Camp A', status: 'ENABLED', bidding_strategy: stratRn } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/11', id: 11, name: 'Camp B', status: 'PAUSED', bidding_strategy: stratRn } },
      ]],
    ]);

    const res = await buildImpactLookups(
      customer,
      [{ entity: 'bidding_strategy', operation: 'update', resource: { resource_name: stratRn, target_roas: { target_roas: 5.0 } } }],
      { customerId: '1234567890' }
    );

    const spendQuery = queries.find(q => q.includes('LAST_30_DAYS'));
    assert.equal(/status/i.test(spendQuery), false);
    assert.equal(res.perOperation[0].shared_impact.scope, 'portfolio_bidding_strategy');
    assert.equal(res.perOperation[0].shared_impact.affected_campaign_count, 2);
    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 200);
    assert.equal(res.perOperation[0].trailing_30d_spend.currency, 'USD');
  });

  test('#9 shared negative list: excludes REMOVED relationships from both count and spend, while keeping REMOVED campaigns with active links in spend', async () => {
    const ssRn = 'customers/1234567890/sharedSets/500';
    const { customer, queries } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'CAD' } }]],
      [/FROM customer_negative_criterion/, []],
      [/FROM campaign_shared_set/, [
        {
          campaign_shared_set: { shared_set: ssRn, status: 'ENABLED' },
          campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'Non-Brand', status: 'ENABLED' },
        },
        {
          campaign_shared_set: { shared_set: ssRn, status: 'ENABLED' },
          campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'Competitor', status: 'PAUSED' },
        },
        // Unlinked relationship (campaign_shared_set.status === REMOVED): MUST be excluded from count AND spend!
        {
          campaign_shared_set: { shared_set: ssRn, status: 'REMOVED' },
          campaign: { resource_name: 'customers/1234567890/campaigns/3', id: 3, name: 'Unlinked Camp', status: 'ENABLED' },
        },
        // REMOVED campaign that still has an ENABLED link: excluded from active affected count, INCLUDED in 30d spend!
        {
          campaign_shared_set: { shared_set: ssRn, status: 'ENABLED' },
          campaign: { resource_name: 'customers/1234567890/campaigns/4', id: 4, name: 'Removed Camp Still Linked', status: 'REMOVED' },
        },
      ]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, (q) => {
        // Must NOT even request spend for unlinked campaign/3
        assert.equal(q.includes('campaigns/3'), false, `Unlinked campaign/3 should not be queried for spend: ${q}`);
        return [
          { campaign: { resource_name: 'customers/1234567890/campaigns/1', name: 'Non-Brand' }, metrics: { cost_micros: 300_000_000 } },
          { campaign: { resource_name: 'customers/1234567890/campaigns/2', name: 'Competitor' }, metrics: { cost_micros: 50_000_000 } },
          { campaign: { resource_name: 'customers/1234567890/campaigns/4', name: 'Removed Camp Still Linked' }, metrics: { cost_micros: 20_000_000 } },
        ];
      }],
    ]);

    const ops = [
      { entity: 'shared_criterion', operation: 'create', resource: { shared_set: ssRn, keyword: { text: 'cheap', match_type: 'PHRASE' } } },
      { entity: 'shared_criterion', operation: 'remove', resource: 'customers/1234567890/sharedCriteria/500~888' },
    ];

    const res = await buildImpactLookups(customer, ops, { customerId: '1234567890' });

    assert.ok(queries.some(q => q.includes('FROM campaign_shared_set')));
    const spendQuery = queries.find(q => q.includes('LAST_30_DAYS'));
    assert.equal(/status/i.test(spendQuery), false);

    // Active linked campaigns = 2 (campaigns/1 and campaigns/2; excludes unlinked 3 and removed campaign 4)
    assert.equal(res.perOperation[0].shared_impact.scope, 'shared_negative_list');
    assert.equal(res.perOperation[0].shared_impact.affected_campaign_count, 2);
    // Spend = 300 + 50 + 20 = 370 CAD (excludes unlinked campaign/3, includes paused 2 + removed 4 with active links)
    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 370);
    assert.equal(res.impactSummary.trailing_30d_spend.entities.length, 1);
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 370);
  });

  test('shared asset: deduplicates across campaign/ad_group/asset_group_asset, excludes REMOVED links, supports customer_asset', async () => {
    const assetCampaignLevel = 'customers/1234567890/assets/101';
    const assetAccountLevel = 'customers/1234567890/assets/102';

    const { customer } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'EUR' } }]],
      [/FROM campaign_asset/, [
        { campaign_asset: { asset: assetCampaignLevel, status: 'ENABLED' }, campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'C1', status: 'ENABLED' } },
        // REMOVED link must NOT contribute spend
        { campaign_asset: { asset: assetCampaignLevel, status: 'REMOVED' }, campaign: { resource_name: 'customers/1234567890/campaigns/99', id: 99, name: 'Unlinked', status: 'ENABLED' } },
      ]],
      [/FROM ad_group_asset/, [
        { ad_group_asset: { asset: assetCampaignLevel, status: 'ENABLED' }, campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'C1', status: 'ENABLED' } },
        { ad_group_asset: { asset: assetCampaignLevel, status: 'ENABLED' }, campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'C2', status: 'ENABLED' } },
      ]],
      [/FROM asset_group_asset/, [
        { asset_group_asset: { asset: assetCampaignLevel, status: 'ENABLED' }, campaign: { resource_name: 'customers/1234567890/campaigns/3', id: 3, name: 'PMax', status: 'ENABLED' } },
      ]],
      [/FROM customer_asset/, [
        { customer_asset: { asset: assetAccountLevel, status: 'ENABLED' } },
      ]],
      [/FROM campaign WHERE campaign\.status != 'REMOVED'/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'C1', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'C2', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/3', id: 3, name: 'PMax', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/4', id: 4, name: 'Brand', status: 'PAUSED' } },
      ]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, (q) => {
        assert.equal(q.includes('campaigns/99'), false);
        return [
          { campaign: { resource_name: 'customers/1234567890/campaigns/1' }, metrics: { cost_micros: 10_000_000 } },
          { campaign: { resource_name: 'customers/1234567890/campaigns/2' }, metrics: { cost_micros: 20_000_000 } },
          { campaign: { resource_name: 'customers/1234567890/campaigns/3' }, metrics: { cost_micros: 30_000_000 } },
        ];
      }],
      [/FROM customer WHERE segments\.date DURING LAST_30_DAYS/, [
        { metrics: { cost_micros: 900_000_000 } },
      ]],
    ]);

    const res = await buildImpactLookups(
      customer,
      [
        { entity: 'asset', operation: 'update', resource: { resource_name: assetCampaignLevel, name: 'Logo' } },
        { entity: 'asset', operation: 'update', resource: { resource_name: assetAccountLevel, name: 'Global Sitelink' } },
      ],
      { customerId: '1234567890' }
    );

    assert.equal(res.perOperation[0].shared_impact.affected_campaign_count, 3);
    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 60);
    assert.equal(res.perOperation[1].shared_impact.account_level, true);
    assert.equal(res.perOperation[1].shared_impact.affected_campaign_count, 4);
    assert.equal(res.perOperation[1].trailing_30d_spend.amount, 900);
    // Account-level asset subsumes campaign-level asset in proposal total: 900 EUR (NOT 960!)
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 900);
  });

  test('#10 conversion_action is explicitly labeled as account-wide upper bound; account ops stay exact account scope', async () => {
    const { customer, queries } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign WHERE campaign\.status != 'REMOVED'/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'C1', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'C2', status: 'PAUSED' } },
      ]],
      [/FROM customer WHERE segments\.date DURING LAST_30_DAYS/, [
        { metrics: { cost_micros: 12_345_670_000 } },
      ]],
    ]);

    const ops = [
      { entity: 'conversion_action', operation: 'update', resource: { resource_name: 'customers/1234567890/conversionActions/12', primary_for_goal: false } },
      { entity: 'customer_negative_criterion', operation: 'create', resource: { placement: { url: 'bad.example' } } },
    ];

    const res = await buildImpactLookups(customer, ops, { customerId: '1234567890' });

    const accountSpendQuery = queries.find(q => q.includes('FROM customer WHERE segments.date DURING LAST_30_DAYS'));
    assert.ok(accountSpendQuery);
    assert.equal(/status/i.test(accountSpendQuery), false);

    assert.equal(res.perOperation[0].shared_impact.scope, 'conversion_action');
    assert.equal(res.perOperation[0].shared_impact.is_upper_bound, true);
    assert.match(res.perOperation[0].shared_impact.note, /upper bound/i);
    assert.equal(res.perOperation[0].shared_impact.affected_campaign_count, 2);
    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 12345.67);
    assert.equal(res.perOperation[0].trailing_30d_spend.scope, 'account_upper_bound');
    assert.equal(res.perOperation[0].trailing_30d_spend.is_upper_bound, true);

    assert.equal(res.perOperation[1].shared_impact.scope, 'account');
    assert.equal(res.perOperation[1].trailing_30d_spend.scope, 'account');
    assert.equal(res.impactSummary.trailing_30d_spend.entities.length, 1);
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 12345.67);
  });

  test('#8 shared asset_set queries campaign_asset_set, ad_group_asset_set, AND customer_asset_set (and degrades when incomplete)', async () => {
    const setAdGroup = 'customers/1234567890/assetSets/301';
    const setCustomer = 'customers/1234567890/assetSets/302';

    const { customer } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign_asset_set/, []],
      [/FROM ad_group_asset_set/, [
        { ad_group_asset_set: { asset_set: setAdGroup, status: 'ENABLED' }, campaign: { resource_name: 'customers/1234567890/campaigns/8', id: 8, name: 'Local Store', status: 'ENABLED' } },
      ]],
      [/FROM customer_asset_set/, [
        { customer_asset_set: { asset_set: setCustomer, status: 'ENABLED' } },
      ]],
      [/FROM campaign WHERE campaign\.status != 'REMOVED'/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/8', id: 8, name: 'Local Store', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/9', id: 9, name: 'Brand', status: 'ENABLED' } },
      ]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/8' }, metrics: { cost_micros: 45_000_000 } },
      ]],
      [/FROM customer WHERE segments\.date DURING LAST_30_DAYS/, [
        { metrics: { cost_micros: 500_000_000 } },
      ]],
    ]);

    const res = await buildImpactLookups(
      customer,
      [
        { entity: 'asset_set_asset', operation: 'create', resource: { asset_set: setAdGroup, asset: 'customers/1234567890/assets/1' } },
        { entity: 'asset_set_asset', operation: 'remove', resource: 'customers/1234567890/assetSetAssets/302~2' },
      ],
      { customerId: '1234567890' }
    );

    assert.equal(res.perOperation[0].shared_impact.scope, 'shared_asset_set');
    assert.equal(res.perOperation[0].shared_impact.affected_campaign_count, 1);
    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 45);

    assert.equal(res.perOperation[1].shared_impact.scope, 'shared_asset_set');
    assert.equal(res.perOperation[1].shared_impact.account_level, true);
    assert.equal(res.perOperation[1].shared_impact.affected_campaign_count, 2);
    assert.equal(res.perOperation[1].trailing_30d_spend.amount, 500);
    // Customer-level asset_set subsumes ad_group-level asset_set in total: 500 (not 545!)
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 500);

    // If ad_group_asset_set query fails for a non-customer asset set, must degrade to not_available (never confident $0)
    const { customer: failingCust } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign_asset_set/, []],
      [/FROM ad_group_asset_set/, () => { throw new Error('RPC unavailable'); }],
      [/FROM customer_asset_set/, []],
    ]);
    const resFail = await buildImpactLookups(
      failingCust,
      [{ entity: 'asset_set', operation: 'update', resource: { resource_name: setAdGroup, name: 'Renamed' } }],
      { customerId: '1234567890' }
    );
    assert.equal(resFail.perOperation[0].shared_impact.status, 'not_available');
    assert.equal(resFail.perOperation[0].trailing_30d_spend.status, 'not_available');
  });
});

describe('#7 Non-overlapping union spend totals and #11 missing before-state safety', () => {
  test('#7 account scope subsumes campaign scope ($1000 account + $200 campaign => $1000, not $1200)', async () => {
    const campRn = 'customers/1234567890/campaigns/1';
    const { customer } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign WHERE campaign\.status != 'REMOVED'/, [
        { campaign: { resource_name: campRn, id: 1, name: 'Camp 1', status: 'ENABLED' } },
      ]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: campRn, name: 'Camp 1' }, metrics: { cost_micros: 200_000_000 } },
      ]],
      [/FROM customer WHERE segments\.date DURING LAST_30_DAYS/, [
        { metrics: { cost_micros: 1_000_000_000 } },
      ]],
    ]);

    const res = await buildImpactLookups(
      customer,
      [
        { entity: 'customer', operation: 'update', resource: { resource_name: 'customers/1234567890', auto_tagging_enabled: true } },
        { entity: 'campaign', operation: 'update', resource: { resource_name: campRn, status: 'PAUSED' } },
      ],
      { customerId: '1234567890' }
    );

    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 1000);
    assert.equal(res.perOperation[1].trailing_30d_spend.amount, 200);
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 1000);
  });

  test('#7 shared budget + included campaign + child ad_group union cleanly without double-counting', async () => {
    const budgetRn = 'customers/1234567890/campaignBudgets/99';
    const c1 = 'customers/1234567890/campaigns/1';
    const c2 = 'customers/1234567890/campaigns/2';
    const ag1 = 'customers/1234567890/adGroups/10';

    const { customer } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/campaign\.campaign_budget IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: c1, campaign_budget: budgetRn }, metrics: { cost_micros: 100_000_000 } },
        { campaign: { resource_name: c2, campaign_budget: budgetRn }, metrics: { cost_micros: 50_000_000 } },
      ]],
      [/campaign\.campaign_budget IN/, [
        { campaign: { resource_name: c1, id: 1, name: 'C1', status: 'ENABLED', campaign_budget: budgetRn } },
        { campaign: { resource_name: c2, id: 2, name: 'C2', status: 'ENABLED', campaign_budget: budgetRn } },
      ]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: c1, name: 'C1' }, metrics: { cost_micros: 100_000_000 } },
      ]],
      [/FROM ad_group WHERE/, [
        { ad_group: { resource_name: ag1, name: 'AG1' }, campaign: { resource_name: c1 }, metrics: { cost_micros: 40_000_000 } },
      ]],
    ]);

    const res = await buildImpactLookups(
      customer,
      [
        { entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 50_000_000 } },
        { entity: 'campaign', operation: 'update', resource: { resource_name: c1, status: 'PAUSED' } },
        { entity: 'ad_group', operation: 'update', resource: { resource_name: ag1, status: 'PAUSED' } },
      ],
      { customerId: '1234567890' }
    );

    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 150);
    assert.equal(res.perOperation[1].trailing_30d_spend.amount, 100);
    assert.equal(res.perOperation[2].trailing_30d_spend.amount, 40);
    // Exact union {c1 ($100), c2 ($50)} = $150 (NOT $150 + $100 + $40 = $290!)
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 150);
  });

  test('#7 omits combined total when overlapping leaf dimensions (keyword + ad in same ad group) cannot be summed', async () => {
    const agRn = 'customers/1234567890/adGroups/20';
    const kwRn = 'customers/1234567890/adGroupCriteria/20~1001';
    const agaRn = 'customers/1234567890/adGroupAds/20~3001';

    const { customer } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM keyword_view/, [
        { ad_group_criterion: { resource_name: kwRn, keyword: { text: 'shoes' } }, ad_group: { resource_name: agRn }, campaign: { resource_name: 'customers/1234567890/campaigns/1' }, metrics: { cost_micros: 30_000_000 } },
      ]],
      [/FROM ad_group_ad WHERE/, [
        { ad_group_ad: { resource_name: agaRn }, ad_group: { resource_name: agRn }, campaign: { resource_name: 'customers/1234567890/campaigns/1' }, metrics: { cost_micros: 40_000_000 } },
      ]],
    ]);

    const res = await buildImpactLookups(
      customer,
      [
        { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: kwRn, cpc_bid_micros: 2000000 } },
        { entity: 'ad_group_ad', operation: 'update', resource: { resource_name: agaRn, status: 'PAUSED' } },
      ],
      {
        customerId: '1234567890',
        beforeRecords: new Map([[kwRn, { type: 'KEYWORD', negative: false, ad_group: agRn }]]),
      }
    );

    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 30);
    assert.equal(res.perOperation[1].trailing_30d_spend.amount, 40);
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, undefined);
    assert.equal(res.impactSummary.trailing_30d_spend.total_cost_micros, undefined);
    assert.match(res.impactSummary.trailing_30d_spend.total_omitted_reason, /overlapping/i);
  });

  test('#11 missing before-state on ad_group_criterion returns not_available without querying keyword_view or guessing $0', async () => {
    const critRn = 'customers/1234567890/adGroupCriteria/20~9999';
    const { customer, queries } = createQueryMock([]); // Must make ZERO queries!

    const res = await buildImpactLookups(
      customer,
      [{ entity: 'ad_group_criterion', operation: 'remove', resource: critRn }],
      { customerId: '1234567890', beforeRecords: new Map() }
    );

    assert.equal(queries.length, 0);
    assert.equal(res.perOperation[0].trailing_30d_spend.status, 'not_available');
    assert.equal(res.impactSummary.trailing_30d_spend.status, 'not_available');
  });
});

describe('Trailing 30-day spend direct entities, capping, and roll-up', () => {
  test('caps per-entity detail and sums remaining entities into other_entities', async () => {
    const ops = [];
    const spendRows = [];
    for (let i = 1; i <= 15; i++) {
      const rn = `customers/1234567890/campaigns/${i}`;
      ops.push({ entity: 'campaign', operation: 'update', resource: { resource_name: rn, status: 'PAUSED' } });
      spendRows.push({
        campaign: { resource_name: rn, name: `Campaign ${i}` },
        metrics: { cost_micros: i * 10_000_000 },
      });
    }

    const { customer, queries } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, spendRows],
    ]);

    const res = await buildImpactLookups(customer, ops, {
      customerId: '1234567890',
      maxSpendEntitiesDetail: MAX_SPEND_ENTITIES_DETAIL,
    });

    const spendQuery = queries.find(q => q.includes('LAST_30_DAYS'));
    assert.equal(/status/i.test(spendQuery), false);

    const summary = res.impactSummary.trailing_30d_spend;
    assert.equal(summary.status, 'available');
    assert.equal(summary.currency, 'USD');
    assert.equal(summary.total_amount, 1200);
    assert.equal(summary.total_cost_micros, 1_200_000_000);
    assert.equal(summary.entities.length, 10);
    assert.equal(summary.entities[0].amount, 150);
    assert.equal(summary.entities[0].name, 'Campaign 15');
    assert.equal(summary.entities[9].amount, 60);
    assert.deepEqual(summary.other_entities, {
      count: 5,
      amount: 150,
      cost_micros: 150_000_000,
    });
  });

  test('supports direct spend for ad_group, ad_group_ad, ad, keyword, listing_group, negative ad_group_criterion, and asset_group', async () => {
    const c1 = 'customers/1234567890/campaigns/1';
    const kwRn = 'customers/1234567890/adGroupCriteria/20~1001';
    const lgRn = 'customers/1234567890/adGroupCriteria/20~1002';
    const negRn = 'customers/1234567890/adGroupCriteria/20~1003';
    const ageRn = 'customers/1234567890/adGroupCriteria/20~1004';
    const agRn = 'customers/1234567890/adGroups/20';
    const agaRn = 'customers/1234567890/adGroupAds/20~3001';
    const adRn = 'customers/1234567890/ads/3001';
    const asgRn = 'customers/1234567890/assetGroups/40';

    const { customer, queries } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM ad_group WHERE/, [{ ad_group: { resource_name: agRn, name: 'AG 20' }, campaign: { resource_name: c1 }, metrics: { cost_micros: 100_000_000 } }]],
      [/FROM ad_group_ad WHERE ad_group_ad\.resource_name/, [{ ad_group_ad: { resource_name: agaRn }, ad_group: { resource_name: agRn }, campaign: { resource_name: c1 }, metrics: { cost_micros: 40_000_000 } }]],
      [/FROM ad_group_ad WHERE ad_group_ad\.ad\.resource_name/, [{ ad_group_ad: { ad: { resource_name: adRn } }, ad_group: { resource_name: agRn }, campaign: { resource_name: c1 }, metrics: { cost_micros: 45_000_000 } }]],
      [/FROM keyword_view/, [{ ad_group_criterion: { resource_name: kwRn, keyword: { text: 'running shoes' } }, ad_group: { resource_name: agRn }, campaign: { resource_name: c1 }, metrics: { cost_micros: 12_500_000 } }]],
      [/FROM product_group_view/, [{ ad_group_criterion: { resource_name: lgRn }, ad_group: { resource_name: agRn }, campaign: { resource_name: c1 }, metrics: { cost_micros: 18_000_000 } }]],
      [/FROM asset_group WHERE/, [{ asset_group: { resource_name: asgRn, name: 'PMax Group' }, campaign: { resource_name: 'customers/1234567890/campaigns/2' }, metrics: { cost_micros: 75_000_000 } }]],
    ]);

    const beforeRecords = new Map([
      [kwRn, { type: 'KEYWORD', negative: false, ad_group: agRn }],
      [lgRn, { type: 'LISTING_GROUP', negative: false, ad_group: agRn }],
      [negRn, { type: 'KEYWORD', negative: true, ad_group: agRn }],
      [ageRn, { type: 'AGE_RANGE', negative: false, ad_group: agRn }],
    ]);

    const ops = [
      { entity: 'ad_group', operation: 'update', resource: { resource_name: agRn, status: 'PAUSED' } },
      { entity: 'ad_group_ad', operation: 'update', resource: { resource_name: agaRn, status: 'PAUSED' } },
      { entity: 'ad', operation: 'update', resource: { resource_name: adRn, final_urls: ['https://example.com'] } },
      { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: kwRn, cpc_bid_micros: 2000000 } },
      { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: lgRn, cpc_bid_micros: 1500000 } },
      { entity: 'ad_group_criterion', operation: 'remove', resource: negRn },
      { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: ageRn, bid_modifier: 1.1 } },
      { entity: 'asset_group', operation: 'update', resource: { resource_name: asgRn, status: 'PAUSED' } },
    ];

    const res = await buildImpactLookups(customer, ops, { customerId: '1234567890', beforeRecords });

    for (const q of queries.filter(x => x.includes('LAST_30_DAYS'))) {
      assert.equal(/status/i.test(q), false, `Unexpected status filter in spend query: ${q}`);
    }

    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 100);
    assert.equal(res.perOperation[1].trailing_30d_spend.amount, 40);
    assert.equal(res.perOperation[2].trailing_30d_spend.amount, 45);
    assert.equal(res.perOperation[3].trailing_30d_spend.amount, 12.5);
    assert.equal(res.perOperation[4].trailing_30d_spend.amount, 18);
    assert.equal(res.perOperation[5].trailing_30d_spend.amount, 100);
    assert.equal(res.perOperation[5].trailing_30d_spend.scope, 'ad_group');
    assert.equal(res.perOperation[6].trailing_30d_spend.status, 'not_available');
    assert.equal(res.perOperation[7].trailing_30d_spend.amount, 75);
    assert.equal(res.impactSummary.trailing_30d_spend.status, 'partial');
  });
});

describe('Graceful degradation and propose_changes integration', () => {
  test('lookup failures degrade to "not_available" without failing propose_changes or breaking apply_changes token', async () => {
    const budgetRn = 'customers/1234567890/campaignBudgets/99';
    const { customer } = createQueryMock([
      [/FROM campaign_budget/, [{ campaign_budget: { resource_name: budgetRn, name: 'Main Budget', amount_micros: 50_000_000, status: 'ENABLED' } }]],
      [/customer\.currency_code/, () => { throw new Error('Transient RPC failure with ya29.secret_token'); }],
      [/campaign\.campaign_budget IN/, () => { throw new Error('Timeout reading campaigns'); }],
    ]);

    const deps = {
      ...createMockRoutingDeps(customer, { loginCustomerId: '1111111111', source: 'preferred_env' }),
      signingKey: 'phase5-test-key',
      nowMs: 1_700_000_000_000,
    };
    const ops = [
      { entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 80_000_000 } },
    ];

    const prop = await proposeChanges({ customer_id: '1234567890', operations: ops }, deps);
    assert.equal(prop.isError, undefined);
    assert.equal(prop.structuredContent.status, 'PROPOSED');
    assert.ok(prop.structuredContent.token.startsWith('v1.'));

    assert.deepEqual(JSON.parse(prop.content[0].text), prop.structuredContent);
    for (const reqField of PROPOSE_CHANGES_OUTPUT_SCHEMA.required) {
      assert.ok(reqField in prop.structuredContent, `Missing required field: ${reqField}`);
    }

    assert.deepEqual(prop.structuredContent.operations[0].shared_impact, {
      status: 'not_available',
      scope: 'shared_budget',
      reason: 'not available',
    });
    assert.deepEqual(prop.structuredContent.operations[0].trailing_30d_spend, {
      status: 'not_available',
      reason: 'not available',
    });
    assert.equal(prop.structuredContent.impact_summary.trailing_30d_spend.status, 'not_available');
    assert.equal(prop.structuredContent.impact_summary.trailing_30d_spend.reason, 'not available');

    assert.ok(prop.structuredContent.warnings.length >= 2);
    assert.equal(prop.content[0].text.includes('ya29.secret_token'), false);

    const applied = await applyChanges(
      { customer_id: '1234567890', operations: ops, token: prop.structuredContent.token },
      { ...deps, nowMs: 1_700_000_005_000 }
    );
    assert.equal(applied.isError, undefined);
    const applyBody = JSON.parse(applied.content[0].text);
    assert.equal(applyBody.success, true);
    assert.equal(applyBody.data[0].id, '99');
  });

  test('propose_changes returns full Phase 5 shared_impact, trailing_30d_spend, and summary spend phrase end-to-end', async () => {
    const budgetRn = 'customers/1234567890/campaignBudgets/99';
    const { customer } = createQueryMock([
      [/FROM campaign_budget/, [{ campaign_budget: { resource_name: budgetRn, name: 'Shared Q4', amount_micros: 50_000_000, status: 'ENABLED' } }]],
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/campaign\.campaign_budget IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/1', campaign_budget: budgetRn }, metrics: { cost_micros: 1_200_000_000 } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/2', campaign_budget: budgetRn }, metrics: { cost_micros: 300_500_000 } },
      ]],
      [/campaign\.campaign_budget IN/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'Search Core', status: 'ENABLED', campaign_budget: budgetRn } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'Search Brand', status: 'PAUSED', campaign_budget: budgetRn } },
      ]],
    ]);

    const deps = {
      ...createMockRoutingDeps(customer, { loginCustomerId: '1111111111', source: 'hierarchy' }),
      signingKey: 'phase5-e2e',
      nowMs: 1_700_000_000_000,
    };

    const prop = await proposeChanges(
      {
        customer_id: '1234567890',
        operations: [{ entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 75_000_000 } }],
      },
      deps
    );

    assert.equal(prop.isError, undefined);
    const sc = prop.structuredContent;
    assert.match(sc.summary, /30d spend: 1500\.5 USD/);
    assert.equal(sc.operations[0].diff_status, 'known');
    assert.equal(sc.operations[0].shared_impact.affected_campaign_count, 2);
    assert.equal(sc.operations[0].trailing_30d_spend.amount, 1500.5);
    assert.equal(sc.operations[0].trailing_30d_spend.currency, 'USD');
    assert.equal(sc.impact_summary.trailing_30d_spend.status, 'available');
    assert.equal(sc.impact_summary.trailing_30d_spend.total_amount, 1500.5);
  });

  test('partial spend query failure preserves successful entities and marks summary "partial"', async () => {
    const campRn = 'customers/1234567890/campaigns/1';
    const agRn = 'customers/1234567890/adGroups/2';

    const { customer } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, [
        { campaign: { resource_name: campRn, name: 'Camp 1' }, metrics: { cost_micros: 500_000_000 } },
      ]],
      [/FROM ad_group WHERE ad_group\.resource_name IN.*LAST_30_DAYS/, () => {
        throw new Error('Ad group metrics unavailable');
      }],
    ]);

    const res = await buildImpactLookups(
      customer,
      [
        { entity: 'campaign', operation: 'update', resource: { resource_name: campRn, status: 'PAUSED' } },
        { entity: 'ad_group', operation: 'update', resource: { resource_name: agRn, status: 'PAUSED' } },
      ],
      { customerId: '1234567890' }
    );

    assert.equal(res.perOperation[0].trailing_30d_spend.status, 'available');
    assert.equal(res.perOperation[0].trailing_30d_spend.amount, 500);
    assert.equal(res.perOperation[1].trailing_30d_spend.status, 'not_available');
    assert.equal(res.impactSummary.trailing_30d_spend.status, 'partial');
    assert.equal(res.impactSummary.trailing_30d_spend.total_amount, 500);
    assert.equal(res.warnings.length, 1);
  });

  test('exports expected detail cap constants', () => {
    assert.equal(MAX_SHARED_CAMPAIGNS_DETAIL, 10);
    assert.equal(MAX_SPEND_ENTITIES_DETAIL, 10);
  });

  test('label and *_label operations report trailing_30d_spend as not_applicable with zero spend queries', async () => {
    const { customer, queries } = createQueryMock([]); // Must make ZERO queries!
    const ops = [
      { entity: 'label', operation: 'create', resource: { name: 'Q4 Promo' } },
      { entity: 'label', operation: 'update', resource: { resource_name: 'customers/1234567890/labels/1', name: 'Q4 Updated' } },
      { entity: 'label', operation: 'remove', resource: 'customers/1234567890/labels/2' },
      { entity: 'campaign_label', operation: 'create', resource: { campaign: 'customers/1234567890/campaigns/1', label: 'customers/1234567890/labels/1' } },
      { entity: 'customer_label', operation: 'remove', resource: 'customers/1234567890/customerLabels/1' },
    ];

    const res = await buildImpactLookups(customer, ops, { customerId: '1234567890' });
    assert.equal(queries.length, 0);
    assert.equal(res.impactSummary.trailing_30d_spend.status, 'not_applicable');
    for (const opOut of res.perOperation) {
      assert.equal(opOut.trailing_30d_spend.status, 'not_applicable');
      assert.match(opOut.trailing_30d_spend.reason, /metadata/i);
    }
  });

  test('0-spend campaign placeholder in one coverage does not overwrite real spend from another coverage, and ad_group subsumes its standalone ad', async () => {
    const budgetRn = 'customers/1234567890/campaignBudgets/77';
    const camp1Rn = 'customers/1234567890/campaigns/11';
    const camp2Rn = 'customers/1234567890/campaigns/22';
    const agRn = 'customers/1234567890/adGroups/33';
    const adRn = 'customers/1234567890/ads/44';

    // Case 1: budget links [camp1, camp2] where budget spend query only returns camp1 ($100),
    // while direct campaign spend query returns camp2 ($50). Combined total must be $150, not $100.
    const { customer: cust1 } = createQueryMock([
      [/SELECT customer\.currency_code FROM customer/, () => [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign WHERE campaign\.campaign_budget IN.*(?!LAST_30_DAYS)/, (q) => {
        if (q.includes('LAST_30_DAYS')) {
          return [{ campaign: { resource_name: camp1Rn, name: 'C1', campaign_budget: budgetRn }, metrics: { cost_micros: 100_000_000 } }];
        }
        return [
          { campaign: { resource_name: camp1Rn, id: '11', name: 'C1', status: 'ENABLED', campaign_budget: budgetRn } },
          { campaign: { resource_name: camp2Rn, id: '22', name: 'C2', status: 'ENABLED', campaign_budget: budgetRn } },
        ];
      }],
      [/FROM campaign WHERE campaign\.resource_name IN.*LAST_30_DAYS/, () => [
        { campaign: { resource_name: camp2Rn, id: '22', name: 'C2' }, metrics: { cost_micros: 50_000_000 } },
      ]],
    ]);

    const res1 = await buildImpactLookups(
      cust1,
      [
        { entity: 'campaign_budget', operation: 'update', resource: { resource_name: budgetRn, amount_micros: 50_000_000 } },
        { entity: 'campaign', operation: 'update', resource: { resource_name: camp2Rn, status: 'PAUSED' } },
      ],
      { customerId: '1234567890' }
    );
    assert.equal(res1.impactSummary.trailing_30d_spend.total_amount, 150);

    // Case 2: updating ad_group + standalone ad inside that ad_group cleanly subsumes the ad spend
    const { customer: cust2 } = createQueryMock([
      [/SELECT customer\.currency_code FROM customer/, () => [{ customer: { currency_code: 'USD' } }]],
      [/FROM ad_group WHERE ad_group\.resource_name IN.*LAST_30_DAYS/, () => [
        { ad_group: { resource_name: agRn, name: 'AG1' }, campaign: { resource_name: camp1Rn }, metrics: { cost_micros: 80_000_000 } },
      ]],
      [/FROM ad_group_ad WHERE ad_group_ad\.ad\.resource_name IN.*LAST_30_DAYS/, () => [
        { ad_group_ad: { ad: { resource_name: adRn } }, ad_group: { resource_name: agRn }, campaign: { resource_name: camp1Rn }, metrics: { cost_micros: 30_000_000 } },
      ]],
    ]);

    const res2 = await buildImpactLookups(
      cust2,
      [
        { entity: 'ad_group', operation: 'update', resource: { resource_name: agRn, status: 'PAUSED' } },
        { entity: 'ad', operation: 'update', resource: { resource_name: adRn, final_urls: ['https://example.com'] } },
      ],
      { customerId: '1234567890' }
    );
    assert.equal(res2.impactSummary.trailing_30d_spend.total_amount, 80);
    assert.equal(res2.impactSummary.trailing_30d_spend.total_omitted_reason, undefined);
  });

  test('shared negative list linked at account level via customer_negative_criterion reports account upper bound (and degrades to not_available on query failure)', async () => {
    const negKwListRn = 'customers/1234567890/sharedSets/601';
    const placementListRn = 'customers/1234567890/sharedSets/602';

    // 1. Account-level negative keyword list & placement list with zero campaign_shared_set rows
    const { customer: custAccount } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign_shared_set/, []],
      [/FROM customer_negative_criterion/, [
        {
          customer_negative_criterion: {
            type: 'NEGATIVE_KEYWORD_LIST',
            negative_keyword_list: { shared_set: negKwListRn },
          },
        },
        {
          customer_negative_criterion: {
            type: 'PLACEMENT_LIST',
            placement_list: { shared_set: placementListRn },
          },
        },
      ]],
      [/FROM campaign WHERE campaign\.status != 'REMOVED'/, [
        { campaign: { resource_name: 'customers/1234567890/campaigns/1', id: 1, name: 'Search', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/2', id: 2, name: 'Shopping', status: 'ENABLED' } },
        { campaign: { resource_name: 'customers/1234567890/campaigns/3', id: 3, name: 'Display', status: 'PAUSED' } },
      ]],
      [/FROM customer WHERE segments\.date DURING LAST_30_DAYS/, [
        { metrics: { cost_micros: 450_000_000 } },
      ]],
    ]);

    const resAccount = await buildImpactLookups(
      custAccount,
      [
        { entity: 'shared_criterion', operation: 'create', resource: { shared_set: negKwListRn, keyword: { text: 'free', match_type: 'BROAD' } } },
        { entity: 'shared_criterion', operation: 'create', resource: { shared_set: placementListRn, placement: { url: 'spam.example' } } },
      ],
      { customerId: '1234567890' }
    );

    for (const opOut of resAccount.perOperation) {
      assert.equal(opOut.shared_impact.status, 'available');
      assert.equal(opOut.shared_impact.scope, 'shared_negative_list');
      assert.equal(opOut.shared_impact.account_level, true);
      assert.equal(opOut.shared_impact.is_upper_bound, true);
      assert.equal(opOut.shared_impact.affected_campaign_count, 3);
      assert.equal(opOut.trailing_30d_spend.status, 'available');
      assert.equal(opOut.trailing_30d_spend.amount, 450);
      assert.equal(opOut.trailing_30d_spend.scope, 'account_upper_bound');
      assert.equal(opOut.trailing_30d_spend.is_upper_bound, true);
    }
    assert.equal(resAccount.impactSummary.trailing_30d_spend.total_amount, 450);

    // 2. When customer_negative_criterion fails and campaign_shared_set is empty, MUST degrade to not_available (never 0 campaigns / $0 spend)
    const { customer: custFail } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM campaign_shared_set/, []],
      [/FROM customer_negative_criterion/, () => { throw new Error('CNC query failed'); }],
    ]);

    const resFail = await buildImpactLookups(
      custFail,
      [{ entity: 'shared_set', operation: 'update', resource: { resource_name: negKwListRn, name: 'Renamed' } }],
      { customerId: '1234567890' }
    );
    assert.equal(resFail.perOperation[0].shared_impact.status, 'not_available');
    assert.equal(resFail.perOperation[0].trailing_30d_spend.status, 'not_available');
  });

  test('Shopping listing-group spend resolves subtree subsumption, sums disjoint UNITs, and omits unresolvable subdivision overlap', async () => {
    const campRn = 'customers/1234567890/campaigns/1';
    const agRn = 'customers/1234567890/adGroups/10';
    const subRoot = 'customers/1234567890/adGroupCriteria/10~100';
    const subMid = 'customers/1234567890/adGroupCriteria/10~101';
    const unitA = 'customers/1234567890/adGroupCriteria/10~201';
    const unitB = 'customers/1234567890/adGroupCriteria/10~202';
    const subOutside = 'customers/1234567890/adGroupCriteria/10~999';

    // Case 1: Complete subtree removal (subRoot -> subMid -> unitA, and subRoot -> unitB) -> exact $100 (no double-count)
    const { customer: custSubtree } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM product_group_view/, [
        {
          ad_group_criterion: { resource_name: subRoot, listing_group: { type: 'SUBDIVISION' } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 100_000_000 },
        },
        {
          ad_group_criterion: { resource_name: subMid, listing_group: { type: 'SUBDIVISION', parent_ad_group_criterion: subRoot } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 60_000_000 },
        },
        {
          ad_group_criterion: { resource_name: unitA, listing_group: { type: 'UNIT', parent_ad_group_criterion: subMid } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 60_000_000 },
        },
        {
          ad_group_criterion: { resource_name: unitB, listing_group: { type: 'UNIT', parent_ad_group_criterion: subRoot } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 40_000_000 },
        },
      ]],
    ]);
    const beforeSubtree = new Map([
      [subRoot, { type: 'LISTING_GROUP', negative: false, ad_group: agRn, listing_group: { type: 'SUBDIVISION' } }],
      [subMid, { type: 'LISTING_GROUP', negative: false, ad_group: agRn, listing_group: { type: 'SUBDIVISION', parent_ad_group_criterion: subRoot } }],
      [unitA, { type: 'LISTING_GROUP', negative: false, ad_group: agRn, listing_group: { type: 'UNIT', parent_ad_group_criterion: subMid } }],
      [unitB, { type: 'LISTING_GROUP', negative: false, ad_group: agRn, listing_group: { type: 'UNIT', parent_ad_group_criterion: subRoot } }],
    ]);

    const resSubtree = await buildImpactLookups(
      custSubtree,
      [
        { entity: 'ad_group_criterion', operation: 'remove', resource: subRoot },
        { entity: 'ad_group_criterion', operation: 'remove', resource: subMid },
        { entity: 'ad_group_criterion', operation: 'remove', resource: unitA },
        { entity: 'ad_group_criterion', operation: 'remove', resource: unitB },
      ],
      { customerId: '1234567890', beforeRecords: beforeSubtree }
    );
    assert.equal(resSubtree.impactSummary.trailing_30d_spend.total_amount, 100);
    assert.equal(resSubtree.impactSummary.trailing_30d_spend.total_omitted_reason, undefined);

    // Case 2: Disjoint UNIT-only listing groups -> exact sum ($60 + $40 = $100)
    const { customer: custUnits } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM product_group_view/, [
        {
          ad_group_criterion: { resource_name: unitA, listing_group: { type: 'UNIT', parent_ad_group_criterion: subMid } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 60_000_000 },
        },
        {
          ad_group_criterion: { resource_name: unitB, listing_group: { type: 'UNIT', parent_ad_group_criterion: subRoot } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 40_000_000 },
        },
      ]],
    ]);
    const resUnits = await buildImpactLookups(
      custUnits,
      [
        { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: unitA, cpc_bid_micros: 1_500_000 } },
        { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: unitB, cpc_bid_micros: 2_000_000 } },
      ],
      { customerId: '1234567890', beforeRecords: beforeSubtree }
    );
    assert.equal(resUnits.impactSummary.trailing_30d_spend.total_amount, 100);

    // Case 3: Grandparent SUBDIVISION + grandchild UNIT whose intermediate subdivision is NOT in the batch -> omit combined total!
    const { customer: custOverlap } = createQueryMock([
      [/customer\.currency_code/, [{ customer: { currency_code: 'USD' } }]],
      [/FROM product_group_view/, [
        {
          ad_group_criterion: { resource_name: subRoot, listing_group: { type: 'SUBDIVISION' } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 100_000_000 },
        },
        {
          ad_group_criterion: { resource_name: unitA, listing_group: { type: 'UNIT', parent_ad_group_criterion: subOutside } },
          ad_group: { resource_name: agRn },
          campaign: { resource_name: campRn },
          metrics: { cost_micros: 30_000_000 },
        },
      ]],
    ]);
    const beforeOverlap = new Map([
      [subRoot, { type: 'LISTING_GROUP', negative: false, ad_group: agRn, listing_group: { type: 'SUBDIVISION' } }],
      [unitA, { type: 'LISTING_GROUP', negative: false, ad_group: agRn, listing_group: { type: 'UNIT', parent_ad_group_criterion: subOutside } }],
    ]);
    const resOverlap = await buildImpactLookups(
      custOverlap,
      [
        { entity: 'ad_group_criterion', operation: 'remove', resource: subRoot },
        { entity: 'ad_group_criterion', operation: 'update', resource: { resource_name: unitA, cpc_bid_micros: 1_000_000 } },
      ],
      { customerId: '1234567890', beforeRecords: beforeOverlap }
    );
    assert.equal(resOverlap.impactSummary.trailing_30d_spend.total_amount, undefined);
    assert.match(resOverlap.impactSummary.trailing_30d_spend.total_omitted_reason, /listing-group.*subdivision/i);
  });
});
