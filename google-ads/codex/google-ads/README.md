# Google Ads for Codex

A Codex plugin for [ctrlswing's Google Ads MCP server](https://github.com/ctrlswing/mcps/tree/main/google-ads).
It provides account discovery, live field metadata (`describe_resource`), GAQL queries, and two-step propose/apply mutations, plus a skill for account routing, reporting, and requested changes.

The default runtime is pinned to `@ctrlswing/google-ads-mcp@1.2.1`. The plugin
runs locally and needs Node.js 22.12+ and npm on Codex's PATH. The first launch
downloads the package through npm. Each person supplies their own credentials.
There is no hosted service or browser-based sign-in bundled with this plugin.

## Install

Extract the shared ZIP to a permanent location, then run:

```sh
node /path/to/google-ads/scripts/register.mjs
```

This links the folder into `~/plugins/google-ads` and registers it in your
personal catalog, preserving other entries. Keep the extracted folder in place.
The command refuses to replace another plugin or a conflicting catalog entry.
The personal catalog is `~/.agents/plugins/marketplace.json`; its entry is:

```json
{
  "name": "google-ads",
  "source": { "source": "local", "path": "./plugins/google-ads" },
  "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
  "category": "Productivity"
}
```

Configure a connection below, then install from the personal source in Codex's
plugin directory, or run this command if your marketplace is named `personal`:

```sh
codex plugin add google-ads@personal
```

Start a new Codex thread after installation. Ask to list the accounts accessible
through your intended MCC, or review a named account's performance. Keep only
one copy of a connection enabled if you have both a standalone MCP and this
plugin; retain any source configuration a launcher still depends on.

See [OpenAI's plugin packaging documentation](https://developers.openai.com/plugins/build/plugins)
for marketplace setup. This package uses the supported `.codex-plugin` layout.

## Connect with your own credentials

Create `~/.config/ctrlswing/google-ads.json` **outside the plugin folder** (legacy `~/.config/channel47/google-ads.json` is also supported as a fallback):

```json
{
  "env": {
    "GOOGLE_ADS_CLIENT_ID": "your-oauth-client-id",
    "GOOGLE_ADS_CLIENT_SECRET": "your-oauth-client-secret",
    "GOOGLE_ADS_REFRESH_TOKEN": "your-oauth-refresh-token"
  }
}
```

Use your Google Cloud OAuth credentials as described in the
[server configuration guide](https://github.com/ctrlswing/mcps/tree/main/google-ads#configuration).
`GOOGLE_ADS_DEVELOPER_TOKEN` is no longer required (accepted as optional for legacy configs).
Create the parent directory if needed and restrict file access:

```sh
chmod 600 ~/.config/ctrlswing/google-ads.json
node ~/plugins/google-ads/scripts/run.mjs --check
```

Optional string values in `env`:

| Variable | Purpose |
| --- | --- |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | Preferred MCC account ID (checked first during auto-routing rather than forced for accounts in other MCCs); 10 digits |
| `GOOGLE_ADS_DEFAULT_CUSTOMER_ID` | Default query account; the skill still passes the target explicitly |
| `GOOGLE_ADS_READ_ONLY` | `"true"` hides and disables `apply_changes` while keeping `propose_changes` available; `"false"` enables writes |
| `GOOGLE_ADS_MCP_TOKEN_KEY` | Optional HMAC signing key for `propose_changes`/`apply_changes` tokens (defaults to a random per-startup key) |
| `GOOGLE_ADS_MCP_TOKEN_TTL_SECONDS` | Optional token expiry in seconds (default `"900"` / 15 minutes) |
| `GOOGLE_ADS_MCP_MAX_QUERY_BYTES` | Optional max response size in bytes for `query` (default `"65536"` / 64 KB) |

An omitted read-only flag preserves the server default: writes require `propose_changes` followed by `apply_changes` with the signed single-use token. API access is still
limited by the permissions of the Google identity you connect.

For terminal-based environments, the server's `GOOGLE_ADS_*` variables can be
inherited directly when no private connection is configured. Setting `env`
replaces inherited Google Ads values completely to avoid mixing identities.
`GOOGLE_ADS_PLUGIN_CONFIG` can select another **absolute** config-file path.
The plugin never searches the current project for credentials.

## Reuse a named connector

If you already have a credential-aware launcher, use this configuration instead
of `env`. Supply its actual absolute executable path and separate arguments:

```json
{
  "launcher": {
    "command": "/absolute/path/to/run-mcp",
    "args": ["your-google-ads-profile"]
  }
}
```

The launcher must start a compatible Google Ads MCP server over stdio. It owns
authentication, runtime version, and read-only mode. No shell is used; `~`, shell
variables, and command substitutions in arguments are not expanded. Inherited
Google Ads variables are cleared before launching the selected profile.
Use either `env` or `launcher`, never both.

`--check` validates local configuration only. In launcher mode it does not
verify the launcher's credentials. Test the connection in Codex with account
discovery through the intended MCC. No campaign changes are needed for setup.

## Share or update

Share the plugin folder or the prepared ZIP, never your private connection file.
Recipients follow the same installation steps using their own credentials.
The package contains no account IDs or tokens. This is a local Codex plugin;
installation from a shared package does not publish it to a public directory.

When editing an installed local plugin, use Codex's plugin-creator update flow
to refresh its version/cache and reinstall it, then start a new thread.

MIT license. Built by ctrlswing; not an official Google plugin.
