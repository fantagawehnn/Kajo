import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const main = await readFile(new URL('../js/main.js', import.meta.url), 'utf8');

test('all active rows from the dedicated activities table participate in reconciliation', () => {
    const start = main.indexOf('const expandedCloud = {');
    const end = main.indexOf('const merged = mergeCloudSnapshots', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const block = main.slice(start, end);
    assert.match(block, /mergeCloudActivities\(\s*legacyActivities,\s*cloudActivities\s*\)/);
    assert.doesNotMatch(block, /cloud\.data\.activityIds/);
});
