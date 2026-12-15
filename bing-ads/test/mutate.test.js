import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { mutate } from '../server/tools/mutate.js';
import {
  MOCK_CAMPAIGNS_ADD_RESPONSE,
  MOCK_KEYWORDS_ADD_RESPONSE,
  MOCK_UPDATE_RESPONSE,
  MOCK_DELETE_RESPONSE,
  MOCK_NEGATIVE_KW_RESPONSE,
  MOCK_NEGATIVE_KW_PARTIAL_ERROR_RESPONSE,
  MOCK_PARTIAL_FAILURE_RESPONSE
} from './fixtures.js';

const ORIGINAL_ENV = { ...process.env };

// Early Node 20 runs file-level hooks once per suite. Scope fixtures to each test.
function mutationSuite(name, tests) {
  describe(name, () => {
    beforeEach(() => {
      delete process.env.BING_ADS_READ_ONLY;
      process.env.BING_ADS_ACCOUNT_ID = '123123123';
      process.env.BING_ADS_CUSTOMER_ID = '456456456';
    });

    afterEach(() => {
      process.env = { ...ORIGINAL_ENV };
    });
    tests();
  });
}

function parseResult(result) {
  return JSON.parse(result.content[0].text);
}

mutationSuite('mutate — dry run', () => {
  test('previews the exact requests sent across groups and preserves the original input order', async () => {
    const params = {
      customer_id: '666', account_id: '777',
      operations: [
        { entity: 'campaigns', update: { Id: 11, Status: 'Paused' } },
        { entity: 'ads', update: { Id: 22, ad_group_id: '9', headlines: ['Test'], path_1: 'test' } },
        { entity: 'campaigns', update: { Id: 33, DailyBudget: 5 } },
        { entity: 'negative_keywords', remove: { entity_id: '11', entity_type: 'Campaign', Id: '44' } }
      ]
    };
    const original = structuredClone(params);
    const calls = [];
    const request = async (url, body, { method, accountId, customerId }) => {
      calls.push({ url, body, method, accountId, customerId });
      return MOCK_UPDATE_RESPONSE;
    };
    const preview = parseResult(await mutate(params, { request }));
    assert.equal(calls.length, 0);
    assert.deepEqual(preview.data.map(batch => batch.indices), [[0, 2], [1], [3]]);
    const result = parseResult(await mutate({ ...params, dry_run: false }, { request }));
    assert.deepEqual(calls, preview.data.map(({ url, body, method }) => ({
      url, body, method, accountId: '777', customerId: '666'
    })));
    assert.deepEqual(result.data.map(r => r.index), [0, 1, 2, 3]);
    assert.equal(result.metadata.succeeded, 4);
    assert.deepEqual(params, original);
  });

  test('reports the actual first over-limit index for repeated objects and sends no earlier group', async () => {
    const operations = [
      { entity: 'campaigns', update: { Id: 7, Status: 'Paused' } },
      ...Array(51).fill({ entity: 'ads', update: { ad_group_id: '9', Id: 22, Status: 'Paused' } })
    ];
    const calls = [];
    await assert.rejects(() => mutate({ operations, dry_run: false }, {
      request: (...args) => calls.push(args)
    }), /\[51\] Batch limit exceeded/);
    assert.equal(calls.length, 0);
  });

  test('validates and previews a campaign update', async () => {
    const result = await mutate({
      operations: [{ entity: 'campaigns', update: { Id: 333, Status: 'Paused' } }],
      dry_run: true
    });

    const payload = parseResult(result);
    assert.equal(payload.success, true);
    assert.equal(payload.metadata.dryRun, true);
    assert.equal(payload.data.length, 1);
    assert.equal(payload.data[0].method, 'PUT');
    assert.match(payload.summary, /Dry run/);
    assert.match(payload.summary, /Client-side validation only/);
  });

  test('defaults to dry_run=true when omitted', async () => {
    const result = await mutate({
      operations: [{ entity: 'campaigns', update: { Id: 333, Status: 'Paused' } }]
    });

    const payload = parseResult(result);
    assert.equal(payload.metadata.dryRun, true);
  });

  test('returns validation errors for invalid operations', async () => {
    await assert.rejects(
      () => mutate({
        operations: [{ entity: 'campaigns', update: { Status: 'Paused' } }]
      }),
      /Invalid operations.*requires Id/
    );
  });

  test('returns validation error for missing entity', async () => {
    await assert.rejects(
      () => mutate({
        operations: [{ create: { Name: 'Test' } }]
      }),
      /Missing required field: entity/
    );
  });

  test('returns error for unsupported action on entity', async () => {
    await assert.rejects(
      () => mutate({
        operations: [{ entity: 'negative_keywords', update: { Id: 1 } }]
      }),
      /not supported/
    );
  });

  test('previews multiple operations grouped correctly', async () => {
    const result = await mutate({
      operations: [
        { entity: 'campaigns', create: { Name: 'C1' } },
        { entity: 'keywords', create: { ad_group_id: '444', Text: 'kw1', MatchType: 'Exact' } },
        { entity: 'campaigns', create: { Name: 'C2' } }
      ],
      dry_run: true
    });

    const payload = parseResult(result);
    assert.equal(payload.data.length, 2);
    assert.equal(payload.metadata.apiCallCount, 2);
  });

  test('returns error for empty operations array', async () => {
    await assert.rejects(
      () => mutate({ operations: [] }),
      /non-empty array/
    );
  });

  test('only an explicit boolean false can dispatch writes, even outside MCP schema validation', async () => {
    const operations = [{ entity: 'campaigns', update: { Id: 333, Status: 'Paused' } }];
    let calls = 0;
    const deps = { request: async () => { calls++; return MOCK_UPDATE_RESPONSE; } };
    for (const value of [null, 0, 1, '', 'false', 'true', [], {}]) {
      await assert.rejects(mutate({ operations, dry_run: value }, deps), /boolean/);
      await assert.rejects(mutate({ operations, dry_run: false, partial_failure: value }, deps), /boolean/);
    }
    await assert.rejects(mutate({ operations, dry_run: false, accountId: '654' }, deps), /parameters/);
    for (const value of ['true', 'TRUE', '1', ' yes ', 'on', 'unknown', '']) {
      process.env.BING_ADS_READ_ONLY = value;
      await assert.rejects(mutate({ operations, dry_run: false }, deps), /read-only/);
    }
    assert.equal(calls, 0);
  });

  test('malformed account or entity IDs never fall back to a default or send a partial batch', async () => {
    const update = { entity: 'campaigns', update: { Id: 11, Status: 'Paused' } };
    let calls = 0;
    const deps = { request: async () => { calls++; return MOCK_UPDATE_RESPONSE; } };
    for (const id of ['', null, 0, '0', 'abc', 1.2, '1e3', true, {}, '9223372036854775808', Number.MAX_SAFE_INTEGER + 1]) {
      for (const field of ['account_id', 'customer_id']) {
        await assert.rejects(mutate({ operations: [update], dry_run: false, [field]: id }, deps), /Invalid/);
      }
      const operations = [update, { entity: 'keywords', remove: { ad_group_id: '222', Id: id } }];
      await assert.rejects(mutate({ operations, dry_run: false }, deps), /Id/);
    }
    assert.equal(calls, 0);
  });

  test('string shopping priorities and numeric values have the same preview', async () => {
    for (const [raw, expected] of [['Low', 0], ['medium', 1], ['HIGH', 2], ['0', 0], [1, 1]]) {
      const settings = [{ Type: 'Shopping', StoreId: '345', Priority: raw }];
      const operations = [{ entity: 'campaigns', create: { Name: 'Test', CampaignType: 'Shopping', Settings: settings } }];
      const payload = parseResult(await mutate({ operations }));
      assert.equal(payload.data[0].body.Campaigns[0].Settings[0].Priority, expected);
      assert.equal(settings[0].Priority, raw);
    }
    for (const Priority of [null, '', 'high-ish', -1, 3, true, 0.5]) {
      const create = { CampaignType: 'Shopping', Settings: [{ Type: 'Shopping', StoreId: 345, Priority }] };
      await assert.rejects(mutate({ operations: [{ entity: 'campaigns', create }] }), /Priority/);
    }
  });
});

mutationSuite('mutate — live execution', () => {
  test('creates campaigns and returns IDs', async () => {
    let capturedRequest = null;

    const result = await mutate(
      {
        operations: [
          { entity: 'campaigns', create: { Name: 'Campaign A', DailyBudget: 50 } },
          { entity: 'campaigns', create: { Name: 'Bad Campaign' } }
        ],
        dry_run: false
      },
      {
        request: async (url, body, context) => {
          capturedRequest = { url, body, context };
          return MOCK_CAMPAIGNS_ADD_RESPONSE;
        }
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.success, true);
    assert.equal(payload.metadata.dryRun, false);
    assert.equal(payload.metadata.succeeded, 1);
    assert.equal(payload.metadata.failed, 1);

    // First op succeeded with ID
    assert.equal(payload.data[0].success, true);
    assert.equal(payload.data[0].id, '777');

    // Second op failed
    assert.equal(payload.data[1].success, false);
    assert.equal(payload.data[1].error.code, 1030);

    // Verify request structure
    assert.match(capturedRequest.url, /\/Campaigns$/);
    assert.equal(capturedRequest.body.AccountId, 123123123);
    assert.equal(capturedRequest.body.Campaigns.length, 2);
    assert.equal(capturedRequest.context.method, 'POST');
  });

  test('normalizes shopping campaign create payload before request dispatch', async () => {
    let capturedRequest = null;

    const result = await mutate(
      {
        operations: [
          {
            entity: 'campaigns',
            create: {
              Name: 'Shopping Campaign',
              BudgetType: 'DailyBudgetStandard',
              DailyBudget: 30,
              CampaignType: 'Shopping',
              BiddingScheme: { Type: 'EnhancedCpcBiddingScheme' },
              Settings: [{ Type: 'Shopping', StoreId: 3510637, Priority: 0, SalesCountryCode: 'US' }]
            }
          }
        ],
        dry_run: false
      },
      {
        request: async (url, body, context) => {
          capturedRequest = { url, body, context };
          return { CampaignIds: [777], PartialErrors: [] };
        }
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.success, true);
    assert.equal(payload.metadata.succeeded, 1);
    assert.equal(capturedRequest.body.Campaigns[0].BiddingScheme.Type, 'EnhancedCpc');
    assert.equal(capturedRequest.body.Campaigns[0].Settings[0].Type, 'ShoppingSetting');
  });

  test('creates keywords with all succeeding', async () => {
    const result = await mutate(
      {
        operations: [
          { entity: 'keywords', create: { ad_group_id: '444', Text: 'shoes', MatchType: 'Exact', Bid: { Amount: 1.5 } } },
          { entity: 'keywords', create: { ad_group_id: '444', Text: 'boots', MatchType: 'Phrase', Bid: { Amount: 2.0 } } }
        ],
        dry_run: false
      },
      {
        request: async () => MOCK_KEYWORDS_ADD_RESPONSE
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.metadata.succeeded, 2);
    assert.equal(payload.metadata.failed, 0);
    assert.equal(payload.data[0].id, '888');
    assert.equal(payload.data[1].id, '999');
  });

  test('updates campaigns — all failures throws error', async () => {
    await assert.rejects(
      () => mutate(
        {
          operations: [{ entity: 'campaigns', update: { Id: 333, DailyBudget: -5 } }],
          dry_run: false
        },
        { request: async () => MOCK_PARTIAL_FAILURE_RESPONSE }
      ),
      /All.*failed/
    );
  });

  test('deletes keywords with correct URL/method/body', async () => {
    let capturedRequest = null;

    const result = await mutate(
      {
        operations: [
          { entity: 'keywords', remove: { ad_group_id: '444', Id: 555 } }
        ],
        dry_run: false
      },
      {
        request: async (url, body, context) => {
          capturedRequest = { url, body, context };
          return MOCK_DELETE_RESPONSE;
        }
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.metadata.succeeded, 1);
    assert.equal(capturedRequest.context.method, 'DELETE');
    assert.equal(capturedRequest.body.AdGroupId, 444);
    assert.deepEqual(capturedRequest.body.KeywordIds, [555]);
  });

  test('creates negative keywords with nested structure', async () => {
    let capturedRequest = null;

    const result = await mutate(
      {
        operations: [
          { entity: 'negative_keywords', create: { entity_id: '333', entity_type: 'Campaign', Text: 'free', MatchType: 'Phrase' } },
          { entity: 'negative_keywords', create: { entity_id: '333', entity_type: 'Campaign', Text: 'cheap', MatchType: 'Exact' } }
        ],
        dry_run: false
      },
      {
        request: async (url, body, context) => {
          capturedRequest = { url, body, context };
          return MOCK_NEGATIVE_KW_RESPONSE;
        }
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.metadata.succeeded, 2);
    assert.equal(payload.data[0].id, '111');
    assert.equal(payload.data[1].id, '222');

    // Verify nested structure
    assert.equal(capturedRequest.body.EntityNegativeKeywords.length, 1);
    assert.equal(capturedRequest.body.EntityNegativeKeywords[0].EntityId, 333);
    assert.equal(capturedRequest.body.EntityNegativeKeywords[0].NegativeKeywords.length, 2);
  });

  test('dispatches multiple API calls for mixed entities', async () => {
    const calls = [];

    const result = await mutate(
      {
        operations: [
          { entity: 'campaigns', update: { Id: 333, Status: 'Paused' } },
          { entity: 'keywords', create: { ad_group_id: '444', Text: 'test', MatchType: 'Exact' } }
        ],
        dry_run: false
      },
      {
        request: async (url, body, context) => {
          calls.push({ url, body, context });
          if (url.includes('/Campaigns')) return MOCK_UPDATE_RESPONSE;
          return MOCK_KEYWORDS_ADD_RESPONSE;
        }
      }
    );

    assert.equal(calls.length, 2);
    const payload = parseResult(result);
    assert.equal(payload.metadata.operationCount, 2);
  });

  test('groups keywords by ad_group_id into separate API calls', async () => {
    const calls = [];

    await mutate(
      {
        operations: [
          { entity: 'keywords', create: { ad_group_id: '100', Text: 'a', MatchType: 'Exact' } },
          { entity: 'keywords', create: { ad_group_id: '200', Text: 'b', MatchType: 'Exact' } }
        ],
        dry_run: false
      },
      {
        request: async (url, body) => {
          calls.push({ url, body });
          return { KeywordIds: [1000], PartialErrors: [] };
        }
      }
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.AdGroupId, 100);
    assert.equal(calls[1].body.AdGroupId, 200);
  });

  test('partial_failure=false stops on first group error', async () => {
    const calls = [];

    await assert.rejects(
      () => mutate(
        {
          operations: [
            { entity: 'campaigns', update: { Id: 333, Status: 'Paused' } },
            { entity: 'keywords', create: { ad_group_id: '444', Text: 'test', MatchType: 'Exact' } }
          ],
          dry_run: false,
          partial_failure: false
        },
        {
          request: async (url, body) => {
            calls.push(url);
            if (url.includes('/Campaigns')) return MOCK_PARTIAL_FAILURE_RESPONSE;
            return MOCK_KEYWORDS_ADD_RESPONSE;
          }
        }
      ),
      /All.*failed/
    );
  });

  test('all operations failed throws error', async () => {
    await assert.rejects(
      () => mutate(
        {
          operations: [
            { entity: 'campaigns', update: { Id: 333, DailyBudget: -5 } }
          ],
          dry_run: false
        },
        {
          request: async () => MOCK_PARTIAL_FAILURE_RESPONSE
        }
      ),
      /All.*failed/
    );
  });

  test('handles API request failure gracefully', async () => {
    await assert.rejects(
      () => mutate(
        {
          operations: [
            { entity: 'campaigns', create: { Name: 'Test' } }
          ],
          dry_run: false
        },
        {
          request: async () => { throw new Error('Network timeout'); }
        }
      ),
      /All.*failed/
    );
  });

  test('uses account_id from params over env', async () => {
    let capturedContext = null;

    await mutate(
      {
        account_id: '999',
        operations: [{ entity: 'campaigns', update: { Id: 333, Status: 'Paused' } }],
        dry_run: false
      },
      {
        request: async (_url, _body, context) => {
          capturedContext = context;
          return MOCK_UPDATE_RESPONSE;
        }
      }
    );

    assert.equal(capturedContext.accountId, '999');
  });

  test('response format matches expected structure', async () => {
    const result = await mutate(
      {
        operations: [{ entity: 'campaigns', update: { Id: 333, Status: 'Paused' } }],
        dry_run: false
      },
      {
        request: async () => MOCK_UPDATE_RESPONSE
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.success, true);
    assert.ok(payload.summary);
    assert.ok(Array.isArray(payload.data));
    assert.ok(payload.metadata);
    assert.equal(typeof payload.metadata.succeeded, 'number');
    assert.equal(typeof payload.metadata.failed, 'number');
    assert.ok(payload.metadata.accountId);
    assert.ok(payload.metadata.customerId);
  });

  test('negative keyword create with partial errors returns mixed results', async () => {
    const result = await mutate(
      {
        operations: [
          { entity: 'negative_keywords', create: { entity_id: '333', entity_type: 'Campaign', Text: 'free', MatchType: 'Phrase' } },
          { entity: 'negative_keywords', create: { entity_id: '333', entity_type: 'Campaign', Text: 'bad', MatchType: 'Phrase' } }
        ],
        dry_run: false
      },
      {
        request: async () => MOCK_NEGATIVE_KW_PARTIAL_ERROR_RESPONSE
      }
    );

    const payload = parseResult(result);
    assert.equal(payload.metadata.succeeded, 1);
    assert.equal(payload.metadata.failed, 1);
    assert.equal(payload.data[0].success, true);
    assert.equal(payload.data[0].id, '111');
    assert.equal(payload.data[1].success, false);
    assert.equal(payload.data[1].error.code, 4802);
  });

  test('results sorted by original index', async () => {
    const result = await mutate(
      {
        operations: [
          { entity: 'keywords', create: { ad_group_id: '444', Text: 'kw1', MatchType: 'Exact' } },
          { entity: 'campaigns', update: { Id: 333, Status: 'Paused' } },
          { entity: 'keywords', create: { ad_group_id: '444', Text: 'kw2', MatchType: 'Phrase' } }
        ],
        dry_run: false
      },
      {
        request: async (url) => {
          if (url.includes('/Campaigns')) return MOCK_UPDATE_RESPONSE;
          return MOCK_KEYWORDS_ADD_RESPONSE;
        }
      }
    );

    const payload = parseResult(result);
    const indices = payload.data.map((r) => r.index);
    assert.deepEqual(indices, [0, 1, 2]);
  });
});
