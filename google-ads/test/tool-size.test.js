import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { ALL_TOOLS } from '../server/tools/definitions.js';

const BASELINE_URL = new URL('./tool-definitions.baseline.json', import.meta.url);
const MAX_GROWTH_RATIO = 1.1;

function measureTools(tools) {
  const byTool = {};
  for (const tool of tools) {
    byTool[tool.name] = Buffer.byteLength(JSON.stringify(tool), 'utf8');
  }
  const totalBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
  return { totalBytes, byTool };
}

describe('Tool definitions size budget', () => {
  test('serialized tool definitions stay within 10% of the saved baseline', () => {
    const current = measureTools(ALL_TOOLS);

    if (process.env.UPDATE_TOOL_BASELINE === '1') {
      const updated = {
        maxGrowthRatio: MAX_GROWTH_RATIO,
        totalBytes: current.totalBytes,
        tools: current.byTool,
        snapshot: ALL_TOOLS,
      };
      writeFileSync(BASELINE_URL, JSON.stringify(updated, null, 2) + '\n', 'utf8');
    }

    const baseline = JSON.parse(readFileSync(BASELINE_URL, 'utf8'));
    const ratio = baseline.maxGrowthRatio ?? MAX_GROWTH_RATIO;
    const maxAllowedBytes = Math.ceil(baseline.totalBytes * ratio);

    assert.deepEqual(
      Object.keys(current.byTool),
      Object.keys(baseline.tools),
      'Tool names changed without updating test/tool-definitions.baseline.json (re-run with UPDATE_TOOL_BASELINE=1 to update intentionally)'
    );

    const growthPct = (((current.totalBytes - baseline.totalBytes) / baseline.totalBytes) * 100).toFixed(1);
    assert.ok(
      current.totalBytes <= maxAllowedBytes,
      `Tool definitions grew from ${baseline.totalBytes} to ${current.totalBytes} bytes (+${growthPct}%, limit ${maxAllowedBytes} bytes / +${Math.round((ratio - 1) * 100)}%). ` +
      `Per-tool bytes: ${JSON.stringify(current.byTool)} vs baseline ${JSON.stringify(baseline.tools)}. ` +
      `Trim descriptions/schemas or re-run with UPDATE_TOOL_BASELINE=1 for a deliberate update.`
    );
  });
});
