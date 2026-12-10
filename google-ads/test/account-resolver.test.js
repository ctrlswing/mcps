import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearAuthCaches,
  getCredentialCacheKey,
  getClientCacheKey,
  initializeGoogleAdsClient,
  resolveCustomerRouting,
  withResolvedCustomer,
} from '../server/auth.js';
import {
  mapWithConcurrency,
  normalizeCustomerStatus,
  isClosedOrCanceledStatus,
  isSuspendedStatus,
  isPermissionError,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_WALK_CONCURRENCY,
} from '../server/utils/account-resolver.js';
import { listAccounts } from '../server/tools/list-accounts.js';
import { runGaqlQuery } from '../server/tools/gaql-query.js';
import { proposeChanges } from '../server/tools/propose-changes.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  clearAuthCaches();
  process.env.GOOGLE_ADS_CLIENT_ID = 'client-a';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'secret-a';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'refresh-a';
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID;
});

afterEach(() => {
  clearAuthCaches();
  process.env = { ...originalEnv };
});

describe('Credential-keyed caching', () => {
  test('caches GoogleAdsApi clients per credential set instead of a single global', () => {
    const clientA1 = initializeGoogleAdsClient({
      client_id: 'cid-A',
      client_secret: 'sec-A',
      refresh_token: 'ref-A',
    });
    const clientA2 = initializeGoogleAdsClient({
      client_id: 'cid-A',
      client_secret: 'sec-A',
      refresh_token: 'ref-A',
    });
    const clientB = initializeGoogleAdsClient({
      client_id: 'cid-B',
      client_secret: 'sec-B',
      refresh_token: 'ref-B',
    });

    assert.strictEqual(clientA1, clientA2);
    assert.notStrictEqual(clientA1, clientB);
    assert.notEqual(
      getClientCacheKey({ client_id: 'cid-A', client_secret: 'sec-A', developer_token: '' }),
      getClientCacheKey({ client_id: 'cid-B', client_secret: 'sec-B', developer_token: '' })
    );
  });

  test('isolates account resolver caches between different refresh tokens', async () => {
    const keyA = getCredentialCacheKey({ client_id: 'c', client_secret: 's', refresh_token: 'token-user-A' });
    const keyB = getCredentialCacheKey({ client_id: 'c', client_secret: 's', refresh_token: 'token-user-B' });
    assert.notEqual(keyA, keyB);

    const makeDeps = (mccId) => ({
      listAccessibleCustomers: async () => ({ resource_names: [`customers/${mccId}`] }),
      createCustomerClient: () => ({
        query: async () => [
          { customer_client: { id: mccId, descriptive_name: `MCC ${mccId}`, manager: true, status: 'ENABLED', level: 0 } },
          { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
        ],
      }),
    });

    const resA = await resolveCustomerRouting(
      { customerId: '5555555555', credentials: { client_id: 'c', client_secret: 's', refresh_token: 'token-user-A' } },
      makeDeps('1111111111')
    );
    const resB = await resolveCustomerRouting(
      { customerId: '5555555555', credentials: { client_id: 'c', client_secret: 's', refresh_token: 'token-user-B' } },
      makeDeps('2222222222')
    );

    assert.equal(resA.loginCustomerId, '1111111111');
    assert.equal(resB.loginCustomerId, '2222222222');
  });
});

describe('Account resolver 4-step routing', () => {
  test('step 1: explicit login_customer_id is forced without any discovery queries', async () => {
    let listCalled = 0;
    let queryCalled = 0;

    const res = await resolveCustomerRouting(
      { customerId: '555-555-5555', explicitLoginCustomerId: '111-111-1111' },
      {
        listAccessibleCustomers: async () => { listCalled++; return { resource_names: [] }; },
        createCustomerClient: () => ({
          query: async () => { queryCalled++; return []; },
        }),
      }
    );

    assert.equal(res.loginCustomerId, '1111111111');
    assert.equal(res.source, 'explicit');
    assert.equal(listCalled, 0);
    assert.equal(queryCalled, 0);
  });

  test('step 2: preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID checks its hierarchy first in 1 query before wider search', async () => {
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1111111111';
    let listCalled = 0;
    const queriedRoots = [];

    const res = await resolveCustomerRouting(
      { customerId: '5555555555' },
      {
        listAccessibleCustomers: async () => { listCalled++; return { resource_names: [] }; },
        createCustomerClient: (cid, lid) => {
          queriedRoots.push({ cid, lid });
          return {
            query: async () => [
              { customer_client: { id: '1111111111', descriptive_name: 'Preferred MCC', manager: true, status: 'ENABLED', level: 0 } },
              { customer_client: { id: '5555555555', descriptive_name: 'Client 5', manager: false, status: 'ENABLED', level: 1 } },
            ],
          };
        },
      }
    );

    assert.equal(res.loginCustomerId, '1111111111');
    assert.equal(res.source, 'preferred_env');
    assert.equal(listCalled, 0);
    assert.deepEqual(queriedRoots, [{ cid: '1111111111', lid: '1111111111' }]);
  });

  test('step 2 -> step 3: falls through to wider search when customer is outside preferred MCC', async () => {
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1111111111';
    let listCalled = 0;

    const hierarchies = {
      '1111111111': [
        { customer_client: { id: '1111111111', descriptive_name: 'Preferred MCC', manager: true, status: 'ENABLED', level: 0 } },
        { customer_client: { id: '3333333333', descriptive_name: 'Other Client', manager: false, status: 'ENABLED', level: 1 } },
      ],
      '2222222222': [
        { customer_client: { id: '2222222222', descriptive_name: 'Second MCC', manager: true, status: 'ENABLED', level: 0 } },
        { customer_client: { id: '5555555555', descriptive_name: 'Target Client', manager: false, status: 'ENABLED', level: 1 } },
      ],
    };

    const res = await resolveCustomerRouting(
      { customerId: '5555555555' },
      {
        listAccessibleCustomers: async () => {
          listCalled++;
          return { resource_names: ['customers/1111111111', 'customers/2222222222'] };
        },
        createCustomerClient: (cid) => ({
          query: async () => hierarchies[cid] || [],
        }),
      }
    );

    assert.equal(listCalled, 1);
    assert.equal(res.loginCustomerId, '2222222222');
    assert.equal(res.source, 'hierarchy');
  });

  test('step 3: nested sub-MCC inside one top-level hierarchy is NOT ambiguous', async () => {
    const hierarchies = {
      '1000000000': [
        { customer_client: { id: '1000000000', descriptive_name: 'Parent MCC', manager: true, status: 'ENABLED', level: 0 } },
        { customer_client: { id: '1100000000', descriptive_name: 'Child Sub-MCC', manager: true, status: 'ENABLED', level: 1 } },
        { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 2 } },
      ],
      '1100000000': [
        { customer_client: { id: '1100000000', descriptive_name: 'Child Sub-MCC', manager: true, status: 'ENABLED', level: 0 } },
        { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
      ],
    };

    const res = await resolveCustomerRouting(
      { customerId: '5555555555' },
      {
        listAccessibleCustomers: async () => ({
          resource_names: ['customers/1000000000', 'customers/1100000000'],
        }),
        createCustomerClient: (cid) => ({
          query: async () => hierarchies[cid] || [],
        }),
      }
    );

    assert.equal(res.loginCustomerId, '1000000000');
    assert.equal(res.source, 'hierarchy');
  });

  test('step 3: refuses when two separate top-level MCCs reach the customer and lists both candidates', async () => {
    const hierarchies = {
      '1000000000': [
        { customer_client: { id: '1000000000', descriptive_name: 'Agency Alpha', manager: true, status: 'ENABLED', level: 0 } },
        { customer_client: { id: '5555555555', descriptive_name: 'Shared Client', manager: false, status: 'ENABLED', level: 1 } },
      ],
      '2000000000': [
        { customer_client: { id: '2000000000', descriptive_name: 'Agency Beta', manager: true, status: 'ENABLED', level: 0 } },
        { customer_client: { id: '5555555555', descriptive_name: 'Shared Client', manager: false, status: 'ENABLED', level: 1 } },
      ],
    };

    await assert.rejects(
      () => resolveCustomerRouting(
        { customerId: '5555555555' },
        {
          listAccessibleCustomers: async () => ({
            resource_names: ['customers/1000000000', 'customers/2000000000'],
          }),
          createCustomerClient: (cid) => ({
            query: async () => hierarchies[cid] || [],
          }),
        }
      ),
      /Ambiguous login_customer_id.*1000000000 \(Agency Alpha\).*2000000000 \(Agency Beta\)/
    );
  });

  test('step 4: resolves direct access when account is directly accessible and not under an MCC', async () => {
    const res = await resolveCustomerRouting(
      { customerId: '5555555555' },
      {
        listAccessibleCustomers: async () => ({ resource_names: ['customers/5555555555'] }),
        createCustomerClient: () => ({
          query: async () => [
            { customer_client: { id: '5555555555', descriptive_name: 'Direct Account', manager: false, status: 'ENABLED', level: 0 } },
          ],
        }),
      }
    );

    assert.equal(res.loginCustomerId, null);
    assert.equal(res.source, 'direct');
  });

  test('refreshes cache once on permission error, then refuses (never silently retries through a different MCC); next call uses refreshed route', async () => {
    let phase = 1;
    let discoveryCalls = 0;
    const attemptedLoginIds = [];

    const deps = {
      listAccessibleCustomers: async () => {
        discoveryCalls++;
        return {
          resource_names: phase === 1
            ? ['customers/1111111111']
            : ['customers/1111111111', 'customers/2222222222'],
        };
      },
      createCustomerClient: (cid, lid) => ({
        query: async (q) => {
          if (q.includes('FROM customer_client')) {
            if (cid === '1111111111') {
              return phase === 1
                ? [
                    { customer_client: { id: '1111111111', descriptive_name: 'Old MCC', manager: true, status: 'ENABLED', level: 0 } },
                    { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
                  ]
                : [
                    { customer_client: { id: '1111111111', descriptive_name: 'Old MCC', manager: true, status: 'ENABLED', level: 0 } },
                  ];
            }
            return [
              { customer_client: { id: '2222222222', descriptive_name: 'New MCC', manager: true, status: 'ENABLED', level: 0 } },
              { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
            ];
          }
          attemptedLoginIds.push(lid);
          if (lid === '1111111111') {
            const err = new Error('User does not have permission');
            err.errors = [{ error_code: { authorization_error: 'USER_PERMISSION_DENIED' }, message: 'USER_PERMISSION_DENIED' }];
            throw err;
          }
          return [{ campaign: { id: '99' } }];
        },
      }),
    };

    // Prime cache in phase 1 (account under 1111111111)
    const initial = await resolveCustomerRouting({ customerId: '5555555555' }, deps);
    assert.equal(initial.loginCustomerId, '1111111111');
    assert.equal(discoveryCalls, 1);

    // Account moves to 2222222222 in phase 2
    phase = 2;

    // First call hits permission error, refreshes cache once, and REFUSES (does NOT silently re-run on 2222222222)
    await assert.rejects(
      () => withResolvedCustomer(
        { customerId: '5555555555' },
        (customer) => customer.query('SELECT campaign.id FROM campaign'),
        deps
      ),
      /Routing cache refreshed.*2222222222/
    );
    assert.equal(discoveryCalls, 2); // refreshed once
    assert.deepEqual(attemptedLoginIds, ['1111111111']); // did NOT auto-execute on new MCC

    // Explicit follow-up call immediately uses the refreshed route without another discovery
    const { result, resolution } = await withResolvedCustomer(
      { customerId: '5555555555' },
      (customer) => customer.query('SELECT campaign.id FROM campaign'),
      deps
    );
    assert.equal(discoveryCalls, 2); // served from refreshed cache
    assert.deepEqual(attemptedLoginIds, ['1111111111', '2222222222']);
    assert.equal(resolution.loginCustomerId, '2222222222');
    assert.equal(resolution.source, 'hierarchy');
    assert.deepEqual(result, [{ campaign: { id: '99' } }]);
  });

  test('refuses after refreshing cache once if permission error persists on same MCC', async () => {
    let discoveryCalls = 0;
    let opCalls = 0;

    const deps = {
      listAccessibleCustomers: async () => {
        discoveryCalls++;
        return { resource_names: ['customers/1111111111'] };
      },
      createCustomerClient: () => ({
        query: async () => [
          { customer_client: { id: '1111111111', descriptive_name: 'MCC', manager: true, status: 'ENABLED', level: 0 } },
          { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
        ],
      }),
    };

    await assert.rejects(
      () => withResolvedCustomer(
        { customerId: '5555555555' },
        async () => {
          opCalls++;
          throw {
            errors: [{ error_code: { authorization_error: 'USER_PERMISSION_DENIED' }, message: 'Permission denied' }],
          };
        },
        deps
      ),
      (err) => isPermissionError(err)
    );

    assert.equal(discoveryCalls, 2); // initial + 1 refresh
    assert.equal(opCalls, 1); // does not loop
  });

  test('step 2: refuses immediately when preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID returns PERMISSION_DENIED (does NOT fall through to another MCC)', async () => {
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1111111111';
    let listCalled = 0;

    await assert.rejects(
      () => resolveCustomerRouting(
        { customerId: '5555555555' },
        {
          listAccessibleCustomers: async () => {
            listCalled++;
            return { resource_names: ['customers/1111111111', 'customers/2222222222'] };
          },
          createCustomerClient: (cid) => ({
            query: async () => {
              if (cid === '1111111111') {
                const err = new Error('PERMISSION_DENIED on preferred MCC');
                err.code = 7;
                throw err;
              }
              return [
                { customer_client: { id: '2222222222', descriptive_name: 'Other MCC', manager: true, status: 'ENABLED', level: 0 } },
                { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
              ];
            },
          }),
        }
      ),
      /Permission denied while checking preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID 1111111111/
    );
    assert.equal(listCalled, 0, 'Must NOT fall through to wider discovery after preferred-MCC permission error');
  });

  test('step 3: refuses when another accessible root fails discovery so ambiguity cannot be concealed', async () => {
    await assert.rejects(
      () => resolveCustomerRouting(
        { customerId: '5555555555' },
        {
          listAccessibleCustomers: async () => ({
            resource_names: ['customers/1000000000', 'customers/2000000000'],
          }),
          createCustomerClient: (cid) => ({
            query: async () => {
              if (cid === '1000000000') {
                return [
                  { customer_client: { id: '1000000000', descriptive_name: 'Agency Alpha', manager: true, status: 'ENABLED', level: 0 } },
                  { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
                ];
              }
              const err = new Error('PERMISSION_DENIED on second MCC');
              err.code = 7;
              throw err;
            },
          }),
        }
      ),
      /Could not safely resolve login_customer_id.*failed roots: 2000000000.*Found candidate MCC 1000000000/
    );
  });
});

describe('list_accounts rebuilt on listAccessibleCustomers', () => {
  test('walks reachable MCCs with limited concurrency, tolerates single-root failures, omits closed/canceled by default', async () => {
    let active = 0;
    let maxActive = 0;

    const roots = ['1000000001', '1000000002', '1000000003', '1000000004', '1000000005'];

    const deps = {
      concurrency: 2,
      listAccessibleCustomers: async () => ({
        resource_names: roots.map(id => `customers/${id}`),
      }),
      createCustomerClient: (cid) => ({
        query: async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(r => setTimeout(r, 15));
          active--;

          if (cid === '1000000002') {
            throw new Error(`CUSTOMER_NOT_ENABLED using ${process.env.GOOGLE_ADS_REFRESH_TOKEN}`);
          }
          if (cid === '1000000001') {
            return [
              { customer_client: { id: '1000000001', descriptive_name: 'Main MCC', manager: true, status: 2, currency_code: 'USD', time_zone: 'America/New_York', level: 0 } },
              { customer_client: { id: '2000000001', descriptive_name: 'Active Client', manager: false, status: 2, currency_code: 'USD', time_zone: 'America/New_York', level: 1 } },
              { customer_client: { id: '2000000002', descriptive_name: 'Canceled Client', manager: false, status: 3, currency_code: 'USD', time_zone: 'America/New_York', level: 1 } },
              { customer_client: { id: '2000000003', descriptive_name: 'Closed Client', manager: false, status: 'CLOSED', currency_code: 'USD', time_zone: 'America/New_York', level: 1 } },
            ];
          }
          return [
            { customer_client: { id: cid, descriptive_name: `Direct ${cid}`, manager: false, status: 'ENABLED', currency_code: 'EUR', time_zone: 'Europe/London', level: 0 } },
          ];
        },
      }),
    };

    const resDefault = await listAccounts({}, deps);
    assert.equal(resDefault.isError, undefined);
    assert.ok(maxActive <= 2, `Expected concurrency <= 2, observed ${maxActive}`);

    const body = JSON.parse(resDefault.content[0].text);
    assert.equal(body.success, true);
    assert.equal(body.metadata.login_customer_source, 'accessible_customers');
    assert.equal(body.metadata.closedExcluded, 2);
    assert.equal(body.metadata.failedRoots.length, 1);
    assert.equal(body.metadata.failedRoots[0].id, '1000000002');
    assert.equal(resDefault.content[0].text.includes(process.env.GOOGLE_ADS_REFRESH_TOKEN), false);

    // Should include Active Client + 3 direct enabled accounts (excluding MCC, closed, canceled)
    const ids = body.data.map(a => a.id);
    assert.deepEqual(ids, ['1000000003', '1000000004', '1000000005', '2000000001']);
    assert.equal(body.data.find(a => a.id === '2000000001').login_customer_id, '1000000001');
    assert.equal(body.data.find(a => a.id === '2000000001').status, 'ENABLED');

    // Now ask for managers + closed accounts
    const resAll = await listAccounts({ include_manager_accounts: true, include_closed_accounts: true }, deps);
    const bodyAll = JSON.parse(resAll.content[0].text);
    const allIds = bodyAll.data.map(a => a.id);
    assert.ok(allIds.includes('1000000001'));
    assert.ok(allIds.includes('2000000002'));
    assert.ok(allIds.includes('2000000003'));
    assert.equal(bodyAll.data.find(a => a.id === '2000000002').status, 'CANCELED');
    assert.equal(bodyAll.data.find(a => a.id === '2000000003').status, 'CLOSED');
  });

  test('supports explicit login_customer_id parameter', async () => {
    const res = await listAccounts(
      { login_customer_id: '111-222-3333', include_manager_accounts: true },
      {
        createCustomerClient: (cid, lid) => {
          assert.equal(cid, '1112223333');
          assert.equal(lid, '1112223333');
          return {
            query: async () => [
              { customer_client: { id: '1112223333', descriptive_name: 'MCC', manager: true, status: 'ENABLED', level: 0 } },
              { customer_client: { id: '4445556666', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
            ],
          };
        },
      }
    );

    const body = JSON.parse(res.content[0].text);
    assert.equal(body.metadata.login_customer_id, '1112223333');
    assert.equal(body.metadata.login_customer_source, 'explicit');
    assert.equal(body.data.length, 2);
  });
});

describe('Routing metadata in query and propose_changes responses', () => {
  test('query includes resolved login_customer_id and source in metadata', async () => {
    const res = await runGaqlQuery(
      { customer_id: '5555555555', query: 'SELECT campaign.id FROM campaign' },
      {
        listAccessibleCustomers: async () => ({ resource_names: ['customers/1111111111'] }),
        createCustomerClient: (cid) => ({
          query: async (q) => {
            if (q.includes('FROM customer_client')) {
              return [
                { customer_client: { id: '1111111111', descriptive_name: 'MCC', manager: true, status: 'ENABLED', level: 0 } },
                { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
              ];
            }
            return [{ campaign: { id: '1' } }];
          },
        }),
      }
    );

    const body = JSON.parse(res.content[0].text);
    assert.equal(body.metadata.login_customer_id, '1111111111');
    assert.equal(body.metadata.login_customer_source, 'hierarchy');
  });

  test('propose_changes includes resolved login_customer_id and source', async () => {
    const res = await proposeChanges(
      {
        customer_id: '5555555555',
        operations: [
          { entity: 'campaign', operation: 'update', resource: { resource_name: 'customers/5555555555/campaigns/1', status: 'PAUSED' } },
        ],
      },
      {
        listAccessibleCustomers: async () => ({ resource_names: ['customers/1111111111'] }),
        createCustomerClient: () => ({
          query: async (q) => {
            if (q.includes('FROM customer_client')) {
              return [
                { customer_client: { id: '1111111111', descriptive_name: 'MCC', manager: true, status: 'ENABLED', level: 0 } },
                { customer_client: { id: '5555555555', descriptive_name: 'Client', manager: false, status: 'ENABLED', level: 1 } },
              ];
            }
            return [{ campaign: { resource_name: 'customers/5555555555/campaigns/1', status: 'ENABLED' } }];
          },
          mutateResources: async () => ({ mutate_operation_responses: [], partial_failure_error: null }),
        }),
      }
    );

    const body = JSON.parse(res.content[0].text);
    assert.equal(body.login_customer_id, '1111111111');
    assert.equal(body.login_customer_source, 'hierarchy');
    assert.equal(res.structuredContent.login_customer_id, '1111111111');
    assert.equal(res.structuredContent.login_customer_source, 'hierarchy');
  });
});

describe('Utility helpers', () => {
  test('DEFAULT_CACHE_TTL_MS is 60 minutes and list_accounts refresh=true bypasses cache', async () => {
    assert.equal(DEFAULT_CACHE_TTL_MS, 60 * 60 * 1000);

    let listCalls = 0;
    const deps = {
      listAccessibleCustomers: async () => {
        listCalls++;
        return { resource_names: ['customers/1000000001'] };
      },
      createCustomerClient: () => ({
        query: async () => [
          { customer_client: { id: '1000000001', descriptive_name: 'Direct', manager: false, status: 'ENABLED', level: 0 } },
        ],
      }),
    };

    await listAccounts({}, deps);
    await listAccounts({}, deps);
    assert.equal(listCalls, 1);

    await listAccounts({ refresh: true }, deps);
    assert.equal(listCalls, 2);
  });

  test('normalizeCustomerStatus, isClosedOrCanceledStatus, and isSuspendedStatus handle numeric and string statuses', () => {
    assert.equal(normalizeCustomerStatus(2), 'ENABLED');
    assert.equal(normalizeCustomerStatus(3), 'CANCELED');
    assert.equal(normalizeCustomerStatus(4), 'SUSPENDED');
    assert.equal(normalizeCustomerStatus(5), 'CLOSED');
    assert.equal(isClosedOrCanceledStatus(3), true);
    assert.equal(isClosedOrCanceledStatus(5), true);
    assert.equal(isClosedOrCanceledStatus('CANCELLED'), true);
    assert.equal(isClosedOrCanceledStatus('ENABLED'), false);
    assert.equal(isSuspendedStatus(4), true);
    assert.equal(isSuspendedStatus('SUSPENDED'), true);
    assert.equal(isSuspendedStatus('ENABLED'), false);
    assert.equal(DEFAULT_WALK_CONCURRENCY, 8);
  });

  test('skips redundant customer_client queries for non-manager accounts already discovered under an MCC while preserving ambiguity detection', async () => {
    const queriedRootIds = [];
    const childIds = Array.from({ length: 12 }, (_, i) => String(3000000001 + i));

    const deps = {
      concurrency: 1, // deterministic sequential walk: MCC 1 runs first, then its 12 children, then MCC 2, then standalone direct
      listAccessibleCustomers: async () => ({
        resource_names: [
          'customers/1000000001', // MCC 1
          ...childIds.map(id => `customers/${id}`), // 12 non-manager clients under MCC 1
          'customers/1000000002', // MCC 2 (also owns child 0 -> must still detect ambiguity!)
          'customers/4000000001', // standalone direct account (not under any MCC -> must still be queried!)
        ],
      }),
      createCustomerClient: (cid) => ({
        query: async () => {
          queriedRootIds.push(cid);
          if (cid === '1000000001') {
            return [
              { customer_client: { id: '1000000001', descriptive_name: 'MCC 1', manager: true, status: 'ENABLED', level: 0 } },
              ...childIds.map(id => ({
                customer_client: { id, descriptive_name: `Client ${id}`, manager: false, status: 'ENABLED', level: 1 },
              })),
            ];
          }
          if (cid === '1000000002') {
            return [
              { customer_client: { id: '1000000002', descriptive_name: 'MCC 2', manager: true, status: 'ENABLED', level: 0 } },
              { customer_client: { id: childIds[0], descriptive_name: `Client ${childIds[0]}`, manager: false, status: 'ENABLED', level: 1 } },
            ];
          }
          return [
            { customer_client: { id: cid, descriptive_name: `Standalone ${cid}`, manager: false, status: 'ENABLED', level: 0 } },
          ];
        },
      }),
    };

    const res = await listAccounts({}, deps);
    assert.equal(res.isError, undefined);
    // Only queried the 2 MCCs + 1 standalone direct account (skipped all 12 redundant client root queries!)
    assert.deepEqual(queriedRootIds, ['1000000001', '1000000002', '4000000001']);

    const body = JSON.parse(res.content[0].text);
    assert.equal(body.data.length, 13); // 12 children + 1 standalone
    const sharedClient = body.data.find(a => a.id === childIds[0]);
    assert.deepEqual(sharedClient.candidate_login_customer_ids, ['1000000001', '1000000002']);

    // Routing for the shared client must still refuse as ambiguous
    await assert.rejects(
      () => resolveCustomerRouting({ customerId: childIds[0] }, deps),
      /Ambiguous login_customer_id.*1000000001.*1000000002/
    );
  });

  test('list_accounts omits SUSPENDED accounts by default with explicit summary/metadata counts and includes them when include_suspended_accounts=true', async () => {
    const deps = {
      listAccessibleCustomers: async () => ({ resource_names: ['customers/1000000001'] }),
      createCustomerClient: () => ({
        query: async () => [
          { customer_client: { id: '1000000001', descriptive_name: 'Agency MCC', manager: true, status: 2, level: 0 } },
          { customer_client: { id: '2000000001', descriptive_name: 'Active Shop', manager: false, status: 2, level: 1 } },
          { customer_client: { id: '2000000002', descriptive_name: 'Done - Old Client', manager: false, status: 4, level: 1 } },
          { customer_client: { id: '2000000003', descriptive_name: 'Done - Another', manager: false, status: 'SUSPENDED', level: 1 } },
          { customer_client: { id: '2000000004', descriptive_name: 'Closed Client', manager: false, status: 5, level: 1 } },
        ],
      }),
    };

    const resDefault = await listAccounts({}, deps);
    const bodyDefault = JSON.parse(resDefault.content[0].text);
    assert.deepEqual(bodyDefault.data.map(a => a.id), ['2000000001']);
    assert.equal(bodyDefault.metadata.suspendedExcluded, 2);
    assert.equal(bodyDefault.metadata.closedExcluded, 1);
    assert.match(bodyDefault.summary, /2 suspended, 1 closed\/canceled omitted/);

    const resWithSuspended = await listAccounts({ include_suspended_accounts: true }, deps);
    const bodySusp = JSON.parse(resWithSuspended.content[0].text);
    assert.deepEqual(bodySusp.data.map(a => a.id), ['2000000001', '2000000002', '2000000003']);
    assert.equal(bodySusp.metadata.suspendedExcluded, 0);
    assert.equal(bodySusp.metadata.closedExcluded, 1);
  });

  test('mapWithConcurrency preserves input order', async () => {
    const out = await mapWithConcurrency([3, 1, 2], 2, async (x) => {
      await new Promise(r => setTimeout(r, x * 5));
      return x * 10;
    });
    assert.deepEqual(out, [30, 10, 20]);
  });

  test('failed forceRefresh evicts previously cached preferredHierarchies entry for the failed root', async () => {
    let revokeMcc = false;
    const deps = {
      listAccessibleCustomers: async () => ({ resource_names: ['customers/1000000001'] }),
      createCustomerClient: () => ({
        query: async () => {
          if (revokeMcc) {
            const err = new Error('USER_PERMISSION_DENIED');
            err.code = 7;
            throw err;
          }
          return [
            { customer_client: { id: '1000000001', descriptive_name: 'Agency MCC', manager: true, status: 'ENABLED', level: 0 } },
            { customer_client: { id: '2000000001', descriptive_name: 'Client A', manager: false, status: 'ENABLED', level: 1 } },
          ];
        },
      }),
    };

    // 1. Initial discovery caches MCC 1000000001 in preferredHierarchies
    const first = await listAccounts({}, deps);
    assert.equal(JSON.parse(first.content[0].text).data.length, 1);

    // 2. Access is revoked and user forces refresh via list_accounts({ refresh: true })
    revokeMcc = true;
    await listAccounts({ refresh: true }, deps);

    // 3. Subsequent routing with preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID=1000000001 must NOT
    // serve stale cached preferredHierarchies; it must re-query and fail with PERMISSION_DENIED.
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1000000001';
    await assert.rejects(
      () => resolveCustomerRouting({ customerId: '2000000001' }, deps),
      /Permission denied while checking preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID 1000000001/
    );
  });
});
