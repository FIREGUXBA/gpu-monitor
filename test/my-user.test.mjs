import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// 「我的用户名」是唯一手动覆盖项：留空回落到 SSH 登录名，非法值不能落盘，清空不能顺带丢刷新频率。
test('my-user setting validates, persists and never touches the poll interval', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gpu-monitor-myuser-'));
  process.env.GPU_MONITOR_DATA_DIR = dir;
  const monitor = await import('../server.mjs');
  t.after(async () => {
    await monitor.stopMonitor();
    await rm(dir, { recursive: true, force: true });
  });

  const request = (path, options) => monitor.handleRequest(new Request('http://localhost' + path, options));
  const put = (body) => request('/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const settingsFile = join(dir, 'settings.json');

  assert.equal((await (await request('/api/settings')).json()).myUser, '');

  const saved = await put({ myUser: 'alice' });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).myUser, 'alice');
  assert.equal((await (await request('/api/settings')).json()).myUser, 'alice');
  assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')).myUser, 'alice');

  assert.equal((await put({ myUser: 'two words' })).status, 400);
  assert.equal((await put({ myUser: 'x'.repeat(65) })).status, 400);
  assert.equal((await put({ myUser: 42 })).status, 400);
  assert.equal((await put({ pollMs: 3000 })).status, 400);

  const cleared = await put({ myUser: '' });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).myUser, '');
  const onDisk = JSON.parse(await readFile(settingsFile, 'utf8'));
  assert.equal(onDisk.myUser, '');
  assert.equal(onDisk.pollMs, 2000);
});
