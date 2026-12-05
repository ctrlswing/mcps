#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const PACKAGE = '@ctrlswing/google-ads-mcp@1.2.1';
const REQUIRED = [
  'GOOGLE_ADS_CLIENT_ID',
  'GOOGLE_ADS_CLIENT_SECRET',
  'GOOGLE_ADS_REFRESH_TOKEN',
];
const ALLOWED = new Set([
  ...REQUIRED,
  'GOOGLE_ADS_DEVELOPER_TOKEN',
  'GOOGLE_ADS_LOGIN_CUSTOMER_ID',
  'GOOGLE_ADS_DEFAULT_CUSTOMER_ID',
  'GOOGLE_ADS_CUSTOMER_ID',
  'GOOGLE_ADS_READ_ONLY',
  'GOOGLE_ADS_MCP_MAX_QUERY_BYTES',
  'GOOGLE_ADS_MCP_TOKEN_KEY',
  'GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS',
]);
const defaultConfigPath = join(homedir(), '.config', 'ctrlswing', 'google-ads.json');
const legacyConfigPath = join(homedir(), '.config', 'channel47', 'google-ads.json');
const configPath = process.env.GOOGLE_ADS_PLUGIN_CONFIG ||
  (existsSync(defaultConfigPath) || !existsSync(legacyConfigPath) ? defaultConfigPath : legacyConfigPath);
const fail = message => {
  console.error(`Google Ads plugin: ${message}`);
  process.exit(1);
};
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) {
  fail(`Node.js >=22.12.0 is required (detected v${process.versions.node}). Upgrade Node.js to 22.12+ LTS.`);
}

if (process.env.CTRLSWING_GOOGLE_ADS_LAUNCHER_ACTIVE === '1' || process.env.CHANNEL47_GOOGLE_ADS_LAUNCHER_ACTIVE === '1') {
  fail('Circular launcher configuration. Point launcher at the MCP server, not this plugin.');
}
if (!isAbsolute(configPath)) fail('GOOGLE_ADS_PLUGIN_CONFIG must be an absolute path.');
if (process.argv.slice(2).some(arg => arg !== '--check')) fail('Usage: node scripts/run.mjs [--check]');

let config = {};
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'));
} catch (error) {
  // JSON parse errors can contain credential values; never print their messages.
  if (error.code !== 'ENOENT' || process.env.GOOGLE_ADS_PLUGIN_CONFIG) {
    fail('Cannot read configuration. Check the file path, permissions, and JSON syntax.');
  }
}
if (!isObject(config) || Object.keys(config).some(key => !['env', 'launcher'].includes(key))) {
  fail('Configuration must be an object with env or launcher. See the plugin README.');
}
if (config.env !== undefined && config.launcher !== undefined) {
  fail('Choose one credential source: env or launcher.');
}

const env = { ...process.env, CTRLSWING_GOOGLE_ADS_LAUNCHER_ACTIVE: '1' };
// An explicitly chosen connection must not inherit another account's Google Ads identity.
if (config.env !== undefined || config.launcher !== undefined) {
  for (const key of Object.keys(env)) if (key.startsWith('GOOGLE_ADS_')) delete env[key];
}
if (config.env !== undefined) {
  if (!isObject(config.env) || Object.entries(config.env).some(([key, value]) =>
    !ALLOWED.has(key) || typeof value !== 'string')) {
    fail('env must contain only Google Ads environment variables with string values.');
  }
  Object.assign(env, config.env);
}
if (env.GOOGLE_ADS_READ_ONLY !== undefined && !['true', 'false'].includes(env.GOOGLE_ADS_READ_ONLY)) {
  fail('GOOGLE_ADS_READ_ONLY must be the string true or false.');
}

let command = 'npx';
let args = ['-y', PACKAGE];
if (config.launcher !== undefined) {
  const launcher = config.launcher;
  if (!isObject(launcher) || Object.keys(launcher).some(key => !['command', 'args'].includes(key)) ||
      typeof launcher.command !== 'string' || !launcher.command.trim() ||
      !isAbsolute(launcher.command) || !Array.isArray(launcher.args) ||
      !launcher.args.every(arg => typeof arg === 'string')) {
    fail('launcher needs an absolute command path and an args array of strings.');
  }
  ({ command, args } = launcher);
} else {
  const missing = REQUIRED.filter(key => !env[key]?.trim());
  if (missing.length) fail(`Missing ${missing.join(', ')}. Configure ${configPath}; see the plugin README.`);
}

if (process.argv.includes('--check')) {
  console.log(config.launcher
    ? 'Google Ads plugin: launcher configured; credentials are resolved by that launcher at startup.'
    : `Google Ads plugin: required credentials present; runtime ${PACKAGE}; read-only ${env.GOOGLE_ADS_READ_ONLY === 'true'}.`);
  process.exit(0);
}

// Keep stdout exclusively for MCP. No shell interpolation or credential arguments.
const child = spawn(command, args, { env, stdio: 'inherit', shell: false });
child.on('error', () => fail('Could not start the server. Check Node.js/npm or the configured launcher path.'));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => {
  process.exit(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1));
});
