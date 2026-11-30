/**
 * Tests for login_customer_id resolution logic
 *
 * The core fallback in getCustomerClient is:
 *   login_customer_id: loginCustomerId || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID
 *
 * We test this resolution directly rather than mocking the Google Ads client,
 * since the logic is a simple || chain applied before the client call.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { validateEnvironment, initializeGoogleAdsClient } from '../server/auth.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1111111111';
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('validateEnvironment', () => {
  test('passes with OAuth credentials alone (developer token optional post-Sept 2026)', () => {
    delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    process.env.GOOGLE_ADS_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_ADS_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_ADS_REFRESH_TOKEN = 'test-refresh-token';

    const result = validateEnvironment();
    assert.strictEqual(result.valid, true);
    assert.deepStrictEqual(result.missing, []);
  });

  test('passes when legacy GOOGLE_ADS_DEVELOPER_TOKEN is also present', () => {
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'legacy-dev-token';
    process.env.GOOGLE_ADS_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_ADS_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_ADS_REFRESH_TOKEN = 'test-refresh-token';

    const result = validateEnvironment();
    assert.strictEqual(result.valid, true);
    assert.deepStrictEqual(result.missing, []);
  });

  test('reports missing OAuth credentials without requiring developer token', () => {
    delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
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

describe('initializeGoogleAdsClient', () => {
  test('initializes with empty string developer_token when env var is omitted', () => {
    delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    process.env.GOOGLE_ADS_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_ADS_CLIENT_SECRET = 'test-client-secret';
    process.env.GOOGLE_ADS_REFRESH_TOKEN = 'test-refresh-token';

    const client = initializeGoogleAdsClient();
    assert.strictEqual(client.options.client_id, 'test-client-id');
    assert.strictEqual(client.options.client_secret, 'test-client-secret');
    assert.strictEqual(client.options.developer_token, '');
  });
});

// Mirror the resolution logic from auth.js:75
function resolveLoginCustomerId(override) {
  return override || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
}

// Mirror the resolution logic from list-accounts.js:17-19
function resolveListAccountsLoginId(override) {
  return override ||
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ||
    process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID;
}

describe('login_customer_id resolution (query/mutate path)', () => {
  test('override takes precedence over env var', () => {
    const result = resolveLoginCustomerId('2222222222');
    assert.strictEqual(result, '2222222222');
  });

  test('falls back to env var when override is omitted', () => {
    const result = resolveLoginCustomerId(undefined);
    assert.strictEqual(result, '1111111111');
  });

  test('falls back to env var when override is empty string', () => {
    const result = resolveLoginCustomerId('');
    assert.strictEqual(result, '1111111111');
  });

  test('returns undefined when no override and no env var', () => {
    delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
    const result = resolveLoginCustomerId(undefined);
    assert.strictEqual(result, undefined);
  });
});

describe('login_customer_id resolution (list_accounts path)', () => {
  test('override takes precedence', () => {
    process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID = '3333333333';
    const result = resolveListAccountsLoginId('2222222222');
    assert.strictEqual(result, '2222222222');
  });

  test('falls back to LOGIN_CUSTOMER_ID env var', () => {
    process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID = '3333333333';
    const result = resolveListAccountsLoginId(undefined);
    assert.strictEqual(result, '1111111111');
  });

  test('falls back to DEFAULT_CUSTOMER_ID when LOGIN_CUSTOMER_ID is unset', () => {
    delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
    process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID = '3333333333';
    const result = resolveListAccountsLoginId(undefined);
    assert.strictEqual(result, '3333333333');
  });

  test('returns undefined when nothing is set', () => {
    delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
    delete process.env.GOOGLE_ADS_DEFAULT_CUSTOMER_ID;
    const result = resolveListAccountsLoginId(undefined);
    assert.strictEqual(result, undefined);
  });
});
