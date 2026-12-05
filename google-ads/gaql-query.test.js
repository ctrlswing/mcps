import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  runGaqlQuery,
  prepareGaqlQuery,
  flattenRow,
  MAX_QUERY_LIMIT,
} from './server/tools/gaql-query.js';

describe('prepareGaqlQuery', () => {
  test('appends LIMIT with +1 probe when query has no LIMIT', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign', 50);
    assert.equal(res.effectiveLimit, 50);
    assert.equal(res.fetchLimit, 51);
    assert.equal(res.finalQuery, 'SELECT campaign.id FROM campaign LIMIT 51');
  });

  test('inserts LIMIT before PARAMETERS clause', () => {
    const res = prepareGaqlQuery(
      'SELECT campaign.id FROM campaign PARAMETERS include_drafts=true',
      100
    );
    assert.equal(res.effectiveLimit, 100);
    assert.equal(res.fetchLimit, 101);
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 101 PARAMETERS include_drafts=true'
    );
  });

  test('honors inline LIMIT over params.limit and adds +1 probe', () => {
    const res = prepareGaqlQuery(
      'SELECT campaign.id FROM campaign LIMIT 25 PARAMETERS omit_unselected_resource_names=true',
      100
    );
    assert.equal(res.effectiveLimit, 25);
    assert.equal(res.fetchLimit, 26);
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 26 PARAMETERS omit_unselected_resource_names=true'
    );
  });

  test('caps inline LIMIT and fetchLimit at 10,000', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign LIMIT 50000', 100);
    assert.equal(res.effectiveLimit, MAX_QUERY_LIMIT);
    assert.equal(res.fetchLimit, MAX_QUERY_LIMIT);
    assert.equal(res.finalQuery, 'SELECT campaign.id FROM campaign LIMIT 10000');
  });

  test('never exceeds 10,000 when requestedLimit is 10,000', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign', 10000);
    assert.equal(res.effectiveLimit, 10000);
    assert.equal(res.fetchLimit, 10000);
    assert.equal(res.finalQuery, 'SELECT campaign.id FROM campaign LIMIT 10000');
  });

  test('ignores LIMIT and PARAMETERS inside quoted string literals', () => {
    const res = prepareGaqlQuery(
      "SELECT campaign.id FROM campaign WHERE campaign.name = 'LIMIT 5 PARAMETERS foo'",
      20
    );
    assert.equal(res.effectiveLimit, 20);
    assert.equal(res.fetchLimit, 21);
    assert.equal(
      res.finalQuery,
      "SELECT campaign.id FROM campaign WHERE campaign.name = 'LIMIT 5 PARAMETERS foo' LIMIT 21"
    );
  });

  test('strips trailing semicolon before inserting LIMIT', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign;', 10);
    assert.equal(res.finalQuery, 'SELECT campaign.id FROM campaign LIMIT 11');
  });

  test('rejects invalid limit values', () => {
    assert.throws(() => prepareGaqlQuery('SELECT campaign.id FROM campaign', 0), /Invalid limit/);
    assert.throws(() => prepareGaqlQuery('SELECT campaign.id FROM campaign LIMIT 0', 10), /Invalid inline LIMIT/);
  });
});

describe('flattenRow', () => {
  test('keeps raw Google values and drops converted micros duplicates', () => {
    const row = {
      campaign: { id: '123', name: 'Brand' },
      campaign_budget: { amount_micros: 50000000 },
      metrics: {
        cost_micros: 150000000,
        average_cpc: 300000,
        conversions_value: 2500,
      },
    };

    const flat = flattenRow(row);
    assert.equal(flat['metrics.cost_micros'], 150000000);
    assert.equal('metrics.cost' in flat, false);
    assert.equal(flat['campaign_budget.amount_micros'], 50000000);
    assert.equal('campaign_budget.amount' in flat, false);
    assert.equal(flat['metrics.average_cpc'], 300000);
    assert.equal(flat['metrics.conversions_value'], 2500);
  });
});

describe('runGaqlQuery', () => {
  test('allows queries containing REMOVED, update, create, or delete in clauses/identifiers', async () => {
    let executedQuery = null;
    const mockGetCustomerClient = () => ({
      query: async (q) => {
        executedQuery = q;
        return [{ campaign: { id: '1', status: 'ENABLED' } }];
      },
    });

    const res = await runGaqlQuery(
      {
        customer_id: '123-456-7890',
        query: "SELECT campaign.id, campaign.status FROM campaign WHERE campaign.status != 'REMOVED' AND campaign.name != 'create update delete'",
        limit: 10,
      },
      { getCustomerClient: mockGetCustomerClient }
    );

    assert.equal(res.isError, undefined);
    assert.ok(executedQuery.includes("campaign.status != 'REMOVED'"));
    assert.ok(executedQuery.endsWith('LIMIT 11'));

    // Output is compact JSON (no pretty-printing newlines)
    assert.equal(res.content[0].text.includes('\n'), false);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.success, true);
    assert.equal(parsed.metadata.customer_id, '1234567890');
    assert.equal(parsed.metadata.query_truncated, false);
  });

  test('rejects non-SELECT queries as isError tool result', async () => {
    const res = await runGaqlQuery({
      customer_id: '1234567890',
      query: 'UPDATE campaign SET status = "PAUSED"',
    });

    assert.equal(res.isError, true);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.success, false);
    assert.match(parsed.error.message, /must start with SELECT/i);
  });

  test('sets query_truncated=false when exact limit rows exist (no extra row returned)', async () => {
    const mockGetCustomerClient = () => ({
      query: async () => [
        { campaign: { id: '1' } },
        { campaign: { id: '2' } },
      ],
    });

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id FROM campaign',
        limit: 2,
      },
      { getCustomerClient: mockGetCustomerClient }
    );

    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.data.rows.length, 2);
    assert.equal(parsed.metadata.row_count, 2);
    assert.equal(parsed.metadata.limit_applied, 2);
    assert.equal(parsed.metadata.query_truncated, false);
  });

  test('sets query_truncated=true and trims probe row when limit+1 rows returned', async () => {
    const mockGetCustomerClient = () => ({
      query: async () => [
        { campaign: { id: '1' } },
        { campaign: { id: '2' } },
        { campaign: { id: '3' } },
      ],
    });

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id FROM campaign',
        limit: 2,
      },
      { getCustomerClient: mockGetCustomerClient }
    );

    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.data.rows.length, 2);
    assert.equal(parsed.metadata.row_count, 2);
    assert.equal(parsed.metadata.query_truncated, true);
  });

  test('reports accurate truncation at 10,000 cap without fetching 10,001', async () => {
    let executedQuery = null;
    const rows10k = Array.from({ length: 10000 }, (_, i) => ({ campaign: { id: String(i) } }));
    const mockGetCustomerClient = () => ({
      query: async (q) => {
        executedQuery = q;
        return rows10k;
      },
    });

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id FROM campaign',
        limit: 10000,
      },
      { getCustomerClient: mockGetCustomerClient }
    );

    assert.equal(executedQuery, 'SELECT campaign.id FROM campaign LIMIT 10000');
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.metadata.row_count, 10000);
    assert.equal(parsed.metadata.query_truncated, true);
  });
});
