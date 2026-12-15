/**
 * Tests for production auth.js functions: validateEnvironment, initializeGoogleAdsClient,
 * getCustomerClient, and resolveCustomerRouting.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateEnvironment,
  initializeGoogleAdsClient,
  getCustomerClient,
  resolveCustomerRouting,
  clearAuthCaches,
} from '../server/auth.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  clearAuthCaches();
  process.env.GOOGLE_ADS_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'test-client-secret';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'test-refresh-token';
  process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1111111111';
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
});

afterEach(() => {
  clearAuthCaches();
  process.env = { ...originalEnv };
});

describe('validateEnvironment', () => {
  test('passes with OAuth credentials alone (developer token optional post-Sept 2026)', () => {
    const result = validateEnvironment();
    assert.strictEqual(result.valid, true);
    assert.deepStrictEqual(result.missing, []);
  });

  test('passes when legacy GOOGLE_ADS_DEVELOPER_TOKEN is also present', () => {
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'legacy-dev-token';
    const result = validateEnvironment();
    assert.strictEqual(result.valid, true);
    assert.deepStrictEqual(result.missing, []);
  });

  test('reports missing OAuth credentials without requiring developer token', () => {
    delete process.env.GOOGLE_ADS_CLIENT_ID;
    delete process.env.GOOGLE_ADS_CLIENT_SECRET;
    delete process.env.GOOGLE_ADS_REFRESH_TOKEN;

    const result = validateEnvironment();
    assert.strictEqual(result.valid, false);
    assert.deepStrictEqual(result.missing, [
      'GOOGLE_ADS_CLIENT_ID',
      'GOOGLE_ADS_CLIENT_SECRET',
      'GOOGLE_ADS_REFRESH_TOKEN',
    ]);
  });
});

describe('initializeGoogleAdsClient and getCustomerClient', () => {
  test('initializes with empty string developer_token when env var is omitted and disables Mutate gRPC retries', () => {
    const client = initializeGoogleAdsClient();
    assert.strictEqual(client.options.client_id, 'test-client-id');
    assert.strictEqual(client.options.client_secret, 'test-client-secret');
    assert.strictEqual(client.options.developer_token, '');
    assert.ok(client.options.grpc_channel_options?.clientConfig);
  });

  test('getCustomerClient sets login-customer-id header only when explicitly passed (never implicitly falls back to env var)', () => {
    const withLogin = getCustomerClient('555-555-5555', '222-222-2222');
    assert.strictEqual(withLogin.credentials.customer_id, '5555555555');
    assert.strictEqual(withLogin.credentials.login_customer_id, '2222222222');
    assert.strictEqual(withLogin.callHeaders['login-customer-id'], '2222222222');

    const direct = getCustomerClient('555-555-5555', null);
    assert.strictEqual(direct.credentials.customer_id, '5555555555');
    assert.strictEqual(direct.credentials.login_customer_id, undefined);
    assert.strictEqual('login-customer-id' in direct.callHeaders, false);
  });
});

describe('resolveCustomerRouting production precedence', () => {
  test('explicit login_customer_id takes precedence over GOOGLE_ADS_LOGIN_CUSTOMER_ID without querying', async () => {
    let queries = 0;
    const res = await resolveCustomerRouting(
      { customerId: '5555555555', explicitLoginCustomerId: '2222222222' },
      {
        listAccessibleCustomers: async () => { queries++; return { resource_names: [] }; },
        createCustomerClient: () => ({ query: async () => { queries++; return []; } }),
      }
    );
    assert.strictEqual(res.loginCustomerId, '2222222222');
    assert.strictEqual(res.source, 'explicit');
    assert.strictEqual(queries, 0);
  });

  test('uses preferred GOOGLE_ADS_LOGIN_CUSTOMER_ID when customer is inside its hierarchy', async () => {
    const res = await resolveCustomerRouting(
      { customerId: '5555555555' },
      {
        listAccessibleCustomers: async () => { throw new Error('Should not run wider discovery'); },
        createCustomerClient: (cid) => ({
          query: async () => [
            { customer_client: { id: cid, manager: true, status: 'ENABLED', level: 0 } },
            { customer_client: { id: '5555555555', manager: false, status: 'ENABLED', level: 1 } },
          ],
        }),
      }
    );
    assert.strictEqual(res.loginCustomerId, '1111111111');
    assert.strictEqual(res.source, 'preferred_env');
  });

  test('resolves direct access when GOOGLE_ADS_LOGIN_CUSTOMER_ID is unset and customer is directly accessible', async () => {
    delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
    const res = await resolveCustomerRouting(
      { customerId: '5555555555' },
      {
        listAccessibleCustomers: async () => ({ resource_names: ['customers/5555555555'] }),
        createCustomerClient: () => ({
          query: async () => [
            { customer_client: { id: '5555555555', manager: false, status: 'ENABLED', level: 0 } },
          ],
        }),
      }
    );
    assert.strictEqual(res.loginCustomerId, null);
    assert.strictEqual(res.source, 'direct');
  });
});
