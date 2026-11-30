import assert from 'node:assert/strict';
import test from 'node:test';
import { localHash, maxBytesFor } from '../agent-client.mjs';

test('agent hash is a sha256 hex string', async () => {
  assert.match(await localHash(), /^[a-f0-9]{64}$/);
});

test('agent buffer cap never exceeds 512 MB and has a floor', () => {
  assert.equal(maxBytesFor(0), 16 * 1024 * 1024);
  assert.equal(maxBytesFor(100 * 1024), 16 * 1024 * 1024);
  assert.equal(maxBytesFor(1000 * 1024), 16 * 1024 * 1024);
  assert.equal(maxBytesFor(2 * 1024 * 1024), 21474836);
  assert.equal(maxBytesFor(1024 * 1024 * 1024), 512 * 1024 * 1024);
});
