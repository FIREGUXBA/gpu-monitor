import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const waitFor = async (read, timeout = 10000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error('timed out waiting for the backfilled history');
};

const historyFileFor = (key) =>
  `history-${createHash('sha1').update(key).digest('hex').slice(0, 12)}.jsonl`;

const row = (t, util = 0) => ({ t, util: [util], mem: [1024], temp: [30], taskMem: [[]] });

// A client that was closed overnight reconnects with a local history hole. The
// agent still has the missing rows; they must be merged back in, not skipped
// because they are older than the newest local sample.
test('an agent backlog fills a hole in the local history', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gpu-monitor-backfill-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const now = Date.now();
  const hour = 3600000;
  const MIN = 60000;

  // Local history: yesterday evening plus this morning, with a 10 hour hole.
  const local = [];
  for (let i = 0; i < 6; i++) local.push(row(now - 11 * hour + i * MIN, 90));
  for (let i = 0; i <= 60; i++) local.push(row(now - hour + i * MIN, 80));
  const historyFile = join(dir, historyFileFor('ssh:shared'));
  await writeFile(historyFile, local.map((r) => JSON.stringify(r)).join('\n') + '\n');

  // The agent has the whole window, including the hole.
  const remote = [];
  for (let i = 0; i <= 600; i++) {
    remote.push({ seq: 1000 + i, ...row(now - 10 * hour + i * MIN, 10) });
  }

  const agentHash = createHash('sha256').update(await readFile(new URL('../agent/agent.py', import.meta.url))).digest('hex');
  const config = {
    label: 'shared-lab',
    data_dir: '/data',
    interval_ms: 2000,
    rev: 3,
    watch: null,
  };
  const snapshot = {
    host: 'shared-host',
    sampledAt: now,
    gpus: [{ index: 0, name: 'Fake GPU', uuid: 'GPU-0', util: 0, memUsed: 1024, memTotal: 8192, temp: 30 }],
    tasks: [],
    users: [],
  };
  const health = { last_sample_t: now, interval_ms: 2000, db_bytes: 10 * 1024 * 1024 };
  const fakeSsh = join(bin, 'ssh');
  await writeFile(fakeSsh, `#!${process.execPath}
const args = process.argv.slice(2);
const script = args[args.length - 1] || '';
const fs = require('node:fs');
const json = (value) => fs.writeSync(1, JSON.stringify(value) + '\\n');
if (script.includes('CUDA Version')) { fs.writeSync(1, '12.4\\n'); process.exit(0); }
if (script.includes('hashlib')) { fs.writeSync(1, ${JSON.stringify(agentHash)} + '\\n'); process.exit(0); }
if (script.includes('agent.py') && script.includes('--version')) { json({ version: '1.0.0', schema: 1 }); process.exit(0); }
if (script.includes('agent.py') && script.includes('sync')) {
  const all = ${JSON.stringify(remote)};
  const since = /--since ([0-9]+)/.exec(script);
  const after = /--after ([0-9]+)/.exec(script);
  const limit = /--limit ([0-9]+)/.exec(script);
  let rows = all;
  if (since) rows = all.filter((r) => r.t > Number(since[1]));
  else if (after) rows = all.filter((r) => r.seq > Number(after[1]));
  rows = rows.slice(0, limit ? Number(limit[1]) : 2000);
  const oldest = all[0];
  const newest = all[all.length - 1];
  json({
    agent: { version: '1.0.0', schema: 1, rev: 3, generation: 1, pid: 42 },
    health: ${JSON.stringify(health)},
    watch: { state: 'disarmed', cards: 1, min_free_gb: 0, qualified: false, windowFull: false, ratio: 0, samples: 0, durationMs: 0 },
    config: ${JSON.stringify(config)},
    channels: { hasSpt: false, hasServerchan: false },
    rows,
    oldest_seq: oldest.seq,
    latest_seq: newest.seq,
    oldest_t: oldest.t,
    latest_t: newest.t,
    gap: null,
    snapshot: ${JSON.stringify(snapshot)},
  });
  process.exit(0);
}
process.stdout.write('#HOST\\nshared-host\\n#UP\\n1000 0\\n#GPU\\n0, Fake GPU, GPU-0, 0, 1024, 8192, 30, 50, 100, 1200, Disabled, 550.10\\n#APPS\\n\\n#PS\\n\\n#USER\\nlin\\n#END\\n');
`);
  await chmod(fakeSsh, 0o755);

  await writeFile(join(dir, 'connection.json'), JSON.stringify({ mode: 'key', host: 'shared' }));
  await writeFile(join(dir, 'agent.json'), JSON.stringify({
    targets: { 'ssh:shared': { enabled: true, dataDir: '/data', version: '1.0.0', watch: null } },
  }));
  await writeFile(join(dir, 'agent-cursor.json'), JSON.stringify({
    'ssh:shared': { seq: 0, t: now },
  }));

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
  await waitFor(async () => {
    const res = await monitor.handleRequest(new Request('http://localhost/api/state?minutes=60'));
    const body = await res.json();
    return body.sampledAt ? body : null;
  });

  const target = now - 6 * hour;
  const body = await waitFor(async () => {
    const raw = await readFile(historyFile, 'utf8');
    const rows = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const hit = rows.find((r) => Math.abs(r.t - target) <= MIN);
    if (!hit) return null;
    const times = rows.map((r) => r.t);
    assert.equal(new Set(times).size, times.length, 'backfill must not duplicate timestamps');
    return { rows, hit };
  });

  assert.ok(body.rows.length > local.length, 'the missing window must be appended');
  assert.ok(body.hit, 'the overnight row must be present');
});
