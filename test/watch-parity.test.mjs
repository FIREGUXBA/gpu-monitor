import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { availableGpus, evaluateWindow } from '../notify.mjs';

const cases = JSON.parse(await readFile(new URL('./fixtures/watch/cases.json', import.meta.url), 'utf8'));

for (const item of cases) {
  test(`watch parity: ${item.name}`, () => {
    const watch = { cards: item.watch.cards, minFreeGb: item.watch.min_free_gb };
    const samples = item.samples.map((sample) => ({
      t: sample.t,
      count: availableGpus(
        sample.gpus.map((gpu, index) => ({ ...gpu, index })),
        watch,
        item.rule,
      ).length,
    }));
    const result = evaluateWindow(samples, watch, item.rule, item.now, item.interval_ms);
    assert.equal(result.qualified, item.expected.qualified);
    assert.equal(result.windowFull, item.expected.windowFull);
    assert.equal(result.samples, item.expected.samples);
    assert.ok(Math.abs(result.ratio - item.expected.ratio) < 1e-6, `${result.ratio} != ${item.expected.ratio}`);
  });
}
