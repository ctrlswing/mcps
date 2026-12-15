import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { formatSuccess, formatError, redactSecrets } from '../server/utils/response-format.js';
import { handleToolCall, createServer } from '../server/index.js';
import { ALL_TOOLS, SERVER_INSTRUCTIONS } from '../server/tools/definitions.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.GOOGLE_ADS_CLIENT_ID = 'my-super-client-id-12345';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'GOCSPX-secretValue98765';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = '1//0gRefreshTokenSecretXYZ';
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'devTokenSecretABC123';
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('formatSuccess', () => {
  test('serializes compact JSON without pretty-print newlines', () => {
    const res = formatSuccess({
      summary: 'OK',
      data: [{ id: '1', cost_micros: 1000000 }],
      metadata: { customer_id: '1234567890' },
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.content[0].text.includes('\n'), false);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.success, true);
    assert.equal(parsed.summary, 'OK');
    assert.equal(parsed.metadata.rowCount, 1);
  });
});

describe('formatError and redactSecrets', () => {
  test('returns isError tool result preserving real Google Ads auth and rate-limit error details', () => {
    const authErr = {
      errors: [
        {
          error_code: { authentication_error: 'OAUTH_TOKEN_REVOKED' },
          message: 'OAuth token has been revoked for user.',
        },
      ],
      request_id: 'req-auth-1',
    };

    const res = formatError(authErr);
    assert.equal(res.isError, true);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.success, false);
    assert.match(parsed.error.message, /OAuth token has been revoked/);
    assert.equal(parsed.error.request_id, 'req-auth-1');
    assert.deepEqual(parsed.error.details[0].error_code, { authentication_error: 'OAUTH_TOKEN_REVOKED' });

    const quotaErr = new Error('RESOURCE_EXHAUSTED: Too many requests; retry after 42 seconds (quota)');
    const quotaRes = formatError(quotaErr);
    assert.equal(quotaRes.isError, true);
    const quotaParsed = JSON.parse(quotaRes.content[0].text);
    assert.match(quotaParsed.error.message, /retry after 42 seconds/);
  });

  test('redacts env credentials and OAuth token patterns from errors', () => {
    const leakyErr = {
      message: `Failed with Bearer ya29.a0AfH6SM_LEAKED_ACCESS_TOKEN and client_secret=${process.env.GOOGLE_ADS_CLIENT_SECRET} refresh_token=${process.env.GOOGLE_ADS_REFRESH_TOKEN} dev=${process.env.GOOGLE_ADS_DEVELOPER_TOKEN} id=${process.env.GOOGLE_ADS_CLIENT_ID}`,
      errors: [
        {
          message: `Bad token 1//09OtherRefreshToken in authorization: Bearer ya29.anotherSecret`,
          trigger: { string_value: process.env.GOOGLE_ADS_REFRESH_TOKEN },
        },
      ],
    };

    const res = formatError(leakyErr);
    const text = res.content[0].text;
    assert.equal(res.isError, true);

    for (const secret of [
      process.env.GOOGLE_ADS_CLIENT_ID,
      process.env.GOOGLE_ADS_CLIENT_SECRET,
      process.env.GOOGLE_ADS_REFRESH_TOKEN,
      process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
      'ya29.a0AfH6SM_LEAKED_ACCESS_TOKEN',
      'ya29.anotherSecret',
      '1//09OtherRefreshToken',
    ]) {
      assert.equal(text.includes(secret), false, `Secret leaked in error output: ${secret}`);
    }
    assert.ok(text.includes('[REDACTED]'));
  });

  test('redactSecrets preserves non-secret text', () => {
    const clean = redactSecrets("Unrecognized field 'campaign.bogus' in SELECT clause");
    assert.equal(clean, "Unrecognized field 'campaign.bogus' in SELECT clause");
  });
});

describe('Server tool call error handling, annotations, and instructions', () => {
  test('handleToolCall catches thrown errors and returns isError tool result instead of throwing', async () => {
    const result = await handleToolCall('query', { query: 'SELECT 1' }, {
      handlers: {
        query: async () => {
          throw new Error(`Unexpected failure using ${process.env.GOOGLE_ADS_REFRESH_TOKEN}`);
        },
      },
    });

    assert.equal(result.isError, true);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.success, false);
    assert.match(parsed.error.message, /Unexpected failure/);
    assert.equal(result.content[0].text.includes(process.env.GOOGLE_ADS_REFRESH_TOKEN), false);
  });

  test('handleToolCall returns isError tool result for disabled apply_changes in read-only mode', async () => {
    const result = await handleToolCall('apply_changes', { operations: [], token: 'v1.0.a.b' }, { readOnly: true });
    assert.equal(result.isError, true);
    const parsed = JSON.parse(result.content[0].text);
    assert.match(parsed.error.message, /read-only mode/i);
  });

  test('tools declare readOnlyHint and destructiveHint annotations (propose read-only, apply destructive)', () => {
    const byName = Object.fromEntries(ALL_TOOLS.map(t => [t.name, t]));
    assert.equal('mutate' in byName, false);
    assert.equal(byName.list_accounts.annotations.readOnlyHint, true);
    assert.equal(byName.list_accounts.annotations.destructiveHint, false);
    assert.equal(byName.query.annotations.readOnlyHint, true);
    assert.equal(byName.query.annotations.destructiveHint, false);
    assert.equal(byName.describe_resource.annotations.readOnlyHint, true);
    assert.equal(byName.describe_resource.annotations.destructiveHint, false);
    assert.equal(byName.propose_changes.annotations.readOnlyHint, true);
    assert.equal(byName.propose_changes.annotations.destructiveHint, false);
    assert.ok(byName.propose_changes.outputSchema);
    assert.equal(byName.apply_changes.annotations.readOnlyHint, false);
    assert.equal(byName.apply_changes.annotations.destructiveHint, true);
  });

  test('createServer provides concise server instructions', () => {
    assert.equal(typeof SERVER_INSTRUCTIONS, 'string');
    assert.ok(SERVER_INSTRUCTIONS.length > 20 && SERVER_INSTRUCTIONS.length < 700);
    const server = createServer({ readOnly: true });
    assert.ok(server);
  });
});
