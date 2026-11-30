import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const waitFor = async (read, timeout = 8000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error('timed out waiting for the shared agent');
};

// A second client must inherit the agent's existing config on connect: show the
// watch, adopt the interval, and never pull the target's secrets down.
test('a second client adopts the agent config without writing to it', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gpu-monitor-adopt-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const agentHash = createHash('sha256').update(await readFile(new URL('../agent/agent.py', import.meta.url))).digest('hex');
  const now = Date.now();
  const config = {
    label: 'shared-lab',
    data_dir: '/DATACENTER/lin/gpu-monitor',
    interval_ms: 5000,
    rev: 7,
    watch: { cards: 2, min_free_gb: 24, rule: { utilIdlePct: 10, windowSec: 300, tolerance: 0.1 } },
  };
  const channels = { hasSpt: true, hasServerchan: true };
  const snapshot = {
    host: 'adopted-host',
    sampledAt: now,
    cuda: '12.4',
    gpus: [{
      index: 0, name: 'Fake GPU', uuid: 'GPU-0', util: 0, memUsed: 1024, memTotal: 32768,
      temp: 30, power: 50, powerLimit: 100, clock: 1200, mig: 'Disabled', driver: '550.10',
    }],
    tasks: [],
    users: [],
  };

  const fakeSsh = join(bin, 'ssh');
  const disarmFlag = join(dir, 'disarmed');
  await writeFile(fakeSsh, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const script = args[args.length - 1] || '';
const disarmed = fs.existsSync(${JSON.stringify(disarmFlag)});
const json = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (script.includes('CUDA Version')) { process.stdout.write('12.4\\n'); process.exit(0); }
if (script.includes('hashlib')) { process.stdout.write(${JSON.stringify(agentHash)} + '\\n'); process.exit(0); }
if (script.includes('agent.py') && script.includes('--version')) {
  json({ version: '1.0.0', schema: 1 }); process.exit(0);
}
if (script.includes('agent.py') && script.includes('disarm')) {
  fs.writeFileSync(${JSON.stringify(disarmFlag)}, '');
  json({ ok: true, state: 'disarmed' }); process.exit(0);
}
if (script.includes('agent.py') && script.includes('status')) {
  json({
    version: '1.0.0', schema: 1, root: '/home/lin/.local/share/gpu-monitor-agent',
    data_dir: ${JSON.stringify(config.data_dir)}, interval_ms: ${config.interval_ms},
    config: ${JSON.stringify(config)}, channels: ${JSON.stringify(channels)},
    health: { last_sample_t: ${now}, interval_ms: ${config.interval_ms}, pid: 42 },
    watch: { state: disarmed ? 'disarmed' : 'armed', cards: 2, min_free_gb: 24, qualified: false, windowFull: false, ratio: 0, samples: 0, durationMs: 0 },
  });
  process.exit(0);
}
if (script.includes('agent.py') && script.includes('sync')) {
  json({
    agent: { version: '1.0.0', schema: 1, rev: ${config.rev}, generation: 1, pid: 42 },
    health: { last_sample_t: ${now}, interval_ms: ${config.interval_ms} },
    watch: { state: disarmed ? 'disarmed' : 'armed', cards: 2, min_free_gb: 24, qualified: false, windowFull: false, ratio: 0, samples: 0, durationMs: 0 },
    config: ${JSON.stringify(config)}, channels: ${JSON.stringify(channels)},
    rows: [], oldest_seq: 0, latest_seq: 0, latest_t: 0, gap: null,
    snapshot: ${JSON.stringify(snapshot)},
  });
  process.exit(0);
}
process.stdout.write(
  '#HOST\\nadopted-host\\n#UP\\n1000.5 0.0\\n#GPU\\n' +
  '0, Fake GPU, GPU-0, 0, 1024, 32768, 30, 50, 100, 1200, Disabled, 550.10\\n' +
  '#APPS\\n\\n#PS\\n\\n#USER\\nlin\\n#END\\n',
);
`);
  await chmod(fakeSsh, 0o755);

  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  process.env.GPU_MONITOR_DATA_DIR = dir;
  delete process.env.SSH_HOST;
  const monitor = await import('../server.mjs');
  t.after(async () => {
    await monitor.stopMonitor();
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
  });

  await monitor.startMonitor();
  const request = (path, options) => monitor.handleRequest(new Request('http://localhost' + path, options));
  const login = await request('/api/connection', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'key', host: 'shared' }),
  });
  assert.equal(login.status, 200);

  const body = await waitFor(async () => {
    const res = await request('/api/state');
    const data = await res.json();
    return data.agent?.enabled ? data : null;
  });

  assert.equal(body.agent.adopted, true);
  assert.equal(body.agent.config.label, 'shared-lab');
  assert.deepEqual(body.agent.channels, channels);
  assert.equal(body.agent.version, '1.0.0');

  const notify = await (await request('/api/notify')).json();
  assert.equal(notify.watch.cards, 2);
  assert.equal(notify.watch.minFreeGb, 24);
  assert.equal(notify.rule.windowSec, 300);
  assert.equal(notify.hasSpt, false, 'secrets must stay on the target');

  const local = JSON.parse(await readFile(join(dir, 'notify.json'), 'utf8'));
  assert.equal(local.spt || '', '', 'the adopted client must not copy the SPT');
  assert.equal(local.serverchanKey || '', '');

  const targets = JSON.parse(await readFile(join(dir, 'agent.json'), 'utf8'));
  assert.equal(targets.targets['ssh:shared'].enabled, true);
  assert.equal(targets.targets['ssh:shared'].intervalMs, 5000);

  // Cancelling must stick: config.watch survives a disarm, so the mirror cannot
  // treat it as an armed watch and put the watch back on the next sync.
  const cancel = await request('/api/notify/watch', { method: 'DELETE' });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).watch, null);
  await waitFor(async () => {
    const data = await (await request('/api/state')).json();
    return data.agent?.watch?.state === 'disarmed' ? true : null;
  });
  await new Promise((done) => setTimeout(done, 2400));
  assert.equal((await (await request('/api/notify')).json()).watch, null, 'cancel must survive a sync');
  const afterCancel = JSON.parse(await readFile(join(dir, 'agent.json'), 'utf8'));
  assert.equal(afterCancel.targets['ssh:shared'].watch, null);
});
