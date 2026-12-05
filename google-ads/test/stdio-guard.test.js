import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleAdsApi } from 'google-ads-api';
import { installStdioLoggingGuard, checkNodeVersion } from '../server/index.js';

const serverEntry = resolve(dirname(fileURLToPath(import.meta.url)), '../server/index.js');

describe('Stdio logging guard', () => {
  test('redirects console.log, console.info, and console.debug to console.error and redacts secrets inside raw objects', () => {
    const stderrMessages = [];
    const fakeConsole = {
      log: () => { throw new Error('stdout log should not be called'); },
      info: () => { throw new Error('stdout info should not be called'); },
      debug: () => { throw new Error('stdout debug should not be called'); },
      error: (...args) => stderrMessages.push(args),
    };

    installStdioLoggingGuard(fakeConsole);

    fakeConsole.log('hello', 1);
    fakeConsole.info('info', 2);
    fakeConsole.debug('debug', 3);
    // Simulate library console.log(err) containing Bearer / refresh tokens inside a nested object
    fakeConsole.log({
      message: 'Auth failed with Bearer SYNTHETIC_TEST_TOKEN',
      config: { refresh_token: '1//0gFAKE_REFRESH_TOKEN', client_secret: 'GOCSPX-FAKE_SECRET_VAL' },
    });

    assert.deepEqual(stderrMessages.slice(0, 3), [
      ['hello 1'],
      ['info 2'],
      ['debug 3'],
    ]);
    const loggedObj = stderrMessages[3][0];
    assert.equal(loggedObj.includes('SYNTHETIC_TEST_TOKEN'), false);
    assert.equal(loggedObj.includes('1//0gFAKE_REFRESH_TOKEN'), false);
    assert.equal(loggedObj.includes('GOCSPX-FAKE_SECRET_VAL'), false);
    assert.match(loggedObj, /\[REDACTED\]/);
  });

  test('server startup writes missing-env errors to stderr and nothing to stdout', () => {
    const result = spawnSync(process.execPath, [serverEntry], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 5000,
    });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Missing required environment variables/);
  });

  test('checkNodeVersion requires Node >=22.12.0', () => {
    assert.equal(checkNodeVersion('18.20.4').supported, false);
    assert.equal(checkNodeVersion('20.19.0').supported, false);
    assert.equal(checkNodeVersion('22.11.9').supported, false);
    assert.equal(checkNodeVersion('22.12.0').supported, true);
    assert.equal(checkNodeVersion('22.14.0').supported, true);
    assert.equal(checkNodeVersion('24.0.0').supported, true);
  });
});

describe('google-ads-api 26.x contract checks', () => {
  test('includes empty sub-objects like manual_cpc: {} in update masks', () => {
    const client = new GoogleAdsApi({
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      developer_token: '',
    });
    const customer = client.Customer({
      customer_id: '1234567890',
      refresh_token: 'test-refresh-token',
    });

    const { request } = customer.buildMutationRequestAndService([
      {
        entity: 'campaign',
        operation: 'update',
        resource: {
          resource_name: 'customers/1234567890/campaigns/111',
          manual_cpc: {},
        },
      },
    ]);

    const paths = request.mutate_operations[0].campaign_operation.update_mask.paths;
    assert.ok(paths.includes('manual_cpc'), `Expected update_mask to include manual_cpc, got: ${JSON.stringify(paths)}`);
  });

  test('exposes googleAdsFields service wrapper on Customer', () => {
    const client = new GoogleAdsApi({
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      developer_token: '',
    });
    const customer = client.Customer({
      customer_id: '',
      refresh_token: 'test-refresh-token',
    });

    assert.equal(typeof customer.googleAdsFields?.searchGoogleAdsFields, 'function');
  });

  test('omits developer-token header when developer_token is empty', () => {
    const client = new GoogleAdsApi({
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      developer_token: '',
    });
    const customer = client.Customer({
      customer_id: '1234567890',
      refresh_token: 'test-refresh-token',
    });

    assert.equal('developer-token' in customer.callHeaders, false);
  });
});
