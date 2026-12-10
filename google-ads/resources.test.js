import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { getResourcesList, readResource } from './server/resources/index.js';

describe('getResourcesList', () => {
  test('returns only the factual metrics glossary resource (gaql://reference removed)', () => {
    const resources = getResourcesList();
    assert.ok(Array.isArray(resources));
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, 'metrics://definitions');
    assert.equal(resources[0].name, 'Metrics Glossary');
    assert.equal(resources[0].mimeType, 'text/markdown');
  });
});

describe('readResource', () => {
  test('reads metrics glossary without Target column or subjective benchmarks', () => {
    const result = readResource('metrics://definitions');
    assert.ok(result.contents);
    assert.equal(result.contents.length, 1);
    assert.equal(result.contents[0].uri, 'metrics://definitions');
    const text = result.contents[0].text;
    assert.ok(text.includes('Metrics'));
    assert.equal(text.includes('| Target |'), false);
    assert.equal(text.includes('70%+ ideal'), false);
    assert.equal(text.includes('7+ good'), false);
  });

  test('throws on removed gaql://reference and unknown resources', () => {
    assert.throws(() => readResource('gaql://reference'), /Unknown resource/);
    assert.throws(() => readResource('unknown://resource'), /Unknown resource/);
  });
});
