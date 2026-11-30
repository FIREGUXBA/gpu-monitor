import assert from 'node:assert/strict';
import test from 'node:test';
import { compareVersions } from '../agent-client.mjs';

test('only the newer client may upgrade the shared agent', () => {
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.2.0'), -1);
  assert.equal(compareVersions('2', '1.9.9'), 1);
  assert.equal(compareVersions(null, '1.0.0'), -1);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
});
