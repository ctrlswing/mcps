import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleAdsApi } from 'google-ads-api';
import {
  describeResource,
  validateResourceName,
  clearDescribeResourceCache,
} from '../server/tools/describe-resource.js';
import { searchGoogleAdsFields } from '../server/utils/field-service.js';
import { getTools } from '../server/tools/definitions.js';
import { handleToolCall } from '../server/index.js';

const MOCK_CAMPAIGN_RESOURCE_ROW = {
  name: 'campaign',
  category: 2, // RESOURCE
  metrics: ['metrics.clicks', 'metrics.cost_micros', 'metrics.impressions'],
  segments: ['segments.date', 'segments.device'],
  attribute_resources: ['campaign_budget', 'customer'],
};

const MOCK_CAMPAIGN_FIELD_ROWS = [
  {
    name: 'campaign.id',
    category: 3,
    data_type: 8, // INT64
    enum_values: [],
    selectable: true,
    filterable: true,
    sortable: true,
    is_repeated: false,
  },
  {
    name: 'campaign.status',
    category: 'ATTRIBUTE',
    dataType: 'ENUM',
    enumValues: ['ENABLED', 'PAUSED', 'REMOVED'],
    selectable: true,
    filterable: true,
    sortable: true,
    isRepeated: false,
  },
  {
    name: 'campaign.labels',
    category: 3,
    data_type: 10, // RESOURCE_NAME
    enum_values: [],
    selectable: true,
    filterable: true,
    sortable: false,
    is_repeated: true,
  },
  {
    name: 'campaign.manual_cpc.enhanced_cpc_enabled',
    category: 3,
    data_type: 2, // BOOLEAN
    enum_values: [],
    selectable: true,
    filterable: false,
    sortable: false,
    is_repeated: false,
  },
  // Should be filtered out because LIKE '_' wildcard can over-match
  {
    name: 'campaignX.bogus',
    category: 3,
    data_type: 11,
    selectable: true,
    filterable: true,
    sortable: true,
    is_repeated: false,
  },
];

beforeEach(() => {
  clearDescribeResourceCache();
});

describe('validateResourceName', () => {
  test('accepts lowercase snake_case resource names', () => {
    assert.equal(validateResourceName('campaign'), 'campaign');
    assert.equal(validateResourceName('ad_group_criterion'), 'ad_group_criterion');
    assert.equal(validateResourceName('shopping_performance_view'), 'shopping_performance_view');
    assert.equal(validateResourceName('asset2'), 'asset2');
  });

  test('rejects invalid names and injection attempts', () => {
    for (const bad of [
      '',
      null,
      undefined,
      'Campaign',
      '1campaign',
      '_campaign',
      'campaign.id',
      "campaign' OR '1'='1",
      'campaign; DROP TABLE',
      'ad-group',
      'campaign ',
    ]) {
      assert.throws(() => validateResourceName(bad), /Invalid resource name/);
    }
  });
});

describe('describeResource', () => {
  test('returns field types, enum values, capabilities, repeated flag, and compatible metrics/segments', async () => {
    const queriesRun = [];
    const mockSearchFields = async (q) => {
      queriesRun.push(q);
      if (q.includes("WHERE name = 'campaign'")) {
        return [MOCK_CAMPAIGN_RESOURCE_ROW];
      }
      if (q.includes("WHERE name LIKE 'campaign.%'")) {
        return MOCK_CAMPAIGN_FIELD_ROWS;
      }
      return [];
    };

    const res = await describeResource(
      { resource: 'campaign' },
      { searchGoogleAdsFields: mockSearchFields }
    );

    assert.equal(res.isError, undefined);
    assert.equal(queriesRun.length, 2);

    const body = JSON.parse(res.content[0].text);
    assert.equal(body.success, true);
    assert.equal(body.metadata.cached, false);
    assert.equal(body.metadata.login_customer_id, null);
    assert.equal(body.metadata.login_customer_source, 'not_applicable');
    assert.equal(body.data.resource, 'campaign');

    // Wildcard over-match 'campaignX.bogus' must be excluded
    assert.equal(body.data.fields.length, 4);
    assert.equal(body.data.fields.some(f => f.name === 'campaignX.bogus'), false);

    const statusField = body.data.fields.find(f => f.name === 'campaign.status');
    assert.deepEqual(statusField, {
      name: 'campaign.status',
      type: 'ENUM',
      enum_values: ['ENABLED', 'PAUSED', 'REMOVED'],
      selectable: true,
      filterable: true,
      sortable: true,
      repeated: false,
    });

    const labelsField = body.data.fields.find(f => f.name === 'campaign.labels');
    assert.equal(labelsField.type, 'RESOURCE_NAME');
    assert.equal(labelsField.repeated, true);
    assert.equal(labelsField.sortable, false);
    assert.equal('enum_values' in labelsField, false);

    assert.deepEqual(body.data.metrics, ['metrics.clicks', 'metrics.cost_micros', 'metrics.impressions']);
    assert.deepEqual(body.data.segments, ['segments.date', 'segments.device']);
    assert.deepEqual(body.data.attribute_resources, ['campaign_budget', 'customer']);
  });

  test('caches unfiltered metadata per process and applies filter without re-querying API', async () => {
    let calls = 0;
    const mockSearchFields = async (q) => {
      calls++;
      if (q.includes("WHERE name = 'campaign'")) return [MOCK_CAMPAIGN_RESOURCE_ROW];
      if (q.includes("WHERE name LIKE 'campaign.%'")) return MOCK_CAMPAIGN_FIELD_ROWS;
      return [];
    };

    // First call with filter='cpc'
    const res1 = await describeResource(
      { resource: 'campaign', filter: 'cpc' },
      { searchGoogleAdsFields: mockSearchFields }
    );
    const body1 = JSON.parse(res1.content[0].text);
    assert.equal(body1.metadata.cached, false);
    assert.equal(calls, 2);
    assert.deepEqual(body1.data.fields.map(f => f.name), ['campaign.manual_cpc.enhanced_cpc_enabled']);
    assert.deepEqual(body1.data.metrics, []);
    assert.deepEqual(body1.data.segments, []);
    assert.equal(body1.metadata.total_fields, 4);

    // Second call with filter='cost' hits cache (no extra API calls)
    const res2 = await describeResource(
      { resource: 'campaign', filter: 'cost' },
      { searchGoogleAdsFields: mockSearchFields }
    );
    const body2 = JSON.parse(res2.content[0].text);
    assert.equal(body2.metadata.cached, true);
    assert.equal(calls, 2);
    assert.deepEqual(body2.data.fields, []);
    assert.deepEqual(body2.data.metrics, ['metrics.cost_micros']);
  });

  test('supports include_metrics=false and include_segments=false', async () => {
    const mockSearchFields = async (q) => {
      if (q.includes("WHERE name = 'campaign'")) return [MOCK_CAMPAIGN_RESOURCE_ROW];
      if (q.includes("WHERE name LIKE 'campaign.%'")) return MOCK_CAMPAIGN_FIELD_ROWS;
      return [];
    };

    const res = await describeResource(
      { resource: 'campaign', include_metrics: false, include_segments: false },
      { searchGoogleAdsFields: mockSearchFields }
    );
    const body = JSON.parse(res.content[0].text);
    assert.equal('metrics' in body.data, false);
    assert.equal('segments' in body.data, false);
  });

  test('returns isError tool result for invalid resource name without calling field service', async () => {
    let called = false;
    const res = await describeResource(
      { resource: "campaign' OR 1=1" },
      { searchGoogleAdsFields: async () => { called = true; return []; } }
    );

    assert.equal(called, false);
    assert.equal(res.isError, true);
    const body = JSON.parse(res.content[0].text);
    assert.match(body.error.message, /Invalid resource name/);
  });

  test('returns isError tool result for unknown resource', async () => {
    const res = await describeResource(
      { resource: 'not_a_real_resource' },
      { searchGoogleAdsFields: async () => [] }
    );

    assert.equal(res.isError, true);
    const body = JSON.parse(res.content[0].text);
    assert.match(body.error.message, /Unknown Google Ads resource/);
  });

  test('falls back to selectable_with query when resource row omits metrics/segments', async () => {
    const mockSearchFields = async (q) => {
      if (q.includes("WHERE name = 'ad_group'")) return [{ name: 'ad_group', category: 'RESOURCE' }];
      if (q.includes("WHERE name LIKE 'ad_group.%'")) {
        return [{ name: 'ad_group.id', data_type: 'INT64', selectable: true, filterable: true, sortable: true, is_repeated: false }];
      }
      if (q.includes("selectable_with CONTAINS ANY('ad_group')")) {
        return [
          { name: 'metrics.clicks', category: 'METRIC' },
          { name: 'segments.date', category: 'SEGMENT' },
        ];
      }
      return [];
    };

    const res = await describeResource({ resource: 'ad_group' }, { searchGoogleAdsFields: mockSearchFields });
    const body = JSON.parse(res.content[0].text);
    assert.deepEqual(body.data.metrics, ['metrics.clicks']);
    assert.deepEqual(body.data.segments, ['segments.date']);
  });

  test('switches to compact summary mode for unfiltered large resources (>40 fields) and serves follow-up filtered full calls from cache', async () => {
    let apiCalls = 0;
    const largeFields = Array.from({ length: 50 }, (_, i) => ({
      name: i === 0 ? 'campaign.status' : `campaign.field_${String(i).padStart(2, '0')}`,
      category: 3,
      data_type: i === 0 ? 5 : 11,
      enum_values: i === 0 ? ['ENABLED', 'PAUSED', 'REMOVED'] : [],
      selectable: true,
      filterable: true,
      sortable: true,
      is_repeated: false,
    }));
    const largeResourceRow = {
      name: 'campaign',
      category: 2,
      metrics: Array.from({ length: 100 }, (_, i) => `metrics.m_${i}`),
      segments: Array.from({ length: 40 }, (_, i) => `segments.s_${i}`),
      attribute_resources: ['campaign_budget'],
    };

    const mockSearchFields = async (q) => {
      apiCalls++;
      if (q.includes("WHERE name = 'campaign'")) return [largeResourceRow];
      if (q.includes("WHERE name LIKE 'campaign.%'")) return largeFields;
      return [];
    };

    // Unfiltered large resource defaults to compact summary mode
    const summaryRes = await describeResource({ resource: 'campaign' }, { searchGoogleAdsFields: mockSearchFields });
    assert.equal(summaryRes.isError, undefined);
    assert.equal(apiCalls, 2);
    const summaryBody = JSON.parse(summaryRes.content[0].text);
    assert.equal(summaryBody.data.detail, 'summary');
    assert.equal(summaryBody.metadata.detail, 'summary');
    assert.equal(summaryBody.data.field_names.length, 50);
    assert.equal('fields' in summaryBody.data, false);
    assert.equal('metrics' in summaryBody.data, false);
    assert.equal('segments' in summaryBody.data, false);
    assert.equal(summaryBody.data.metrics_count, 100);
    assert.equal(summaryBody.data.segments_count, 40);
    assert.match(summaryBody.data.hint, /Pass filter/);

    // Follow-up filtered call gets FULL metadata (types + enum_values) from cache with 0 extra API calls
    const filteredRes = await describeResource(
      { resource: 'campaign', filter: 'status' },
      { searchGoogleAdsFields: mockSearchFields }
    );
    assert.equal(apiCalls, 2); // 0 new API calls
    const filteredBody = JSON.parse(filteredRes.content[0].text);
    assert.equal(filteredBody.data.detail, 'full');
    assert.equal(filteredBody.metadata.cached, true);
    assert.equal(filteredBody.data.fields.length, 1);
    assert.deepEqual(filteredBody.data.fields[0].enum_values, ['ENABLED', 'PAUSED', 'REMOVED']);

    // Explicit detail='full' returns full metadata unfiltered (still cached)
    const fullRes = await describeResource(
      { resource: 'campaign', detail: 'full' },
      { searchGoogleAdsFields: mockSearchFields }
    );
    assert.equal(apiCalls, 2);
    const fullBody = JSON.parse(fullRes.content[0].text);
    assert.equal(fullBody.data.detail, 'full');
    assert.equal(fullBody.data.fields.length, 50);
    assert.equal(fullBody.data.metrics.length, 100);
    assert.equal(fullBody.data.segments.length, 40);
  });

  test('rejects invalid detail parameter', async () => {
    const res = await describeResource({ resource: 'campaign', detail: 'verbose' });
    assert.equal(res.isError, true);
    const body = JSON.parse(res.content[0].text);
    assert.match(body.error.message, /Invalid detail/);
  });

  test('is exposed as read-only tool in both standard and read-only server modes', async () => {
    const roTools = getTools({ readOnly: true });
    const descTool = roTools.find(t => t.name === 'describe_resource');
    assert.ok(descTool);
    assert.equal(descTool.annotations.readOnlyHint, true);
    assert.equal(descTool.annotations.destructiveHint, false);

    const callRes = await handleToolCall('describe_resource', { resource: 'bad name!' }, { readOnly: true });
    assert.equal(callRes.isError, true);
  });

  test('field-service wrapper paginates snake_case next_page_token across real GoogleAdsFieldServiceClient and does not cache failed page 2', async () => {
    const api = new GoogleAdsApi({
      client_id: 'test-client',
      client_secret: 'test-secret',
      developer_token: '',
    });
    const cust = api.Customer({ customer_id: '', refresh_token: 'test-refresh' });
    const svc = cust.loadService('GoogleAdsFieldServiceClient', { skipCache: true });

    const seenRequests = [];
    svc._gaxGrpc.createStub = () => Promise.resolve({
      close: () => {},
      searchGoogleAdsFields: (req, ...rest) => {
        const cb = rest[rest.length - 1];
        seenRequests.push({ ...req });
        if (!req.page_token) {
          cb(null, {
            results: [{ name: 'campaign.id', category: 3, data_type: 9, selectable: true }],
            next_page_token: 'page-2-token',
            total_results_count: 2,
          });
        } else if (req.page_token === 'page-2-token') {
          cb(null, {
            results: [{ name: 'campaign.name', category: 3, data_type: 11, selectable: true }],
            next_page_token: '',
            total_results_count: 2,
          });
        } else {
          cb(new Error(`Unexpected page_token: ${req.page_token}`));
        }
      },
    });

    try {
      const allFields = await searchGoogleAdsFields("SELECT name WHERE name LIKE 'campaign.%'", {
        _fieldCustomer: { loadService: async () => svc, callHeaders: {} },
      });
      assert.equal(seenRequests.length, 2);
      assert.equal(seenRequests[0].page_token, undefined);
      assert.equal(seenRequests[1].page_token, 'page-2-token');
      assert.deepEqual(allFields.map(f => f.name), ['campaign.id', 'campaign.name']);
    } finally {
      await svc.close();
    }

    // Verify failure on page 2 is NOT cached by describeResource
    clearDescribeResourceCache();
    let attempts = 0;
    const flakySearch = async (q) => {
      attempts++;
      if (q.includes("WHERE name = 'campaign'")) return [MOCK_CAMPAIGN_RESOURCE_ROW];
      if (attempts <= 2) {
        throw new Error('Page 2 transport error');
      }
      return MOCK_CAMPAIGN_FIELD_ROWS;
    };

    const failRes = await describeResource({ resource: 'campaign' }, { searchGoogleAdsFields: flakySearch });
    assert.equal(failRes.isError, true);

    const retryRes = await describeResource({ resource: 'campaign' }, { searchGoogleAdsFields: flakySearch });
    assert.equal(retryRes.isError, undefined);
    const retryBody = JSON.parse(retryRes.content[0].text);
    assert.equal(retryBody.metadata.cached, false);
    assert.equal(retryBody.data.fields.length, 4);
  });
});
