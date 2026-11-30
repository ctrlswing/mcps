#!/usr/bin/env python3
"""Build a shareable plugin ZIP from an explicit list of public files."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

server_root = Path(__file__).resolve().parents[1]
plugin_root = server_root / 'codex' / 'google-ads'
files = (
    '.codex-plugin/plugin.json',
    '.mcp.json',
    'LICENSE',
    'README.md',
    'scripts/register.mjs',
    'scripts/run.mjs',
    'skills/google-ads/SKILL.md',
)
manifest = json.loads((plugin_root / files[0]).read_text())
assert manifest['name'] == plugin_root.name
for relative in files:
    path = plugin_root / relative
    if not path.is_file() or path.is_symlink():
        raise SystemExit(f'Missing or symlinked package file: {relative}')

output = server_root / 'dist' / 'google-ads-codex.zip'
output.parent.mkdir(parents=True, exist_ok=True)
with ZipFile(output, 'w', ZIP_DEFLATED) as archive:
    for relative in files:
        archive.write(plugin_root / relative, f'google-ads/{relative}')
print(f'Packaged Google Ads {manifest["version"]}: {output} ({output.stat().st_size:,} bytes)')
