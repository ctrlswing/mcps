import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { registerPlugin } from '../codex/google-ads/scripts/register.mjs';

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '../codex/google-ads');
const runScript = join(plugin, 'scripts/run.mjs');
const required = {
  GOOGLE_ADS_CLIENT_ID: 'test-client-id',
  GOOGLE_ADS_CLIENT_SECRET: 'test-secret',
  GOOGLE_ADS_REFRESH_TOKEN: 'test-refresh-token',
};

function fixture(t, config) {
  const directory = mkdtempSync(join(tmpdir(), 'google-ads-plugin-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'connection.json');
  if (config !== undefined) writeFileSync(configPath, JSON.stringify(config));
  const env = { PATH: process.env.PATH, GOOGLE_ADS_PLUGIN_CONFIG: configPath };
  return { directory, configPath, env };
}

function run(env, args = ['--check'], input) {
  return spawnSync(process.execPath, [runScript, ...args], { env, input, encoding: 'utf8', timeout: 5000 });
}

test('credential check reports presence without disclosing secrets or account IDs', t => {
  const { env } = fixture(t, { env: { ...required, GOOGLE_ADS_LOGIN_CUSTOMER_ID: '1234567890' } });
  const result = run(env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /required credentials present/);
  for (const value of [...Object.values(required), '1234567890']) {
    assert.ok(!`${result.stdout}${result.stderr}`.includes(value));
  }
});

test('legacy GOOGLE_ADS_DEVELOPER_TOKEN remains accepted as optional', t => {
  const { env } = fixture(t, {
    env: { ...required, GOOGLE_ADS_DEVELOPER_TOKEN: 'legacy-dev-token' },
  });
  const result = run(env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /required credentials present/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes('legacy-dev-token'));
});

test('explicit credential sources cannot inherit another identity', t => {
  const { env } = fixture(t, { env: { GOOGLE_ADS_DEVELOPER_TOKEN: 'selected-token' } });
  const result = run({ ...env, ...required });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing GOOGLE_ADS_CLIENT_ID/);
  assert.equal(result.stdout, '');
});

test('malformed private configuration errors do not expose its contents', t => {
  const { env, configPath } = fixture(t);
  writeFileSync(configPath, '{"env":{"GOOGLE_ADS_REFRESH_TOKEN": "never-print-this-token",bad}}');
  const result = run(env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /JSON syntax/);
  assert.ok(!result.stderr.includes('never-print-this-token'));
  assert.equal(result.stdout, '');
});

test('an explicitly missing config file fails instead of falling back to inherited credentials', t => {
  const { env } = fixture(t);
  const result = run({ ...env, ...required });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot read configuration/);
});

test('ambiguous sources and invalid read-only values fail closed', t => {
  const { env, configPath } = fixture(t, { env: required, launcher: { command: '/bin/echo', args: [] } });
  assert.match(run(env).stderr, /Choose one credential source/);
  writeFileSync(configPath, JSON.stringify({ env: { ...required, GOOGLE_ADS_READ_ONLY: 'TRUE' } }));
  assert.match(run(env).stderr, /GOOGLE_ADS_READ_ONLY must be/);
});

test('named launchers preserve stdio, isolate Google Ads variables, and propagate failure', t => {
  const { directory, env, configPath } = fixture(t);
  const mock = join(directory, 'fake-mcp.mjs');
  writeFileSync(mock, `
    if (Object.keys(process.env).some(key => key.startsWith('GOOGLE_ADS_'))) process.exit(90);
    process.stdin.pipe(process.stdout);
    process.stdin.on('end', () => { process.exitCode = 7; });
  `);
  writeFileSync(configPath, JSON.stringify({ launcher: { command: process.execPath, args: [mock] } }));
  const result = run({ ...env, ...required, GOOGLE_ADS_LOGIN_CUSTOMER_ID: '1234567890' }, [], '{"jsonrpc":"2.0"}\n');
  assert.equal(result.status, 7, result.stderr);
  assert.equal(result.stdout, '{"jsonrpc":"2.0"}\n');
});

test('circular and missing launchers return useful errors without writing protocol output', t => {
  const { env, configPath } = fixture(t, { launcher: { command: process.execPath, args: [runScript] } });
  const recursive = run(env, []);
  assert.equal(recursive.status, 1);
  assert.match(recursive.stderr, /Circular launcher/);
  assert.equal(recursive.stdout, '');
  writeFileSync(configPath, JSON.stringify({ launcher: { command: '/no-such-google-ads-launcher', args: [] } }));
  const missing = run(env, []);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Could not start/);
  assert.equal(missing.stdout, '');
});

test('token signing key and TTL env vars are allowed and never disclosed', t => {
  const { env } = fixture(t, {
    env: {
      ...required,
      GOOGLE_ADS_MCP_TOKEN_KEY: 'super-secret-hmac-key',
      GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS: '600',
    },
  });
  const result = run(env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /required credentials present/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes('super-secret-hmac-key'));
});

test('registration preserves an existing personal catalog and is idempotent', t => {
  const { directory } = fixture(t);
  const catalog = join(directory, '.agents/plugins/marketplace.json');
  mkdirSync(dirname(catalog), { recursive: true });
  const other = { name: 'example', source: { source: 'local', path: './plugins/example' } };
  writeFileSync(catalog, JSON.stringify({ name: 'my-personal', interface: { displayName: 'My catalog' }, plugins: [other] }));
  for (let i = 0; i < 2; i++) {
    assert.equal(registerPlugin(directory).marketplaceName, 'my-personal');
  }
  const current = JSON.parse(readFileSync(catalog, 'utf8'));
  assert.equal(current.plugins.length, 2);
  assert.deepEqual(current.plugins[0], other);
  assert.equal(current.interface.displayName, 'My catalog');
  assert.equal(realpathSync(join(directory, 'plugins/google-ads')), realpathSync(plugin));
});

test('registration refuses conflicting marketplace entries without changing the catalog', t => {
  const { directory } = fixture(t);
  const catalog = join(directory, '.agents/plugins/marketplace.json');
  mkdirSync(dirname(catalog), { recursive: true });
  const original = JSON.stringify({ name: 'personal', plugins: [{ name: 'google-ads', source: { source: 'local', path: './different' } }] });
  writeFileSync(catalog, original);
  assert.throws(() => registerPlugin(directory), /different google-ads entry/);
  assert.equal(readFileSync(catalog, 'utf8'), original);
});
