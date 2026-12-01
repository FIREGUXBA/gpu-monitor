import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const AGENT_URL = new URL('./agent/agent.py', import.meta.url);
export const AGENT_VERSION = '1.0.0';
export const UNIT_NAME = 'gpu-monitor-agent.service';
export const REMOTE_HOME = '"$HOME/.local/share/gpu-monitor-agent"';
export const REMOTE_AGENT = 'python3 "$HOME/.local/share/gpu-monitor-agent/agent.py"';

let cachedScript = null;
let cachedHash = null;

async function script() {
  if (cachedScript == null) {
    cachedScript = await readFile(AGENT_URL, 'utf8');
    cachedHash = createHash('sha256').update(cachedScript).digest('hex');
  }
  return { text: cachedScript, hash: cachedHash };
}

export async function localHash() {
  await script();
  return cachedHash;
}

const safeArg = (value) => {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
};

const base64 = async (value) => Buffer.from(value, 'utf8').toString('base64');

async function pipeJson(run, command, payload) {
  const encoded = await base64(JSON.stringify(payload));
  const out = await run(
    `printf '%s' '${encoded}' | base64 -d | ${command}`,
  );
  return parseJson(out);
}

function parseJson(out) {
  const text = String(out).trim();
  if (!text) throw new Error('agent 没有返回结果');
  try {
    return JSON.parse(text);
  } catch {
    const line = text.split('\n').filter(Boolean).pop();
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(text.split('\n')[0].slice(0, 200));
    }
  }
}

export async function remoteHash(run) {
  const out = await run(
    `python3 -c 'import hashlib,os; p=os.path.expanduser("~/.local/share/gpu-monitor-agent/agent.py"); print(hashlib.sha256(open(p,"rb").read()).hexdigest() if os.path.exists(p) else "")'`,
  );
  const hash = String(out).trim();
  return hash || null;
}

export function compareVersions(a, b) {
  const parts = (value) => String(value || '').split('.').slice(0, 3).map((n) => parseInt(n, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] > right[i]) return 1;
    if (left[i] < right[i]) return -1;
  }
  return 0;
}

export async function remoteVersion(run) {
  try {
    const out = await run(`${REMOTE_AGENT} --version`);
    return parseJson(out).version || null;
  } catch {
    return null;
  }
}

export async function upload(run) {
  const { text, hash } = await script();
  const encoded = await base64(text);
  // Keep every SSH exec well below the Windows command-line limit (32 KB).
  // Each chunk lives in its own file so a retried chunk overwrites instead of
  // appending twice.
  const chunks = encoded.match(/[\s\S]{1,12000}/g) || [];
  const parts = [];
  await run(`umask 077; mkdir -p ${REMOTE_HOME}; rm -f ${REMOTE_HOME}/agent.py.b64.*`);
  for (let index = 0; index < chunks.length; index += 1) {
    const part = `${REMOTE_HOME}/agent.py.b64.${String(index).padStart(4, '0')}`;
    await run(`printf '%s' '${chunks[index]}' > ${part}`);
    parts.push(part);
  }
  await run(
    `cat ${parts.join(' ')} | base64 -d > ${REMOTE_HOME}/agent.py.new && rm -f ${parts.join(' ')} && ` +
      `python3 ${REMOTE_HOME}/agent.py.new --self-test >/dev/null && ` +
      `if [ -f ${REMOTE_HOME}/agent.py ]; then cp -f ${REMOTE_HOME}/agent.py ${REMOTE_HOME}/agent.py.prev; fi && ` +
      `mv -f ${REMOTE_HOME}/agent.py.new ${REMOTE_HOME}/agent.py && ` +
      `chmod 600 ${REMOTE_HOME}/agent.py && echo ${hash}`,
  );
  return hash;
}

export async function isActive(run) {
  try {
    const out = await run(`systemctl --user is-active ${UNIT_NAME} 2>/dev/null || true`);
    return String(out).trim();
  } catch {
    return '';
  }
}

export async function isEnabled(run) {
  try {
    const out = await run(`systemctl --user is-enabled ${UNIT_NAME} 2>/dev/null || true`);
    return String(out).trim();
  } catch {
    return '';
  }
}

export async function ensureVersion(run) {
  const want = await localHash();
  const have = await remoteHash(run);
  if (have === want) return { uploaded: false, hash: want, version: AGENT_VERSION };
  const remote = await remoteVersion(run);
  // Two clients on the same account must not overwrite each other's script every
  // five minutes. Only the newer client may upgrade; an older one stays read-only.
  if (remote && compareVersions(remote, AGENT_VERSION) > 0) {
    return { uploaded: false, stale: true, hash: have, version: remote };
  }
  await upload(run);
  // Recover a unit that should be running, but never resurrect one another
  // client disabled on purpose.
  const enabled = await isEnabled(run);
  if (enabled === 'enabled' || (enabled === '' && (await isActive(run)) === 'active')) {
    await run(`systemctl --user restart ${UNIT_NAME} || true`);
  }
  return { uploaded: true, hash: want, version: AGENT_VERSION };
}

export async function preflight(run) {
  const out = await run(`
set +e
echo "USER=$(id -un)"
echo "HOME=$HOME"
echo "PY=$(python3 -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null)"
echo "SQLITE=$(python3 -c 'import sqlite3;print(sqlite3.sqlite_version)' 2>/dev/null)"
echo "SYSTEMD=$(systemctl --user is-system-running 2>/dev/null)"
echo "LINGER=$(loginctl show-user $(id -un) -p Linger 2>/dev/null | cut -d= -f2)"
echo "HOME_FREE=$(df -Pk $HOME 2>/dev/null | awk 'NR==2{print $4}')"
echo "HOME_FS=$(df -PTk $HOME 2>/dev/null | awk 'NR==2{print $2}')"
echo "AGENT_VERSION=$(python3 \\"$HOME/.local/share/gpu-monitor-agent/agent.py\\" --version 2>/dev/null)"
for d in /DATACENTER*; do
  u="$d/$(id -un)"
  if [ -d "$u" ]; then
    free=$(df -Pk "$u" 2>/dev/null | awk 'NR==2{print $4}')
    fs=$(df -PTk "$u" 2>/dev/null | awk 'NR==2{print $2}')
    test -w "$u" && writable=1 || writable=0
    echo "CAND=$u|$free|$fs|$writable"
  fi
done
echo "DONE"
`);
  const lines = String(out).split('\n');
  const fields = {};
  const disks = [];
  for (const line of lines) {
    if (line.startsWith('CAND=')) {
      const [path, free, fstype, writable] = line.slice(5).split('|');
      disks.push({ path, freeKb: Number(free) || 0, fstype, writable: writable === '1' });
      continue;
    }
    const index = line.indexOf('=');
    if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1);
  }
  const homeDisk = {
    path: fields.HOME,
    freeKb: Number(fields.HOME_FREE) || 0,
    fstype: fields.HOME_FS,
    writable: true,
  };
  const candidates = [
    homeDisk,
    ...disks.map((disk) => ({ ...disk, path: `${disk.path}/.gpu-monitor-agent` })),
  ].filter((disk) => disk.path && disk.fstype);
  const homeDefault = `${fields.HOME}/.local/share/gpu-monitor-agent/data`;
  const localFs = (fstype) => /^(ext[234]|xfs|btrfs)$/i.test(String(fstype || ''));
  const best = candidates
    .filter((disk) => disk.writable && localFs(disk.fstype) && disk.path !== fields.HOME)
    .sort((a, b) => b.freeKb - a.freeKb)[0];
  const suggestedDataDir = homeDisk.freeKb * 1024 < 2 * 1024 ** 3 && best ? best.path : homeDefault;
  return {
    user: fields.USER || '',
    home: fields.HOME || '',
    python: fields.PY || '',
    sqlite: fields.SQLITE || '',
    systemd: fields.SYSTEMD || '',
    linger: String(fields.LINGER || '').replace(/^Linger=/, ''),
    agentVersion: fields.AGENT_VERSION ? parseJson(fields.AGENT_VERSION) : null,
    defaultDataDir: homeDefault,
    suggestedDataDir,
    candidates,
  };
}

export function maxBytesFor(freeKb) {
  const freeBytes = Math.max(0, Number(freeKb) || 0) * 1024;
  const onePercent = Math.floor(freeBytes * 0.01);
  return Math.max(16 * 1024 * 1024, Math.min(512 * 1024 * 1024, onePercent));
}

export async function install(run, { dataDir, label, intervalMs, maxBytes, tryLinger }) {
  await ensureVersion(run);
  const args = [
    'install',
    '--data-dir', safeArg(dataDir),
    '--label', safeArg(label),
    '--interval-ms', String(intervalMs),
    '--max-bytes', String(maxBytes),
  ];
  if (tryLinger) args.push('--try-linger');
  const out = await run(`${REMOTE_AGENT} ${args.join(' ')}`);
  return parseJson(out);
}

export async function setConfig(run, payload) {
  return pipeJson(run, REMOTE_AGENT + ' config', payload);
}

export async function setSecrets(run, payload) {
  return pipeJson(run, REMOTE_AGENT + ' secrets', payload);
}

export async function arm(run, payload) {
  return pipeJson(run, REMOTE_AGENT + ' arm', payload);
}

export async function disarm(run) {
  const out = await run(`${REMOTE_AGENT} disarm`);
  return parseJson(out);
}

export async function sync(run, { after, since, limit = 2000 } = {}) {
  const args = ['sync', '--limit', String(limit), '--lease'];
  if (since != null) args.push('--since', String(since));
  else args.push('--after', String(after ?? 0));
  const out = await run(`${REMOTE_AGENT} ${args.join(' ')}`);
  return parseJson(out);
}

export async function status(run) {
  const out = await run(`${REMOTE_AGENT} status`);
  return parseJson(out);
}

export async function restart(run) {
  // systemd 245 sometimes returns 1 from `restart` even though the unit is back
  // up; verify the state instead of trusting the exit code.
  await run(`systemctl --user restart ${UNIT_NAME} >/dev/null 2>&1 || true; systemctl --user is-active ${UNIT_NAME}`);
}

export async function start(run) {
  await run(`systemctl --user start ${UNIT_NAME}`);
}

export async function disable(run) {
  await run(`systemctl --user disable --now ${UNIT_NAME}`);
}

export async function uninstall(run, { purge = false, dataDir = null } = {}) {
  const args = ['uninstall'];
  if (purge) args.push('--purge');
  if (dataDir) args.push('--data-dir', safeArg(dataDir));
  const out = await run(`${REMOTE_AGENT} ${args.join(' ')}`);
  return parseJson(out);
}
