#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

// Register a local source without installing, changing credentials, or replacing a plugin.
const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const entry = {
  name: 'google-ads',
  source: { source: 'local', path: './plugins/google-ads' },
  policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
  category: 'Productivity',
};
const fail = message => { throw new Error(message); };

export function registerPlugin(personalDirectory = homedir()) {
  const marketplacePath = join(personalDirectory, '.agents', 'plugins', 'marketplace.json');
  const pluginPath = join(personalDirectory, 'plugins', 'google-ads');
  let marketplace;
  try {
    marketplace = JSON.parse(readFileSync(marketplacePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') fail('Cannot read personal marketplace. Fix its JSON or permissions before registering.');
    marketplace = { name: 'personal', interface: { displayName: 'Personal' }, plugins: [] };
  }
  if (!marketplace || typeof marketplace !== 'object' ||
      typeof marketplace.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(marketplace.name) ||
      !Array.isArray(marketplace.plugins)) {
    fail('Personal marketplace must have a valid name and plugins array. It has not been changed.');
  }
  const existing = marketplace.plugins.filter(plugin => plugin?.name === entry.name);
  if (existing.length > 1 || (existing.length === 1 &&
      (existing[0].source?.source !== 'local' || existing[0].source?.path !== entry.source.path))) {
    fail('A different google-ads entry already exists. Resolve the conflict before registering.');
  }
  try {
    mkdirSync(dirname(pluginPath), { recursive: true });
    symlinkSync(root, pluginPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code !== 'EEXIST') fail('Could not create the personal plugin link. Check directory permissions.');
    let sameRoot = false;
    try { sameRoot = realpathSync(pluginPath) === root; } catch { /* Conflicting or broken link. */ }
    if (!sameRoot) fail('~/plugins/google-ads already points elsewhere. Nothing was overwritten.');
  }
  if (!existing.length) {
    marketplace.plugins.push(entry);
    mkdirSync(dirname(marketplacePath), { recursive: true });
    const temporary = `${marketplacePath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(marketplace, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, marketplacePath);
  }
  return { marketplaceName: marketplace.name, root };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const result = registerPlugin();
    console.log(`Registered google-ads in ${result.marketplaceName}. Source: ${result.root}`);
    console.log(`Configure your connection, then install with: codex plugin add google-ads@${result.marketplaceName}`);
  } catch (error) {
    console.error(`Google Ads plugin: ${error.message}`);
    process.exitCode = 1;
  }
}
