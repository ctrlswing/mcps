import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  runGaqlQuery,
  queryRows,
  prepareGaqlQuery,
  flattenRow,
  getMaxQueryBytes,
  MAX_QUERY_LIMIT,
  DEFAULT_MAX_QUERY_BYTES,
} from './server/tools/gaql-query.js';
import { createMockRoutingDeps } from './test/fixtures.js';

const originalMaxBytesEnv = process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES;

afterEach(() => {
  if (originalMaxBytesEnv === undefined) {
    delete process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES;
  } else {
    process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES = originalMaxBytesEnv;
  }
});

describe('prepareGaqlQuery', () => {
  test('appends LIMIT with +1 probe and PARAMETERS omit_unselected_resource_names=true when query has no LIMIT', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign', 50);
    assert.equal(res.effectiveLimit, 50);
    assert.equal(res.fetchLimit, 51);
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 51 PARAMETERS omit_unselected_resource_names=true'
    );
  });

  test('inserts LIMIT before PARAMETERS clause and appends omit_unselected_resource_names=true', () => {
    const res = prepareGaqlQuery(
      'SELECT campaign.id FROM campaign PARAMETERS include_drafts=true',
      100
    );
    assert.equal(res.effectiveLimit, 100);
    assert.equal(res.fetchLimit, 101);
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 101 PARAMETERS include_drafts=true, omit_unselected_resource_names=true'
    );
  });

  test('respects explicit omit_unselected_resource_names=false in caller PARAMETERS clause', () => {
    const res = prepareGaqlQuery(
      'SELECT campaign.id FROM campaign PARAMETERS omit_unselected_resource_names=false',
      25
    );
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 26 PARAMETERS omit_unselected_resource_names=false'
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
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 10000 PARAMETERS omit_unselected_resource_names=true'
    );
  });

  test('never exceeds 10,000 when requestedLimit is 10,000', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign', 10000);
    assert.equal(res.effectiveLimit, 10000);
    assert.equal(res.fetchLimit, 10000);
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 10000 PARAMETERS omit_unselected_resource_names=true'
    );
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
      "SELECT campaign.id FROM campaign WHERE campaign.name = 'LIMIT 5 PARAMETERS foo' LIMIT 21 PARAMETERS omit_unselected_resource_names=true"
    );
  });

  test('strips trailing semicolon before inserting LIMIT', () => {
    const res = prepareGaqlQuery('SELECT campaign.id FROM campaign;', 10);
    assert.equal(
      res.finalQuery,
      'SELECT campaign.id FROM campaign LIMIT 11 PARAMETERS omit_unselected_resource_names=true'
    );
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

  test('decodes numeric Google Ads enum values (scalar, repeated, and nested array objects) back to enum names while leaving numeric metrics intact', () => {
    const row = {
      campaign: {
        id: 12345,
        status: 3, // PAUSED
        advertising_channel_type: 4, // SHOPPING
        primary_status_reasons: [1, 2], // UNKNOWN, CAMPAIGN_REMOVED
      },
      ad_group_ad: {
        status: 2, // ENABLED
        ad: {
          responsive_search_ad: {
            headlines: [{ text: 'Dishwasher Sale', pinned_field: 2 }], // HEADLINE_1
          },
        },
      },
      segments: {
        device: 2, // MOBILE
        product_condition: 3, // NEW
      },
      metrics: {
        clicks: 3,
        cost_micros: 4000000,
      },
    };

    const flat = flattenRow(row);
    assert.equal(flat['campaign.id'], 12345);
    assert.equal(flat['campaign.status'], 'PAUSED');
    assert.equal(flat['campaign.advertising_channel_type'], 'SHOPPING');
    assert.deepEqual(flat['campaign.primary_status_reasons'], ['UNKNOWN', 'CAMPAIGN_REMOVED']);
    assert.equal(flat['ad_group_ad.status'], 'ENABLED');
    assert.deepEqual(flat['ad_group_ad.ad.responsive_search_ad.headlines'], [
      { text: 'Dishwasher Sale', pinned_field: 'HEADLINE_1' },
    ]);
    assert.equal(flat['segments.device'], 'MOBILE');
    assert.equal(flat['segments.product_condition'], 'NEW');
    assert.equal(flat['metrics.clicks'], 3);
    assert.equal(flat['metrics.cost_micros'], 4000000);
  });
});

describe('getMaxQueryBytes', () => {
  test('defaults to 64 KB and respects GOOGLE_ADS_MCP_MAX_QUERY_BYTES env var', () => {
    delete process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES;
    assert.equal(getMaxQueryBytes(), DEFAULT_MAX_QUERY_BYTES);
    assert.equal(DEFAULT_MAX_QUERY_BYTES, 64 * 1024);

    process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES = '16384';
    assert.equal(getMaxQueryBytes(), 16384);

    process.env.GOOGLE_ADS_MCP_MAX_QUERY_BYTES = '500';
    assert.throws(() => getMaxQueryBytes(), /Invalid GOOGLE_ADS_MCP_MAX_QUERY_BYTES/);
  });
});

describe('runGaqlQuery', () => {
  test('batch reads retain raw values and explicit account routing without a chat byte limit', async () => {
    const requests = [];
    const query = 'SELECT campaign.name, campaign.status, metrics.cost_micros FROM campaign';
    const deps = {
      ...createMockRoutingDeps({ query: async () => [] }),
      maxResponseBytes: 1024,
      createCustomerClient(customer, manager) {
        requests.push([customer, manager]);
        return { query: async () => [
          { campaign: { name: 'x'.repeat(2048), status: 3 }, metrics: { cost_micros: 455000 } },
          { campaign: { name: 'excluded probe' } },
        ] };
      },
    };
    delete deps.resolveRouting;
    const params = { query, customer_id: '1234567890', login_customer_id: '2345678901', limit: 1 };
    const result = await queryRows(params, deps);
    assert.equal(result.truncated, true);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]['campaign.name'].length, 2048);
    assert.equal(result.rows[0]['campaign.status'], 'PAUSED');
    assert.equal(result.rows[0]['metrics.cost_micros'], 455000);
    assert.deepEqual(requests, [['1234567890', '2345678901']]);
    await assert.rejects(queryRows({ ...params, query: 'DELETE FROM campaign' }, deps), /SELECT/);
    assert.equal(requests.length, 1);
  });

  test('measures serialized UTF-8 including quotes, newlines, sparse rows and changes in digit count', async () => {
    const records = Array.from({ length: 200 }, (_, i) => ({
      campaign: { id: String(i), name: '東京 "🥑"\n'.repeat(i % 13), ...(i % 2 ? { status: 'PAUSED' } : {}) },
    }));
    for (const maxResponseBytes of [1024, 1025, 2048, 9998, 9999, 10000, 10001, 65536]) {
      const reply = await runGaqlQuery({
        customer_id: '1234567890', query: 'SELECT campaign.id, campaign.name, campaign.status FROM campaign', limit: 200,
      }, { ...createMockRoutingDeps({ query: async () => records }), maxResponseBytes });
      const text = reply.content[0].text;
      const { data, metadata } = JSON.parse(text);
      assert(Buffer.byteLength(text) <= maxResponseBytes);
      assert.equal(metadata.response_bytes, Buffer.byteLength(text));
      assert.equal(data.rows.length, metadata.row_count);
      assert.equal(metadata.query_truncated, data.rows.length < records.length);
      for (const [index, row] of data.rows.entries()) {
        assert.deepEqual(row, [String(index), records[index].campaign.name, index % 2 ? 'PAUSED' : null]);
      }
    }
  });

  test('allows queries containing REMOVED, update, create, or delete in clauses/identifiers', async () => {
    let executedQuery = null;
    const deps = createMockRoutingDeps({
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
      deps
    );

    assert.equal(res.isError, undefined);
    assert.ok(executedQuery.includes("campaign.status != 'REMOVED'"));
    assert.ok(executedQuery.endsWith('LIMIT 11 PARAMETERS omit_unselected_resource_names=true'));

    assert.equal(res.content[0].text.includes('\n'), false);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.success, true);
    assert.deepEqual(parsed.data.fields, ['campaign.id', 'campaign.status']);
    assert.deepEqual(parsed.data.rows, [['1', 'ENABLED']]);
    assert.equal(parsed.metadata.customer_id, '1234567890');
    assert.equal(parsed.metadata.query_truncated, false);
    assert.equal(parsed.metadata.truncation_reason, null);
  });

  test('returns compact tabular rows with decoded enum names and union of heterogeneous row fields', async () => {
    const deps = createMockRoutingDeps({
      query: async () => [
        {
          campaign: { id: 101, status: 3, advertising_channel_type: 4 },
          metrics: { cost_micros: 137670000 },
        },
        {
          campaign: { id: 102, status: 2, advertising_channel_type: 2, name: 'Search Core' },
          metrics: { cost_micros: 50000000 },
        },
      ],
    });

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id, campaign.status, campaign.advertising_channel_type, campaign.name, metrics.cost_micros FROM campaign',
        limit: 10,
      },
      deps
    );

    assert.equal(res.isError, undefined);
    const parsed = JSON.parse(res.content[0].text);
    assert.deepEqual(parsed.data.fields, [
      'campaign.id',
      'campaign.status',
      'campaign.advertising_channel_type',
      'metrics.cost_micros',
      'campaign.name',
    ]);
    assert.deepEqual(parsed.data.rows, [
      [101, 'PAUSED', 'SHOPPING', 137670000, null],
      [102, 'ENABLED', 'SEARCH', 50000000, 'Search Core'],
    ]);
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
    const deps = createMockRoutingDeps({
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
      deps
    );

    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.data.rows.length, 2);
    assert.equal(parsed.metadata.row_count, 2);
    assert.equal(parsed.metadata.rows_fetched, 2);
    assert.equal(parsed.metadata.limit_applied, 2);
    assert.equal(parsed.metadata.query_truncated, false);
    assert.equal(parsed.metadata.truncation_reason, null);
  });

  test('sets query_truncated=true and trims probe row when limit+1 rows returned', async () => {
    const deps = createMockRoutingDeps({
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
      deps
    );

    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.data.rows.length, 2);
    assert.equal(parsed.metadata.row_count, 2);
    assert.equal(parsed.metadata.rows_fetched, 2);
    assert.equal(parsed.metadata.query_truncated, true);
    assert.equal(parsed.metadata.truncation_reason, 'row_limit');
  });

  test('enforces byte cap on row boundaries with honest query_truncated and truncation_reason=byte_limit', async () => {
    const wideRows = Array.from({ length: 50 }, (_, i) => ({
      campaign: {
        id: String(1000000 + i),
        name: `Campaign ${i} ${'x'.repeat(200)}`,
        status: 'ENABLED',
      },
      metrics: { cost_micros: 123456789 },
    }));

    const deps = {
      ...createMockRoutingDeps({ query: async () => wideRows }),
      maxResponseBytes: 4096,
    };

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id, campaign.name, campaign.status, metrics.cost_micros FROM campaign',
        limit: 100,
      },
      deps
    );

    assert.equal(res.isError, undefined);
    const rawText = res.content[0].text;
    const actualBytes = Buffer.byteLength(rawText, 'utf8');
    assert.ok(actualBytes <= 4096, `Expected <= 4096 bytes, got ${actualBytes}`);

    const parsed = JSON.parse(rawText);
    assert.equal(parsed.metadata.query_truncated, true);
    assert.equal(parsed.metadata.truncation_reason, 'byte_limit');
    assert.equal(parsed.metadata.rows_fetched, 50);
    assert.ok(parsed.metadata.row_count > 0 && parsed.metadata.row_count < 50);
    assert.equal(parsed.data.rows.length, parsed.metadata.row_count);
    assert.equal(parsed.metadata.response_bytes, actualBytes);
    assert.equal(parsed.metadata.max_response_bytes, 4096);
    assert.ok(parsed.metadata.warnings.some(w => w.includes('4096 byte cap')));
  });

  test('enforces byte cap strictly on row 0 too (both multi-row and single oversized row) with bounded diagnostic', async () => {
    // 1. Multi-row where row 0 alone exceeds cap
    const hugeRows = [
      { campaign: { id: '1', name: 'y'.repeat(2000) } },
      { campaign: { id: '2', name: 'z'.repeat(2000) } },
    ];
    const deps = {
      ...createMockRoutingDeps({ query: async () => hugeRows }),
      maxResponseBytes: 1500,
    };

    const res = await runGaqlQuery(
      { customer_id: '1234567890', query: 'SELECT campaign.id, campaign.name FROM campaign', limit: 10 },
      deps
    );

    const rawText = res.content[0].text;
    assert.ok(Buffer.byteLength(rawText, 'utf8') <= 1500, `Expected <= 1500 bytes, got ${Buffer.byteLength(rawText, 'utf8')}`);
    const parsed = JSON.parse(rawText);
    assert.equal(parsed.data.rows.length, 0);
    assert.equal(parsed.metadata.rows_fetched, 2);
    assert.equal(parsed.metadata.query_truncated, true);
    assert.equal(parsed.metadata.truncation_reason, 'byte_limit');
    assert.ok(parsed.metadata.first_row_bytes > 1500);
    assert.ok(parsed.metadata.warnings.some(w => /Narrow SELECT fields/i.test(w)));

    // 2. Single oversized row (>64 KB) must NEVER return query_truncated=false or exceed 64 KB
    const singleWideRow = [{ campaign: { id: '1', name: 'w'.repeat(70000) } }];
    const singleRes = await runGaqlQuery(
      { customer_id: '1234567890', query: 'SELECT campaign.id, campaign.name FROM campaign', limit: 10 },
      createMockRoutingDeps({ query: async () => singleWideRow })
    );
    const singleRaw = singleRes.content[0].text;
    assert.ok(
      Buffer.byteLength(singleRaw, 'utf8') <= 65536,
      `Single oversized row exceeded 64KB cap: ${Buffer.byteLength(singleRaw, 'utf8')}`
    );
    const singleParsed = JSON.parse(singleRaw);
    assert.equal(singleParsed.data.rows.length, 0);
    assert.equal(singleParsed.metadata.rows_fetched, 1);
    assert.equal(singleParsed.metadata.query_truncated, true);
    assert.equal(singleParsed.metadata.truncation_reason, 'byte_limit');
    assert.ok(singleParsed.metadata.first_row_bytes >= 70000);
  });

  test('reports accurate truncation at 10,000 cap without fetching 10,001', async () => {
    let executedQuery = null;
    const rows10k = Array.from({ length: 10000 }, (_, i) => ({ campaign: { id: String(i) } }));
    const deps = {
      ...createMockRoutingDeps({
        query: async (q) => {
          executedQuery = q;
          return rows10k;
        },
      }),
      maxResponseBytes: 5 * 1024 * 1024, // raise byte cap so we specifically test the 10k row cap
    };

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id FROM campaign',
        limit: 10000,
      },
      deps
    );

    assert.equal(
      executedQuery,
      'SELECT campaign.id FROM campaign LIMIT 10000 PARAMETERS omit_unselected_resource_names=true'
    );
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.metadata.row_count, 10000);
    assert.equal(parsed.metadata.query_truncated, true);
    assert.equal(parsed.metadata.truncation_reason, 'row_limit');
  });

  test('handles oversized response envelopes under a small byte cap (e.g. 1024) without exceeding the cap or blaming row 1', async () => {
    // Build rows with 30 selected fields whose field list alone exceeds a 1024-byte cap,
    // even though each individual row value is tiny.
    const wideFieldRow = { campaign: {} };
    const selectCols = [];
    for (let i = 1; i <= 30; i++) {
      const col = `very_descriptive_field_column_${String(i).padStart(2, '0')}`;
      wideFieldRow.campaign[col] = i;
      selectCols.push(`campaign.${col}`);
    }

    const deps = {
      ...createMockRoutingDeps({ query: async () => [wideFieldRow, wideFieldRow, wideFieldRow] }),
      maxResponseBytes: 1024,
    };

    const res = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: `SELECT ${selectCols.join(', ')} FROM campaign`,
        limit: 10,
      },
      deps
    );

    assert.equal(res.isError, undefined);
    const rawText = res.content[0].text;
    const actualBytes = Buffer.byteLength(rawText, 'utf8');
    assert.ok(actualBytes <= 1024, `Oversized envelope exceeded 1024-byte cap: got ${actualBytes} bytes`);

    const parsed = JSON.parse(rawText);
    assert.deepEqual(parsed.data, { fields: [], rows: [] });
    assert.equal(parsed.metadata.row_count, 0);
    assert.equal(parsed.metadata.rows_fetched, 3);
    assert.equal(parsed.metadata.field_count, 30);
    assert.equal(parsed.metadata.fields_omitted, true);
    assert.equal(parsed.metadata.query_truncated, true);
    assert.equal(parsed.metadata.truncation_reason, 'byte_limit');
    assert.equal(parsed.metadata.first_row_bytes, undefined, 'Should NOT blame row 1 when envelope itself exceeds cap');
    assert.ok(parsed.metadata.envelope_bytes > 1024);
    assert.equal(parsed.metadata.response_bytes, actualBytes);
    assert.equal(parsed.metadata.max_response_bytes, 1024);
    assert.match(parsed.summary, /response envelope/i);
    assert.equal(/row 1/i.test(parsed.summary), false);

    // Narrow 1-field query with 1 small row under maxResponseBytes=1024 STILL succeeds untruncated
    const narrowRes = await runGaqlQuery(
      {
        customer_id: '1234567890',
        query: 'SELECT campaign.id FROM campaign',
        limit: 10,
      },
      {
        ...createMockRoutingDeps({ query: async () => [{ campaign: { id: '42' } }] }),
        maxResponseBytes: 1024,
      }
    );
    const narrowRaw = narrowRes.content[0].text;
    assert.ok(Buffer.byteLength(narrowRaw, 'utf8') <= 1024);
    const narrowParsed = JSON.parse(narrowRaw);
    assert.deepEqual(narrowParsed.data, { fields: ['campaign.id'], rows: [['42']] });
    assert.equal(narrowParsed.metadata.query_truncated, false);
  });
});
