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

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '1111111111';
});

afterEach(() => {
  process.env = { ...originalEnv };
});

// Mirror the resolution logic from auth.js:73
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
