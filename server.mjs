import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { Client } from 'ssh2';
import { createHistoryStore } from './history.mjs';
import { createNotifier } from './notify.mjs';
import * as agentClient from './agent-client.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const SCROLLBAR_ASSETS = new Map([
  ['/overlayscrollbars.js', 'browser/overlayscrollbars.browser.es6.min.js'],
  ['/overlayscrollbars.css', 'styles/overlayscrollbars.min.css'],
]);
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
// 桌面入口指定平台数据目录；网页版默认使用项目下的 data/
const DATA_DIR = process.env.GPU_MONITOR_DATA_DIR ? resolve(process.env.GPU_MONITOR_DATA_DIR) : join(ROOT, 'data');
const HISTORY_DEFAULT = join(DATA_DIR, 'history.jsonl');
const CONN_FILE = join(DATA_DIR, 'connection.json');
const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
const AGENT_FILE = join(DATA_DIR, 'agent.json');
const AGENT_CURSOR_FILE = join(DATA_DIR, 'agent-cursor.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const SSH_HOST = process.env.SSH_HOST || '';
const SSH_COMMAND = IS_WIN ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : 'ssh';
const DEFAULT_POLL_MS = 2000;
const POLL_OPTIONS = [1000, 2000, 5000];
let pollMs = DEFAULT_POLL_MS;
const rawHistoryMs = () => 1100 * pollMs;
const RETAIN_MS = 24 * 3600 * 1000;
const COMPACT_EVERY = 1800;
const REMOTE_TIMEOUT = 9000;
const KC_SERVICE = 'gpu-monitor-ssh';

const DESKTOP = Boolean(process.versions.electron);
const keyTargets = new Set();
const controlPathFor = (target) =>
  join(
    os.tmpdir(),
    `gpu-monitor-${createHash('sha1').update(`${os.userInfo().username}:${target}${DESKTOP ? ':' + process.pid : ''}`).digest('hex').slice(0, 8)}.sock`,
  );

const sshArgsFor = (target) => [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=8',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=2',
  // Windows 版 OpenSSH 不支持 ControlMaster 的 Unix socket 多路复用，只能每次新建连接
  ...(IS_WIN
    ? []
    : ['-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPathFor(target)}`, '-o', 'ControlPersist=120']),
  '-o', 'LogLevel=ERROR',
  target,
];

const SAMPLE_SCRIPT = `
GPU=$(nvidia-smi --query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.sm,mig.mode.current,driver_version --format=csv,noheader,nounits) || exit 1
APPS=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null)
PIDS=$(printf '%s\\n' "$APPS" | awk -F',' 'NF>=2 {gsub(/ /,"",$2); if ($2 ~ /^[0-9]+$/ && !seen[$2]++) {printf "%s%s", sep, $2; sep=","}}')
echo '#HOST'
hostname
echo '#UP'
cat /proc/uptime
echo '#GPU'
printf '%s\\n' "$GPU"
echo '#APPS'
printf '%s\\n' "$APPS"
echo '#PS'
if [ -n "$PIDS" ]; then LC_ALL=C ps -ww -o pid=,user:32=,etimes=,lstart=,args= -p "$PIDS"; fi
echo '#USER'
id -un 2>/dev/null || whoami
echo '#END'
`;

const CUDA_SCRIPT = `nvidia-smi | sed -n 's/.*CUDA Version: \\([0-9.]*\\).*/\\1/p' | head -n 1`;

const active = { mode: 'key', host: null, port: 22, user: null, fingerprint: null };
let savedConfig = false;
let password = null;
let ssh2Client = null;
let ssh2Ready = false;
let ssh2Connecting = null;
let switching = false;
let generation = 0;
let historyFile = HISTORY_DEFAULT;
let snapshot = null;
let lastError = null;
let lastGoodAt = null;
let cudaVersion = null;
let loginUser = null;
let myUser = '';
let cudaPending = false;
let stopping = false;
let pollTimer;
let sampling;
let sampleBusy = false;
let cudaTask;
let connectionChange;
const historyStore = createHistoryStore({
  dataDir: DATA_DIR,
  pollMs,
  retainMs: RETAIN_MS,
  compactEvery: COMPACT_EVERY,
});
const notifier = createNotifier({ dataDir: DATA_DIR, pollMs });
const CLIENT_ID = createHash('sha1').update(`${os.hostname()}:${DATA_DIR}`).digest('hex').slice(0, 16);
let agentTargets = {};
let agentCursor = { seq: 0, t: 0 };
let agentRuntime = {
  enabled: false,
  installed: false,
  healthy: false,
  fallback: false,
  error: null,
  health: null,
  watch: null,
  version: null,
  lastSyncAt: 0,
  retryAt: 0,
  restartAt: 0,
};

const keyTarget = () => (active.mode === 'key' && active.host) || SSH_HOST || null;

const currentTarget = () => (active.mode === 'password' ? active.host : keyTarget());

const targetLabel = () =>
  active.mode === 'password' ? `${active.user}@${active.host}:${active.port}` : keyTarget() || '未选择服务器';

const accountKey = (cfg) => `${cfg.user}@${cfg.host}:${cfg.port}`;

const targetKeyOf = (cfg) =>
  cfg &&
  (cfg.mode === 'password'
    ? accountKey(cfg)
    : cfg.host && cfg.host !== SSH_HOST
      ? `ssh:${cfg.host}`
      : null);

const historyFileFor = (cfg) => {
  const key = targetKeyOf(cfg);
  return key ? join(DATA_DIR, `history-${createHash('sha1').update(key).digest('hex').slice(0, 12)}.jsonl`) : HISTORY_DEFAULT;
};

/* ---------- 离线监控代理 ---------- */

const agentKey = () => targetKeyOf(active) || 'default';

const agentEntry = () => {
  const key = agentKey();
  return { key, ...(agentTargets[key] || {}) };
};

const freshAgentRuntime = () => ({
  enabled: false,
  installed: false,
  healthy: false,
  fallback: false,
  error: null,
  health: null,
  watch: null,
  version: null,
  lastSyncAt: 0,
  retryAt: 0,
  restartAt: 0,
  versionCheckedAt: 0,
  versionStale: false,
  backfillChecked: false,
  channels: { hasSpt: false, hasServerchan: false },
  config: null,
  adopted: false,
});

async function loadAgentConfigs() {
  try {
    const raw = JSON.parse(await readFile(AGENT_FILE, 'utf8'));
    if (raw && raw.targets && typeof raw.targets === 'object') agentTargets = raw.targets;
  } catch {}
}

async function saveAgentConfigs() {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${AGENT_FILE}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ targets: agentTargets }, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, AGENT_FILE);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function loadAgentCursor() {
  const key = agentKey();
  agentCursor = { seq: 0, t: 0 };
  agentRuntime = { ...freshAgentRuntime(), enabled: Boolean(agentEntry().enabled) };
  try {
    const raw = JSON.parse(await readFile(AGENT_CURSOR_FILE, 'utf8'));
    const saved = raw && raw[key];
    if (saved && Number.isFinite(saved.seq) && Number.isFinite(saved.t)) {
      agentCursor = { seq: saved.seq, t: saved.t };
    }
  } catch {}
}

async function saveAgentCursor() {
  const key = agentKey();
  let raw = {};
  try {
    raw = JSON.parse(await readFile(AGENT_CURSOR_FILE, 'utf8')) || {};
  } catch {}
  raw[key] = agentCursor;
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${AGENT_CURSOR_FILE}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, AGENT_CURSOR_FILE);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

function rememberAgentWatch(watch) {
  const key = agentKey();
  const entry = agentTargets[key];
  if (!entry || !entry.enabled) return;
  agentTargets[key] = {
    ...entry,
    watch: watch
      ? { cards: watch.cards, minFreeGb: watch.minFreeGb, createdAt: watch.createdAt || Date.now() }
      : null,
  };
  void saveAgentConfigs();
}

// A watch is per target once the agent owns it. Switching targets must not
// silently arm the new target's agent with the previous target's watch.
function adoptAgentWatch() {
  const entry = agentEntry();
  if (!entry.enabled) return;
  notifier.setWatch(entry.watch || null);
}

function watchFromAgent(watch) {
  if (!watch || !(Number(watch.cards) >= 1)) return null;
  return {
    cards: Number(watch.cards),
    minFreeGb: Number(watch.min_free_gb ?? watch.minFreeGb ?? 0),
  };
}

// The agent is the source of truth for a shared account: adopt its interval
// locally instead of pushing ours back.
function applyAgentInterval(ms) {
  const next = Number(ms);
  if (!POLL_OPTIONS.includes(next) || next === pollMs) return;
  pollMs = next;
  historyStore.setPollMs(pollMs);
  notifier.setPollMs(pollMs);
  void saveSettings();
}

let agentProbeAt = 0;
// Set while a local cancel is in flight, so a sync that still reports `armed`
// (sent before the disarm landed) cannot resurrect the watch.
let agentDisarmAt = 0;

const ACTIVE_WATCH_STATES = new Set(['armed', 'qualified', 'pushing']);

const watchIsActive = (state) => ACTIVE_WATCH_STATES.has(String(state || ''));

// Keep the local mirror in step with the agent without writing anything back.
// `watchState` decides whether a watch is armed: config.watch keeps the last
// used parameters after a disarm, so it must not be treated as an active watch.
function mirrorAgentConfig(cfg, watchState) {
  if (!cfg) return;
  agentRuntime.config = cfg;
  const local = notifier.view();
  const watch = watchFromAgent(cfg.watch);
  const patch = {};
  if (watch && (watch.cards !== local.defaults.cards || watch.minFreeGb !== local.defaults.minFreeGb)) {
    patch.defaults = { cards: watch.cards, minFreeGb: watch.minFreeGb };
  }
  const rule = (cfg.watch && cfg.watch.rule) || null;
  if (rule) {
    const rulePatch = {};
    for (const name of ['utilIdlePct', 'windowSec', 'tolerance']) {
      const value = Number(rule[name]);
      if (Number.isFinite(value) && value !== local.rule[name]) rulePatch[name] = value;
    }
    if (Object.keys(rulePatch).length) patch.rule = rulePatch;
  }
  if (Object.keys(patch).length) void notifier.update(patch).catch(() => {});

  if (watchIsActive(watchState) && watch) {
    if (!local.watch && Date.now() < agentDisarmAt) {
      // A cancel is in flight; ignore a sync that predates the disarm.
    } else if (watch.cards !== local.watch?.cards || watch.minFreeGb !== local.watch?.minFreeGb) {
      notifier.setWatch(watch);
      rememberAgentWatch(watch);
    }
  } else {
    // Disarmed or ended: the target is authoritative, drop the local watch.
    if (local.watch) {
      notifier.setWatch(null);
      rememberAgentWatch(null);
    }
    agentDisarmAt = 0;
  }
  applyAgentInterval(cfg.interval_ms);
}

// A second client must adopt the agent's existing config instead of pushing its
// own empty one. Read-only: no config, no secrets, no arm.
async function adoptAgent(status) {
  const cfg = status && status.config;
  if (!cfg) return false;
  const key = agentKey();
  const watch = watchFromAgent(cfg.watch);
  const state = status.watch && status.watch.state;
  agentTargets[key] = {
    ...(agentTargets[key] || {}),
    enabled: true,
    disabledAt: null,
    dataDir: cfg.data_dir || status.data_dir || null,
    intervalMs: Number(cfg.interval_ms) || 2000,
    label: cfg.label || targetLabel(),
    version: status.version || null,
    // config.watch survives a disarm; only an active state means armed.
    watch: watchIsActive(state) ? watch : null,
    adoptedAt: Date.now(),
  };
  await saveAgentConfigs();
  agentRuntime = {
    ...freshAgentRuntime(),
    enabled: true,
    installed: true,
    healthy: Boolean(status.health && status.health.last_sample_t),
    version: status.version || null,
    watch: status.watch || null,
    health: status.health || null,
    channels: status.channels || { hasSpt: false, hasServerchan: false },
    config: cfg,
    adopted: true,
    lastSyncAt: Date.now(),
  };
  mirrorAgentConfig(cfg, state);
  return true;
}

async function probeAgent() {
  const entry = agentEntry();
  // Never resurrect an agent the user explicitly disabled on this client.
  if (entry.enabled || entry.disabledAt || !currentTarget() || stopping) return false;
  if (Date.now() < agentProbeAt) return false;
  agentProbeAt = Date.now() + 120000;
  try {
    return await adoptAgent(await agentClient.status(runRemote));
  } catch {
    return false;
  }
}

function agentStateView() {
  const entry = agentEntry();
  return {
    enabled: Boolean(entry.enabled),
    adopted: Boolean(agentRuntime.adopted),
    dataDir: entry.dataDir || null,
    installed: agentRuntime.installed,
    healthy: agentRuntime.healthy,
    fallback: agentRuntime.fallback,
    error: agentRuntime.error,
    health: agentRuntime.health,
    watch: agentRuntime.watch,
    version: agentRuntime.version,
    lastSyncAt: agentRuntime.lastSyncAt || null,
    channels: agentRuntime.channels,
    config: agentRuntime.config,
    versionStale: Boolean(agentRuntime.versionStale),
  };
}

const errorWithStatus = (status, message) => {
  const e = new Error(message);
  e.status = status;
  return e;
};

async function readJson(req) {
  const reader = req.body?.getReader();
  const decoder = new TextDecoder();
  let body = '';
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        body += decoder.decode(value, { stream: true });
        if (body.length > 8192) {
          // Keep the HTTP connection open long enough to send the error response.
          void reader.cancel().catch(() => {});
          throw errorWithStatus(413, '请求体过大');
        }
      }
      body += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  try {
    const input = JSON.parse(body || '{}');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    return input;
  } catch {
    throw errorWithStatus(400, '请求格式错误');
  }
}

/* ---------- 凭据存储与登录配置 ---------- */

const memSecrets = new Map();
const secretFile = (account) => join(DATA_DIR, 'secrets', createHash('sha1').update(account).digest('hex'));

function keychain(args) {
  return new Promise((res, rej) => {
    execFile('security', args, { timeout: 8000, maxBuffer: 1 << 20 }, (err, _stdout, stderr) => {
      if (err) {
        // 不要回传 err.message，它会包含完整命令行和明文密码
        rej(new Error(String(stderr || '').trim().split('\n')[0] || '钥匙串操作失败'));
      } else {
        res(String(stderr || ''));
      }
    });
  });
}

// Windows 没有钥匙串 CLI，用 DPAPI（当前用户）加密后落盘；密码经环境变量传入，不进命令行
function runPowershell(script, extraEnv) {
  return new Promise((res, rej) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`],
      { timeout: 8000, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, ...extraEnv } },
      (err, stdout, stderr) => {
        if (err) {
          rej(new Error(String(stderr || '').trim().split('\n')[0] || '凭据操作失败'));
        } else {
          res(String(stdout || ''));
        }
      },
    );
  });
}

async function secretGet(account) {
  if (IS_WIN) {
    try {
      // 以 base64 回传，避免 PowerShell 控制台编码破坏非 ASCII 密码
      const out = await runPowershell(
        '$sec = Get-Content -Raw -LiteralPath $env:GM_SECRET_FILE | ConvertTo-SecureString; ' +
          '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec); ' +
          'try { $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }; ' +
          '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p))',
        { GM_SECRET_FILE: secretFile(account) },
      );
      return Buffer.from(out.trim(), 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  if (!IS_MAC) return memSecrets.get(account) ?? null;
  try {
    const stderr = await keychain(['find-generic-password', '-s', KC_SERVICE, '-a', account, '-g']);
    // security -w prints non-ASCII passwords as unmarked hex. -g identifies the encoding.
    const hex = /^password: 0x([0-9a-f]+)\b/im.exec(stderr);
    if (hex) return Buffer.from(hex[1], 'hex').toString('utf8');
    return /^password: "(.*)"$/m.exec(stderr)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function secretSet(account, pw) {
  if (IS_WIN) {
    await mkdir(join(DATA_DIR, 'secrets'), { recursive: true });
    await runPowershell(
      '$sec = ConvertTo-SecureString -String $env:GM_SECRET -AsPlainText -Force; ' +
        'ConvertFrom-SecureString -SecureString $sec | Set-Content -NoNewline -LiteralPath $env:GM_SECRET_FILE',
      { GM_SECRET_FILE: secretFile(account), GM_SECRET: pw },
    );
    return;
  }
  if (!IS_MAC) {
    memSecrets.set(account, pw);
    return;
  }
  await keychain(['add-generic-password', '-U', '-s', KC_SERVICE, '-a', account, '-w', pw]);
}

async function secretDelete(account) {
  if (IS_WIN) {
    try {
      await unlink(secretFile(account));
    } catch {}
    return;
  }
  if (!IS_MAC) {
    memSecrets.delete(account);
    return;
  }
  try {
    await keychain(['delete-generic-password', '-s', KC_SERVICE, '-a', account]);
  } catch {}
}

function validConfig(cfg) {
  return Boolean(
    cfg &&
      typeof cfg.host === 'string' && cfg.host &&
      typeof cfg.user === 'string' && cfg.user &&
      Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536,
  );
}

async function writeConfigFile(cfg) {
  await mkdir(DATA_DIR, { recursive: true });
  const body = JSON.stringify(
    cfg.mode === 'password'
      ? { mode: 'password', host: cfg.host, port: cfg.port, user: cfg.user, fingerprint: cfg.fingerprint || null }
      : { mode: 'key', host: cfg.host },
    null,
    2,
  ) + '\n';
  const tmp = CONN_FILE + '.tmp';
  try {
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, CONN_FILE);
    savedConfig = true;
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function loadConnection() {
  try {
    const cfg = JSON.parse(await readFile(CONN_FILE, 'utf8'));
    if (cfg && cfg.mode === 'key') {
      if (typeof cfg.host !== 'string' || !cfg.host) return;
      active.mode = 'key';
      active.host = cfg.host;
      active.port = 22;
      active.user = null;
      active.fingerprint = null;
      historyFile = historyFileFor({ mode: 'key', host: cfg.host });
      savedConfig = true;
      return;
    }
    if (!validConfig(cfg)) return;
    active.mode = 'password';
    active.host = cfg.host;
    active.port = cfg.port;
    active.user = cfg.user;
    active.fingerprint = typeof cfg.fingerprint === 'string' ? cfg.fingerprint : null;
    historyFile = historyFileFor({ ...active, mode: 'password' });
    savedConfig = true;
    password = await secretGet(accountKey(active));
  } catch {}
}

/* ---------- ssh2 密码连接 ---------- */

const fingerprintOf = (key) =>
  'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

function connectSsh2(cfg, pw, knownFingerprint) {
  return new Promise((res, rej) => {
    const client = new Client();
    let fingerprint = null;
    let mismatch = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {}
      if (mismatch) {
        const e = new Error('主机指纹与上次不一致，服务器可能被冒充或重装过；确认后可勾选“信任新的主机指纹”再试');
        e.code = 'FINGERPRINT_MISMATCH';
        e.fingerprint = fingerprint;
        e.stored = knownFingerprint;
        rej(e);
      } else {
        rej(err);
      }
    };
    client.on('ready', () => {
      if (settled) return;
      settled = true;
      res({ client, fingerprint });
    });
    client.on('error', fail);
    client.connect({
      host: cfg.host,
      port: cfg.port,
      username: cfg.user,
      password: pw,
      readyTimeout: 10000,
      keepaliveInterval: 15000,
      hostVerifier: (key) => {
        fingerprint = fingerprintOf(key);
        if (knownFingerprint && knownFingerprint !== fingerprint) {
          mismatch = true;
          return false;
        }
        return true;
      },
    });
  });
}

function closeSsh2() {
  const client = ssh2Client;
  ssh2Client = null;
  ssh2Ready = false;
  try {
    client?.end();
  } catch {}
}

function getSsh2Client() {
  if (ssh2Client && ssh2Ready) return Promise.resolve(ssh2Client);
  if (ssh2Connecting) return ssh2Connecting;
  ssh2Connecting = (async () => {
    if (!password) throw new Error('系统凭据存储中找不到这台服务器的密码，请重新登录');
    const { client } = await connectSsh2(active, password, active.fingerprint);
    if (active.mode !== 'password') {
      try {
        client.end();
      } catch {}
      throw new Error('连接目标已切换');
    }
    ssh2Client = client;
    ssh2Ready = true;
    const drop = () => {
      if (ssh2Client === client) {
        ssh2Client = null;
        ssh2Ready = false;
      }
    };
    client.on('close', drop);
    client.on('error', drop);
    return client;
  })().finally(() => {
    ssh2Connecting = null;
  });
  return ssh2Connecting;
}

function execSsh2(client, script) {
  return new Promise((res, rej) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      closeSsh2();
      rej(new Error('SSH 命令超时'));
    }, REMOTE_TIMEOUT);
    client.exec(script, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        if (!done) {
          done = true;
          rej(err);
        }
        return;
      }
      let out = '';
      let errOut = '';
      stream.on('data', (d) => {
        out += d;
      });
      stream.stderr.on('data', (d) => {
        errOut += d;
      });
      stream.on('close', (code) => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        if (code === 0) res(out);
        else rej(new Error(String(errOut).trim().split('\n')[0] || `SSH 命令退出码 ${code}`));
      });
      stream.on('error', (e) => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        rej(e);
      });
    });
  });
}

async function runViaSsh2(script) {
  try {
    return await execSsh2(await getSsh2Client(), script);
  } catch (err) {
    if (stopping || !password || active.mode !== 'password') throw err;
    closeSsh2();
    return execSsh2(await getSsh2Client(), script);
  }
}

/* ---------- 系统 ssh（默认免密目标） ---------- */

const execRemoteKey = (script, target) =>
  new Promise((res, rej) => {
    if (DESKTOP && !IS_WIN) keyTargets.add(target);
    execFile(SSH_COMMAND, [...sshArgsFor(target), script], { timeout: REMOTE_TIMEOUT, maxBuffer: 8 << 20, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message || err).trim().split('\n')[0];
        const e = new Error(msg || 'ssh 执行失败');
        e.exitCode = err.code;
        e.killed = err.killed;
        rej(e);
      } else {
        res(String(stdout || ''));
      }
    });
  });

async function runViaKey(script, target = keyTarget()) {
  try {
    return await execRemoteKey(script, target);
  } catch (err) {
    // Mac 睡眠或断网后 ControlMaster 的旧 socket 可能失效，清掉重试一次
    if (!stopping && (err.exitCode === 255 || err.killed)) {
      try {
        await unlink(controlPathFor(target));
      } catch {}
      return execRemoteKey(script, target);
    }
    throw err;
  }
}

const runRemote = (script) => (active.mode === 'password' ? runViaSsh2(script) : runViaKey(script));

/* ---------- 采样 ---------- */

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

const basename = (p) => p.split('/').pop();

function taskTitle(cmd) {
  const toks = cmd.trim().split(/\s+/);
  const i = toks.findIndex((t) => /\.py$/.test(t) || t.endsWith('llamafactory-cli'));
  if (i < 0) return { title: basename(toks[0] || cmd), sub: toks.slice(1).join(' ') };
  let title = basename(toks[i]);
  let j = i + 1;
  const next = toks[j];
  if (next && !next.startsWith('-') && !next.includes('/') && !next.includes('=')) {
    title += ' ' + next;
    j++;
  }
  const rest = toks.slice(j);
  const cfg = cmd.match(/--config[= ]+(\S+)/);
  if (cfg) title += ' · ' + basename(cfg[1]).replace(/\.(ya?ml|json|py)$/i, '');
  const seedIdx = rest.findIndex((t) => /^--(?:random_)?seed(?:=|$)/.test(t));
  let seedVal = null;
  if (seedIdx >= 0) {
    const tok = rest[seedIdx];
    seedVal = tok.includes('=') ? tok.split('=')[1] : rest[seedIdx + 1];
    rest.splice(seedIdx, tok.includes('=') ? 1 : 2);
  }
  let sub = rest.join(' ');
  if (seedVal != null) sub = `seed ${seedVal} · ${sub}`;
  return { title, sub };
}

function splitSections(out) {
  const parts = {};
  let cur = null;
  for (const line of out.split('\n')) {
    const m = /^#(HOST|UP|GPU|APPS|PS|USER|END)\s*$/.exec(line);
    if (m) {
      cur = m[1];
      parts[cur] = [];
      continue;
    }
    if (cur) parts[cur].push(line);
  }
  return parts;
}

function parseGpus(lines) {
  return lines
    .join('\n')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const p = line.split(',').map((s) => s.trim());
      return {
        index: Number(p[0]),
        name: p[1],
        uuid: p[2],
        util: num(p[3]),
        memUsed: num(p[4]),
        memTotal: num(p[5]),
        temp: num(p[6]),
        power: num(p[7]),
        powerLimit: num(p[8]),
        clock: num(p[9]),
        mig: p[10] || null,
        driver: p[11] || null,
      };
    })
    .sort((a, b) => a.index - b.index);
}

// A target switch invalidates old samples and swaps the history as one operation.
async function resetForTarget(file) {
  generation++;
  notifier.resetTarget(generation);
  cudaVersion = null;
  loginUser = null;
  snapshot = null;
  lastError = null;
  lastGoodAt = null;
  historyFile = file;
  await loadAgentCursor();
  adoptAgentWatch();
  agentProbeAt = 0;
  await historyStore.use(file);
}

async function ensureCuda(gen) {
  if (cudaVersion || cudaPending) return;
  cudaPending = true;
  try {
    const out = await runRemote(CUDA_SCRIPT);
    if (gen !== generation) return;
    const m = out.match(/\d+\.\d+/);
    if (m) cudaVersion = m[0];
  } catch {} finally {
    cudaPending = false;
  }
}

function errorSnapshot() {
  return {
    target: targetLabel(),
    host: null,
    cuda: cudaVersion,
    uptime: null,
    sampledAt: null,
    pollMs,
    loginUser,
    gpus: [],
    tasks: [],
    users: [],
    error: lastError,
  };
}

async function sampleDirect(gen) {
  const out = await runRemote(SAMPLE_SCRIPT);
  if (gen !== generation) return;
  const parts = splitSections(out);
  if (!parts.END) throw new Error('远程采样输出不完整');

  const gpus = parseGpus(parts.GPU || []);
  if (!gpus.length) throw new Error('远程 nvidia-smi 未返回显卡');

  const apps = (parts.APPS || [])
    .join('\n')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [uuid, pid, mem] = line.split(',').map((s) => s.trim());
      return { uuid, pid: Number(pid), memMib: parseInt(mem, 10) || 0 };
    });

  const procs = new Map();
  for (const line of parts.PS || []) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(\d+)\s+(\S+(?:\s+\S+){4})\s+(.*)$/);
    if (m) procs.set(Number(m[1]), { user: m[2], elapsed: Number(m[3]), started: m[4], cmd: m[5].trim() });
  }

  const byUuid = new Map(gpus.map((g) => [g.uuid, g.index]));
  const tasks = apps
    .filter((a) => procs.has(a.pid) && byUuid.has(a.uuid))
    .map((a) => {
      const p = procs.get(a.pid);
      const { title, sub } = taskTitle(p.cmd);
      return {
        pid: a.pid,
        user: p.user,
        gpu: byUuid.get(a.uuid),
        memMib: a.memMib,
        elapsed: p.elapsed,
        cmd: p.cmd,
        title,
        sub,
      };
    })
    .sort((a, b) => a.gpu - b.gpu || b.memMib - a.memMib);

  const userMap = new Map();
  for (const t of tasks) {
    const u = userMap.get(t.user) || { user: t.user, memMib: 0, tasks: 0 };
    u.memMib += t.memMib;
    u.tasks += 1;
    userMap.set(t.user, u);
  }
  const users = [...userMap.values()].sort((a, b) => b.memMib - a.memMib);

  const host = (parts.HOST || []).map((s) => s.trim()).filter(Boolean).pop() || active.host || SSH_HOST;
  const upSec = parseFloat(((parts.UP || []).join(' ').trim().split(/\s+/))[0]);
  const uptime = Number.isFinite(upSec) ? Math.round(upSec) : null;
  loginUser = (parts.USER || []).map((s) => s.trim()).filter(Boolean).pop() || null;

  const now = Date.now();
  for (const gpu of gpus) {
    gpu.taskMem = tasks.filter((task) => task.gpu === gpu.index && task.memMib > 0).map((task) => [
      `${task.pid}:${procs.get(task.pid).started}`, `${task.title.slice(0, 80)} #${task.pid}`, task.memMib, task.user,
    ]);
  }
  const row = {
    t: now,
    util: gpus.map((g) => g.util),
    mem: gpus.map((g) => g.memUsed),
    temp: gpus.map((g) => g.temp),
    taskMem: gpus.map((g) => g.taskMem),
  };
  historyStore.append(row);
  historyStore.trim(now);
  if (gen !== generation) return;
  // Capture the file before the await: a switch during the write must not redirect this row.
  const file = historyFile;
  await historyStore.persist(row, file);
  if (gen !== generation) return;

  snapshot = {
    target: targetLabel(),
    host,
    cuda: cudaVersion,
    uptime,
    sampledAt: now,
    pollMs,
    loginUser,
    gpus,
    tasks,
    users,
    error: null,
  };
  lastError = null;
  lastGoodAt = now;
  if (!agentEntry().enabled) {
    try { notifier.onSample(snapshot, gen); } catch {}
    if (!stopping && !cudaPending) cudaTask = ensureCuda(gen);
  }
}

function markAgentDown(err) {
  const message = String((err && err.message) || err || '离线监控不可用').split('\n')[0].slice(0, 200);
  if (/No such file|can't open file|没有那个文件|不存在/.test(message)) {
    // The agent was removed from the target (another client, or a manual purge).
    // Drop the adopted entry so the next poll falls back to direct sampling.
    const key = agentKey();
    delete agentTargets[key];
    void saveAgentConfigs();
    notifier.setWatch(null);
    agentRuntime = { ...freshAgentRuntime(), error: message };
    agentProbeAt = 0;
    return;
  }
  agentRuntime.healthy = false;
  agentRuntime.fallback = true;
  agentRuntime.error = message;
  agentRuntime.lastSyncAt = agentRuntime.lastSyncAt || null;
  if (!agentRuntime.retryAt || Date.now() >= agentRuntime.retryAt) {
    agentRuntime.retryAt = Date.now() + (message.includes('尚未') || message.includes('同步') ? 1500 : 30000);
  }
}

async function ingestAgentRows(gen, payload) {
  const file = historyFile;
  const incoming = [];
  let maxSeq = agentCursor.seq;
  let maxT = agentCursor.t;
  for (const row of payload.rows || []) {
    if (!row || !Number.isFinite(row.t) || !Array.isArray(row.util)) continue;
    maxSeq = Math.max(maxSeq, row.seq || 0);
    maxT = Math.max(maxT, row.t);
    incoming.push({
      t: row.t,
      util: row.util,
      mem: row.mem || [],
      temp: row.temp || [],
      taskMem: row.taskMem || [],
    });
  }
  if (!incoming.length) {
    agentCursor = { seq: maxSeq, t: maxT };
    return 0;
  }

  const lastT = historyStore.lastT();
  let added = 0;
  if (incoming[0].t > lastT) {
    // The common path: rows only move forward, so append and persist each one.
    let last = lastT;
    for (const clean of incoming) {
      if (clean.t <= last) continue;
      historyStore.append(clean);
      if (gen !== generation) return added;
      await historyStore.persist(clean, file);
      last = clean.t;
      added += 1;
    }
  } else {
    // A backlog from while the client was closed: merge it by timestamp. It is
    // older than the newest local sample, which is exactly what the old append
    // path used to drop.
    added = historyStore.mergeInMemory(incoming);
    if (gen !== generation) return added;
    await historyStore.writeAll(file);
  }
  agentCursor = { seq: maxSeq, t: maxT };
  if (added) historyStore.trim(Date.now());
  return added;
}

function agentWatchPayload(view = notifier.view()) {
  return view.watch
    ? { cards: view.watch.cards, min_free_gb: view.watch.minFreeGb, rule: { ...view.rule } }
    : null;
}

// Only send the fields the caller is changing. A full write from a second
// client used to overwrite the first client's interval and secrets merely by
// connecting, which is exactly what adopting its config must avoid. `watch` is
// opt-in so a patch that only touches the interval cannot clear it.
async function pushAgentConfig({ armNow = false, watch, fields = null } = {}) {
  const entry = agentEntry();
  if (!entry.enabled) return;
  const payload = { rev: Date.now(), client_id: CLIENT_ID, ...(fields || {}) };
  if (watch !== undefined) payload.watch = watch;
  else if (armNow) payload.watch = agentWatchPayload();
  await agentClient.setConfig(runRemote, payload);
  if (armNow && payload.watch) {
    await agentClient.arm(runRemote, payload.watch);
  }
}

// Secrets are patched one key at a time: an untouched field is never sent, so a
// client with an empty local notify.json cannot clear the other client's token.
async function pushAgentSecrets(patch) {
  const clean = {};
  if (typeof patch?.spt === 'string') clean.spt = patch.spt;
  if (typeof patch?.serverchanKey === 'string') clean.serverchanKey = patch.serverchanKey;
  if (!Object.keys(clean).length) return;
  await agentClient.setSecrets(runRemote, clean);
}

async function sampleViaAgent(gen) {
  const entry = agentEntry();
  if (!entry.enabled) throw new Error('离线监控未启用');
  if (Date.now() < agentRuntime.retryAt) throw new Error(agentRuntime.error || '离线监控正在重试');

  if (!agentRuntime.versionCheckedAt || Date.now() - agentRuntime.versionCheckedAt > 300000) {
    const update = await agentClient.ensureVersion(runRemote);
    agentRuntime.versionCheckedAt = Date.now();
    agentRuntime.installed = true;
    agentRuntime.version = update.version || agentRuntime.version;
    agentRuntime.versionStale = Boolean(update.stale);
  }

  if (!agentRuntime.backfillChecked) {
    const gap = historyStore.lastT()
      ? historyStore.largestGap(Math.max(60000, 5 * pollMs))
      : { from: 0, to: Date.now(), ms: Infinity };
    if (!gap) {
      agentRuntime.backfillChecked = true;
    } else {
      try {
        const probe = await agentClient.sync(runRemote, { after: 0, limit: 1 });
        if (gen !== generation) return;
        const oldest = Number(probe.oldest_t) || 0;
        const latest = Number(probe.latest_t) || 0;
        agentRuntime.backfillChecked = true;
        // Only fetch when the agent has rows inside the hole; otherwise every
        // launch would re-read a gap neither side can fill.
        if (oldest && latest && oldest < gap.to && latest > gap.from) {
          agentCursor = { seq: 0, t: gap.from };
        }
      } catch {
        // Retry on the next sample; the agent may still be reconnecting.
      }
    }
  }

  let payload = null;
  for (let page = 0; page < 20; page += 1) {
    const options = agentCursor.seq
      ? { after: agentCursor.seq }
      : agentCursor.t
        ? { since: agentCursor.t }
        : { after: 0 };
    payload = await agentClient.sync(runRemote, options);
    if (Number.isFinite(payload.latest_seq) && payload.latest_seq < agentCursor.seq) {
      // The agent database was rebuilt: refetch everything it still retains and
      // merge it with the local history instead of skipping the overlap.
      agentCursor = { seq: 0, t: historyStore.oldestT() ? historyStore.oldestT() - 1 : 0 };
      continue;
    }
    await ingestAgentRows(gen, payload);
    if ((payload.rows || []).length < 2000) break;
  }

  if (gen !== generation) return;

  const health = payload.health || {};
  const interval = Number(health.interval_ms) || pollMs;
  const lastSample = Number(health.last_sample_t) || 0;
  if (lastSample && Date.now() - lastSample > Math.max(3 * interval, 15000)) {
    if (Date.now() > (agentRuntime.restartAt || 0)) {
      agentRuntime.restartAt = Date.now() + 60000;
      // An enabled but stopped unit (session ended, crash, reboot) should come
      // back on its own. A disabled one was an explicit choice, so leave it.
      const enabled = await agentClient.isEnabled(runRemote).catch(() => '');
      if (enabled === 'enabled') {
        void agentClient.restart(runRemote).catch(() => {});
      } else if (!enabled) {
        const active = await agentClient.isActive(runRemote).catch(() => '');
        if (active === 'active') void agentClient.restart(runRemote).catch(() => {});
      }
    }
    throw new Error('离线监控采样已停止');
  }

  if (payload.snapshot) {
    snapshot = {
      ...payload.snapshot,
      target: targetLabel(),
      pollMs,
      error: null,
    };
    cudaVersion = payload.snapshot.cuda || cudaVersion;
    loginUser = payload.snapshot.loginUser || loginUser;
    lastError = null;
    lastGoodAt = payload.snapshot.sampledAt || Date.now();
  } else if (!snapshot) {
    snapshot = errorSnapshot();
    lastError = '离线监控正在同步…';
    throw new Error('离线监控尚未产生快照');
  }

  agentRuntime.enabled = true;
  agentRuntime.installed = true;
  agentRuntime.healthy = true;
  agentRuntime.fallback = false;
  agentRuntime.error = null;
  agentRuntime.retryAt = 0;
  agentRuntime.health = health;
  agentRuntime.watch = payload.watch || null;
  agentRuntime.version = payload.agent?.version || agentRuntime.version;
  if (payload.channels) agentRuntime.channels = payload.channels;
  if (payload.config) mirrorAgentConfig(payload.config, payload.watch && payload.watch.state);
  agentRuntime.lastSyncAt = Date.now();
  await saveAgentCursor();

  if (Number(health.interval_ms)) applyAgentInterval(health.interval_ms);

  if (payload.watch && payload.watch.state === 'ended') {
    if (notifier.view().watch) await notifier.cancelWatch();
    rememberAgentWatch(null);
  }
}

async function sample(gen) {
  if (!agentEntry().enabled) {
    await probeAgent();
    if (gen !== generation) return;
  }
  if (!agentEntry().enabled) return sampleDirect(gen);
  try {
    await sampleViaAgent(gen);
    return;
  } catch (err) {
    if (gen !== generation) return;
    markAgentDown(err);
  }
  await sampleDirect(gen);
}

function schedulePoll(delay) {
  if (!stopping) pollTimer = setTimeout(() => { sampling = loop(); }, delay);
}

async function enableAgent(input = {}) {
  if (!currentTarget()) throw errorWithStatus(400, '请先连接一台服务器');
  // A second client on the same account must inherit what is already installed
  // instead of reinstalling it with its own (possibly empty) settings.
  const existing = await agentClient.status(runRemote).catch(() => null);
  if (existing && existing.config) {
    await adoptAgent(existing);
    rememberAgentWatch(notifier.view().watch);
    // Status reads the config files, so it works even when the unit is stopped.
    // Re-enabling must actually start sampling again.
    const active = await agentClient.isActive(runRemote).catch(() => '');
    if (active !== 'active') await agentClient.start(runRemote).catch(() => {});
    return { ok: true, adopted: true, ...agentStateView() };
  }
  // The script may exist while status is temporarily unreadable. Reinstalling
  // then would overwrite the other client's data directory and secrets.
  if (await agentClient.remoteHash(runRemote).catch(() => null)) {
    throw errorWithStatus(409, '这台服务器已安装离线监控，但暂时读不到配置；请稍后重试，不要重复安装');
  }
  let pre;
  try {
    pre = await agentClient.preflight(runRemote);
  } catch (err) {
    throw errorWithStatus(502, `无法探测 target：${String(err.message || err).slice(0, 160)}`);
  }
  if (!pre.python) throw errorWithStatus(502, 'target 上没有可用的 python3');
  const [major, minor] = pre.python.split('.').map(Number);
  if (!(major > 3 || (major === 3 && minor >= 8))) {
    throw errorWithStatus(502, `target 的 Python 是 ${pre.python}，需要 3.8 或更高`);
  }
  if (!/^(running|degraded|starting)$/.test(String(pre.systemd || '').trim())) {
    throw errorWithStatus(502, 'target 上没有可用的 systemd --user，无法常驻离线监控');
  }
  const dataDir = String(input.dataDir || pre.suggestedDataDir || pre.defaultDataDir || '').trim();
  if (!dataDir.startsWith('/')) throw errorWithStatus(400, '数据目录必须是绝对路径');
  const disk = (pre.candidates || []).find((candidate) =>
    dataDir === candidate.path || dataDir.startsWith(candidate.path.replace(/\/\.gpu-monitor-agent$/, '') + '/'),
  ) || (pre.candidates || [])[0];
  if (disk && disk.freeKb * 1024 < 512 * 1024 * 1024) {
    throw errorWithStatus(400, `数据目录所在磁盘只剩 ${(disk.freeKb / 1024 / 1024).toFixed(1)} GB，至少需要 512 MB`);
  }
  const maxBytes = agentClient.maxBytesFor(disk ? disk.freeKb : 0);

  let result;
  try {
    result = await agentClient.install(runRemote, {
      dataDir,
      label: targetLabel(),
      intervalMs: pollMs,
      maxBytes,
      tryLinger: true,
    });
  } catch (err) {
    throw errorWithStatus(502, `安装离线监控失败：${String(err.message || err).slice(0, 200)}`);
  }

  const key = agentKey();
  agentTargets[key] = {
    enabled: true,
    dataDir: result.data_dir || dataDir,
    intervalMs: pollMs,
    maxBytes,
    installedAt: Date.now(),
    version: result.version || agentClient.AGENT_VERSION,
    label: targetLabel(),
  };
  await saveAgentConfigs();
  agentRuntime = {
    ...freshAgentRuntime(),
    enabled: true,
    installed: true,
    version: result.version || agentClient.AGENT_VERSION,
  };
  rememberAgentWatch(notifier.view().watch);
  if (!agentCursor.seq && !agentCursor.t) {
    // Start from the oldest local sample so the agent's backlog can be merged.
    agentCursor = { seq: 0, t: historyStore.oldestT() ? historyStore.oldestT() - 1 : 0 };
  }
  try {
    await pushAgentConfig({
      armNow: Boolean(notifier.view().watch),
      fields: { label: targetLabel(), interval_ms: pollMs, retain_ms: RETAIN_MS, max_bytes: maxBytes },
    });
    await pushAgentSecrets(notifier.secrets());
  } catch (err) {
    agentRuntime.error = `配置下发失败：${String(err.message || err).slice(0, 160)}`;
  }
  return { ok: true, linger: String(result.linger || pre.linger || '').replace(/^Linger=/, ''), ...agentStateView() };
}

async function disableAgent() {
  const key = agentKey();
  const entry = agentTargets[key];
  try {
    await agentClient.disable(runRemote);
  } catch {}
  if (entry) {
    agentTargets[key] = { ...entry, enabled: false, disabledAt: Date.now() };
    await saveAgentConfigs();
  }
  agentRuntime = { ...freshAgentRuntime(), enabled: false };
  return { ok: true, ...agentStateView() };
}

async function uninstallAgent(input = {}) {
  const key = agentKey();
  const entry = agentTargets[key];
  let result = null;
  try {
    result = await agentClient.uninstall(runRemote, {
      purge: input.purge !== false,
      dataDir: entry && entry.dataDir ? entry.dataDir : null,
    });
  } catch (err) {
    throw errorWithStatus(502, `移除离线监控失败：${String(err.message || err).slice(0, 200)}`);
  }
  delete agentTargets[key];
  await saveAgentConfigs();
  agentCursor = { seq: 0, t: 0 };
  await saveAgentCursor();
  agentRuntime = freshAgentRuntime();
  return { ok: true, purged: result && result.purged ? result.purged : null, ...agentStateView() };
}

async function loop() {
  sampleBusy = true;
  try {
    if (switching) {
      schedulePoll(250);
      return;
    }
    if (!currentTarget()) {
      // 没有默认服务器：等用户在界面里选一台，不反复试连
      snapshot = null;
      lastError = null;
      notifier.markUnknown();
      schedulePoll(1000);
      return;
    }
    const started = Date.now();
    const gen = generation;
    try {
      await sample(gen);
    } catch (err) {
      if (gen === generation) {
        lastError = String(err && err.message ? err.message : err).split('\n')[0].slice(0, 200);
        notifier.markUnknown();
        if (!snapshot) snapshot = errorSnapshot();
      }
    }
    schedulePoll(Math.max(250, pollMs - (Date.now() - started)));
  } finally {
    sampleBusy = false;
  }
}

/* ---------- 登录 / 清除 ---------- */

async function loginPassword(input) {
  const host = String(input.host ?? '').trim();
  const port = Number(input.port ?? 22);
  const user = String(input.user ?? '').trim();
  const pw = String(input.password ?? '');
  const trustNew = input.trustNewFingerprint === true;
  if (!host || host.length > 253 || /[\s\0]/.test(host)) throw errorWithStatus(400, '主机地址不合法');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw errorWithStatus(400, '端口需在 1–65535 之间');
  if (!user || user.length > 64 || /[\s\0]/.test(user)) throw errorWithStatus(400, '用户名不合法');
  if (!pw) throw errorWithStatus(400, '请输入密码');
  if (pw.length > 1024) throw errorWithStatus(400, '密码过长');

  const cfg = { host, port, user, fingerprint: null };
  const same = active.mode === 'password' && active.host === host && active.port === port && active.user === user;
  const known = !trustNew && same ? active.fingerprint : null;

  switching = true;
  let probe = null;
  try {
    const { client, fingerprint } = await connectSsh2(cfg, pw, known);
    probe = client;
    cfg.fingerprint = fingerprint;

    const out = await execSsh2(probe, SAMPLE_SCRIPT);
    const parts = splitSections(out);
    if (!parts.END) throw errorWithStatus(502, 'SSH 已连接，但远程采样失败');
    const gpus = parseGpus(parts.GPU || []);
    if (!gpus.length) throw errorWithStatus(502, 'SSH 已连接，但没有读到显卡');
    const hostname = (parts.HOST || []).map((s) => s.trim()).filter(Boolean).pop() || host;

    const oldAccount = active.mode === 'password' ? accountKey(active) : null;
    const newAccount = accountKey(cfg);
    const previousPassword = password;
    await secretSet(newAccount, pw);
    try {
      await writeConfigFile({ ...cfg, mode: 'password' });
    } catch (err) {
      // Re-saving the same account must not destroy its previous credential.
      if (oldAccount === newAccount && previousPassword != null) await secretSet(newAccount, previousPassword).catch(() => {});
      else await secretDelete(newAccount);
      throw err;
    }

    closeSsh2();
    active.mode = 'password';
    active.host = host;
    active.port = port;
    active.user = user;
    active.fingerprint = fingerprint;
    password = pw;
    ssh2Client = probe;
    ssh2Ready = true;
    const drop = () => {
      if (ssh2Client === probe) {
        ssh2Client = null;
        ssh2Ready = false;
      }
    };
    probe.on('close', drop);
    probe.on('error', drop);
    if (oldAccount && oldAccount !== newAccount) await secretDelete(oldAccount);

    await resetForTarget(historyFileFor({ ...active, mode: 'password' }));
    return { ok: true, mode: 'password', target: targetLabel(), host: hostname, gpus: gpus.length };
  } catch (err) {
    if (probe) {
      try {
        probe.end();
      } catch {}
    }
    throw err;
  } finally {
    switching = false;
  }
}

async function loginKey(input) {
  const alias = String(input.host ?? '').trim();
  if (!alias || alias.length > 253 || /[\s\0]/.test(alias) || alias.startsWith('-')) {
    throw errorWithStatus(400, 'SSH 别名或主机不合法');
  }

  switching = true;
  try {
    // 先用目标别名跑一遍采样脚本，确认免密可用后再切换
    const out = await runViaKey(SAMPLE_SCRIPT, alias);
    const parts = splitSections(out);
    if (!parts.END) throw errorWithStatus(502, 'SSH 已连接，但远程采样失败');
    const gpus = parseGpus(parts.GPU || []);
    if (!gpus.length) throw errorWithStatus(502, 'SSH 已连接，但没有读到显卡');
    const hostname = (parts.HOST || []).map((s) => s.trim()).filter(Boolean).pop() || alias;

    const oldAccount = active.mode === 'password' ? accountKey(active) : null;
    await writeConfigFile({ mode: 'key', host: alias });
    closeSsh2();
    password = null;
    active.mode = 'key';
    active.host = alias;
    active.port = 22;
    active.user = null;
    active.fingerprint = null;
    if (oldAccount) await secretDelete(oldAccount);

    await resetForTarget(historyFileFor({ mode: 'key', host: alias }));
    return { ok: true, mode: 'key', target: targetLabel(), host: hostname, gpus: gpus.length };
  } finally {
    switching = false;
  }
}

async function login(input) {
  if (input.mode === 'key') return loginKey(input);
  return loginPassword(input);
}

async function sshHostAliases() {
  try {
    const raw = await readFile(join(os.homedir(), '.ssh', 'config'), 'utf8');
    const hosts = [];
    for (const line of raw.split('\n')) {
      const m = /^\s*Host\s+(.+?)\s*$/i.exec(line.replace(/#.*/, ''));
      if (!m) continue;
      for (const alias of m[1].split(/\s+/)) {
        if (!alias || /[*?!]/.test(alias) || hosts.includes(alias)) continue;
        hosts.push(alias);
      }
    }
    return hosts;
  } catch {
    return [];
  }
}

async function logout() {
  switching = true;
  try {
    closeSsh2();
    const account = active.mode === 'password' ? accountKey(active) : null;
    try {
      await unlink(CONN_FILE);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (account) await secretDelete(account);
    active.mode = 'key';
    active.host = null;
    active.port = 22;
    active.user = null;
    active.fingerprint = null;
    savedConfig = false;
    password = null;
    await resetForTarget(HISTORY_DEFAULT);
    return { ok: true, target: targetLabel() };
  } finally {
    switching = false;
  }
}

/* ---------- 运行时设置 ---------- */

function applyPollMs(ms, push = true) {
  pollMs = ms;
  historyStore.setPollMs(ms);
  notifier.setPollMs(ms);
  if (push && agentEntry().enabled && currentTarget()) {
    void pushAgentConfig({ fields: { interval_ms: ms } }).catch((err) => {
      agentRuntime.error = `配置下发失败：${String(err.message || err).slice(0, 160)}`;
    });
  }
}

async function loadSettings() {
  try {
    const raw = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'));
    if (POLL_OPTIONS.includes(raw?.pollMs)) pollMs = raw.pollMs;
    if (typeof raw?.myUser === 'string' && raw.myUser.trim().length <= 64 && !/[\s\0]/.test(raw.myUser.trim())) {
      myUser = raw.myUser.trim();
    }
  } catch {}
}

async function saveSettings() {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${SETTINGS_FILE}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ pollMs, myUser }, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, SETTINGS_FILE);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/* ---------- 生命周期与共用请求处理 ---------- */

export async function startMonitor() {
  await loadAgentConfigs();
  await loadSettings();
  applyPollMs(pollMs, false);
  await loadConnection();
  await loadAgentCursor();
  await historyStore.use(historyFile);
  await notifier.load();
  adoptAgentWatch();
  schedulePoll(0);
}

export async function stopMonitor() {
  stopping = true;
  notifier.stop();
  clearTimeout(pollTimer);
  await Promise.allSettled([sampling, cudaTask, connectionChange]);
  closeSsh2();
  await Promise.all([...keyTargets].map((target) => new Promise((done) => {
    execFile('ssh', ['-S', controlPathFor(target), '-O', 'exit', '--', target], { timeout: 1000 }, () => done());
  })));
}

async function changeConnection(change) {
  if (stopping) throw errorWithStatus(503, '监控正在退出');
  if (connectionChange) throw errorWithStatus(409, '正在处理另一项登录操作');
  connectionChange = change();
  try {
    return await connectionChange;
  } finally {
    connectionChange = null;
  }
}

const connectionInfo = () =>
  active.mode === 'password'
    ? { mode: 'password', host: active.host, port: active.port, user: active.user }
    : { mode: 'key', host: keyTarget() };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export async function handleRequest(req) {
  const url = new URL(req.url);
  const sendJson = (status, body) => Response.json(body, {
    status,
    headers: { 'content-type': MIME['.json'], 'cache-control': 'no-store' },
  });

  if (url.pathname === '/api/state') {
    const now = Date.now();
    const params = url.searchParams;
    const span = params.has('minutes') ? Number(params.get('minutes')) * 60000 : rawHistoryMs();
    const to = params.has('to') ? Number(params.get('to')) : now;
    const from = params.has('from') ? Number(params.get('from')) : to - span;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return sendJson(400, { error: '时间范围无效' });
    }
    const selectedHistory = historyStore.window(Math.max(now - RETAIN_MS, from), Math.min(now, to));
    const configured = Boolean(currentTarget());
    const body = snapshot
      ? {
          ...snapshot,
          history: selectedHistory,
          error: lastError,
          lastGoodAt,
          configured,
          mode: active.mode,
          myUser,
          saved: savedConfig,
          connection: connectionInfo(),
          notify: notifier.state(),
          agent: agentStateView(),
        }
      : {
          target: configured ? targetLabel() : null,
          host: null,
          sampledAt: null,
          gpus: [],
          tasks: [],
          users: [],
          history: selectedHistory,
          error: configured ? '正在采样…' : null,
          pollMs,
          loginUser,
          configured,
          mode: active.mode,
          myUser,
          saved: savedConfig,
          connection: connectionInfo(),
          notify: notifier.state(),
          agent: agentStateView(),
        };
    return sendJson(snapshot ? 200 : 503, body);
  }

  if (url.pathname === '/api/settings') {
    if (req.method === 'GET') {
      return sendJson(200, { pollMs, myUser });
    }
    if (req.method === 'PUT') {
      if (!/^application\/json\b/.test(req.headers.get('content-type') || '')) {
        return sendJson(415, { error: '请使用 application/json' });
      }
      try {
        const input = await readJson(req);
        let changed = false;
        let next;
        if (input?.pollMs !== undefined) {
          next = Number(input.pollMs);
          if (!POLL_OPTIONS.includes(next)) {
            return sendJson(400, { error: '刷新频率只能是 1、2 或 5 秒' });
          }
        }
        let nextUser;
        if (input?.myUser !== undefined) {
          if (typeof input.myUser !== 'string') {
            return sendJson(400, { error: '用户名格式不正确' });
          }
          nextUser = input.myUser.trim();
          if (nextUser.length > 64 || /[\s\0]/.test(nextUser)) {
            return sendJson(400, { error: '用户名不能包含空白，最多 64 个字符' });
          }
        }
        if (next !== undefined && next !== pollMs) {
          applyPollMs(next);
          changed = true;
          // 空闲时立即按新间隔开始下一轮；正在采样则让当前循环用新值排下一次
          if (!sampleBusy && !stopping) {
            clearTimeout(pollTimer);
            schedulePoll(0);
          }
        }
        if (nextUser !== undefined && nextUser !== myUser) {
          myUser = nextUser;
          changed = true;
        }
        if (changed) await saveSettings();
        return sendJson(200, { pollMs, myUser });
      } catch (err) {
        return sendJson(err.status || 500, { error: String(err.message || err) });
      }
    }
    return sendJson(405, { error: 'method not allowed' });
  }

  if (url.pathname === '/api/agent') {
    if (req.method === 'GET') {
      let preflight = null;
      if (currentTarget()) {
        try {
          preflight = await agentClient.preflight(runRemote);
        } catch (err) {
          preflight = { error: String(err.message || err).slice(0, 200) };
        }
      }
      return sendJson(200, {
        ...agentStateView(),
        notifyReady: notifier.view().ready,
        preflight,
      });
    }
    if (req.method === 'POST') {
      if (!/^application\/json\b/.test(req.headers.get('content-type') || '')) {
        return sendJson(415, { error: '请使用 application/json' });
      }
      try {
        const input = await readJson(req);
        const action = String(input.action || '');
        if (action === 'enable') return sendJson(200, await enableAgent(input));
        if (action === 'disable') return sendJson(200, await disableAgent());
        if (action === 'uninstall') return sendJson(200, await uninstallAgent(input));
        if (action === 'restart') {
          await agentClient.restart(runRemote);
          return sendJson(200, { ok: true, ...agentStateView() });
        }
        return sendJson(400, { error: '未知的离线监控操作' });
      } catch (err) {
        return sendJson(err.status || 500, { error: String(err.message || err) });
      }
    }
    return sendJson(405, { error: 'method not allowed' });
  }

  if (url.pathname === '/api/ssh-hosts') {
    if (req.method !== 'GET') {
      return sendJson(405, { error: 'method not allowed' });
    }
    return sendJson(200, { default: SSH_HOST || null, hosts: await sshHostAliases() });
  }

  if (url.pathname === '/api/notify') {
    if (req.method === 'GET') {
      return sendJson(200, notifier.view());
    }
    if (req.method === 'PUT') {
      if (!/^application\/json\b/.test(req.headers.get('content-type') || '')) {
        return sendJson(415, { error: '请使用 application/json' });
      }
      try {
        const input = await readJson(req);
        const view = await notifier.update(input);
        if (agentEntry().enabled) {
          const patch = {};
          if (typeof input.spt === 'string' && input.spt.trim() && !input.spt.includes('•')) {
            patch.spt = input.spt.trim();
          }
          if (typeof input.serverchanKey === 'string' && input.serverchanKey.trim() && !input.serverchanKey.includes('•')) {
            patch.serverchanKey = input.serverchanKey.trim();
          }
          try {
            await pushAgentSecrets(patch);
            // The rule lives inside the watch, so a settings save must carry it.
            await pushAgentConfig({ watch: agentWatchPayload() });
          } catch (err) {
            return sendJson(200, { ...view, agentError: String(err.message || err).slice(0, 200) });
          }
        }
        return sendJson(200, view);
      } catch (err) {
        return sendJson(err.status || 500, { error: String(err.message || err) });
      }
    }
    return sendJson(405, { error: 'method not allowed' });
  }

  if (url.pathname === '/api/notify/watch') {
    if (req.method === 'DELETE') {
      // Arm the suppression before the save await, so a sync racing this request
      // cannot re-arm the watch from a stale `armed` reply.
      agentDisarmAt = Date.now() + 10000;
      const view = await notifier.cancelWatch();
      if (agentEntry().enabled) {
        rememberAgentWatch(null);
        try {
          await agentClient.disarm(runRemote);
          agentRuntime.watch = { ...(agentRuntime.watch || {}), state: 'disarmed', qualified: false };
        } catch (err) {
          return sendJson(502, { error: `本机已取消，但远端 agent 未能停止蹲守：${String(err.message || err).slice(0, 160)}` });
        }
      }
      return sendJson(200, view);
    }
    if (req.method === 'POST') {
      if (!/^application\/json\b/.test(req.headers.get('content-type') || '')) {
        return sendJson(415, { error: '请使用 application/json' });
      }
      try {
        const view = await notifier.startWatch(await readJson(req));
        if (agentEntry().enabled) {
          rememberAgentWatch(view.watch);
          try {
            await pushAgentConfig({ armNow: true });
          } catch (err) {
            await notifier.cancelWatch();
            rememberAgentWatch(null);
            throw errorWithStatus(502, `离线监控未能接管蹲守：${String(err.message || err).slice(0, 180)}`);
          }
        }
        return sendJson(200, view);
      } catch (err) {
        return sendJson(err.status || 500, { error: String(err.message || err) });
      }
    }
    return sendJson(405, { error: 'method not allowed' });
  }

  if (url.pathname === '/api/notify/test') {
    if (req.method !== 'POST') {
      return sendJson(405, { error: 'method not allowed' });
    }
    return sendJson(200, await notifier.test());
  }

  if (url.pathname === '/api/connection') {
    if (req.method === 'POST') {
      if (!/^application\/json\b/.test(req.headers.get('content-type') || '')) {
        return sendJson(415, { error: '请使用 application/json' });
      }
      try {
        const input = await readJson(req);
        return sendJson(200, await changeConnection(() => login(input)));
      } catch (err) {
        const body = { error: String(err.message || err) };
        let status = err.status || 502;
        if (err.code === 'FINGERPRINT_MISMATCH') {
          status = 409;
          body.fingerprint = err.fingerprint;
          body.stored = err.stored;
        } else if (err.level === 'client-authentication') {
          status = 401;
        }
        return sendJson(status, body);
      }
    }
    if (req.method === 'DELETE') {
      try {
        if (url.searchParams.get('agent') === 'purge' && agentEntry().enabled && currentTarget()) {
          await agentClient.uninstall(runRemote, {
            purge: true,
            dataDir: agentEntry().dataDir || null,
          }).catch(() => {});
          delete agentTargets[agentKey()];
          await saveAgentConfigs();
        }
        return sendJson(200, await changeConnection(logout));
      } catch (err) {
        return sendJson(err.status || 500, { error: String(err.message || err) });
      }
    }
    return sendJson(405, { error: 'method not allowed' });
  }

  if (url.pathname === '/favicon.ico') {
    return new Response(null, { status: 204 });
  }
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    // 一个残缺的百分号转义不能把进程带走（未处理的 Promise 拒绝会直接退出）
    return new Response('bad request', { status: 400 });
  }
  if (path === '/') path = '/index.html';
  const asset = SCROLLBAR_ASSETS.get(path);
  const file = asset ? join(ROOT, 'node_modules', 'overlayscrollbars', asset) : resolve(PUBLIC, '.' + path);
  if (!asset && !file.startsWith(PUBLIC + sep)) {
    return new Response('forbidden', { status: 403 });
  }
  try {
    const data = await readFile(file);
    const headers = { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' };
    return new Response(data, { headers });
  } catch {
    return new Response('not found', { status: 404 });
  }
}

if (!DESKTOP && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startMonitor();
  const server = createServer(async (req, res) => {
    try {
      const options = { method: req.method, headers: req.headers };
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        options.body = Readable.toWeb(Readable.from(req.iterator({ destroyOnReturn: false })));
        options.duplex = 'half';
      }
      const request = new Request(new URL(req.url, 'http://local'), options);
      const response = await handleRequest(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`端口 ${PORT} 已被占用，可能监控已经在运行：http://${HOST}:${PORT}`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`GPU 监控（${targetLabel()}）: http://${HOST}:${PORT}`);
    if (!currentTarget()) console.log('尚未选择服务器，请在页面侧栏「设置」的 SSH 连接中选择一台。');
  });
}
