#!/usr/bin/env python3
"""GPU Monitor offline agent.

Runs as a user-level systemd service on the target. Samples nvidia-smi on a
fixed cadence, keeps a bounded SQLite ring buffer, and evaluates a watch rule
so notifications keep working while the desktop client is offline.

Python 3.8, standard library only.
"""

import argparse
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

VERSION = "1.0.0"
SCHEMA = 1
UNIT_NAME = "gpu-monitor-agent.service"
DEFAULT_INTERVAL_MS = 2000
INTERVAL_OPTIONS = (1000, 2000, 5000)
DEFAULT_RULE = {"utilIdlePct": 10, "windowSec": 300, "tolerance": 0.1}
DEFAULT_RETAIN_MS = 24 * 3600 * 1000
DEFAULT_MAX_BYTES = 64 * 1024 * 1024
MIN_FREE_BYTES = 512 * 1024 * 1024
PUSH_URL = "https://wxpusher.zjiecode.com/api/send/message/simple-push"
SERVERCHAN_URL = "https://sctapi.ftqq.com"

SAMPLE_SCRIPT = r"""
GPU=$(nvidia-smi --query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.sm,mig.mode.current,driver_version --format=csv,noheader,nounits) || exit 1
APPS=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null)
PIDS=$(printf '%s\n' "$APPS" | awk -F',' 'NF>=2 {gsub(/ /,"",$2); if ($2 ~ /^[0-9]+$/ && !seen[$2]++) {printf "%s%s", sep, $2; sep=","}}')
echo '#HOST'
hostname
echo '#UP'
cat /proc/uptime
echo '#GPU'
printf '%s\n' "$GPU"
echo '#APPS'
printf '%s\n' "$APPS"
echo '#PS'
if [ -n "$PIDS" ]; then LC_ALL=C ps -ww -o pid=,user:32=,etimes=,lstart=,args= -p "$PIDS"; fi
echo '#USER'
id -un 2>/dev/null || whoami
echo '#END'
"""

CUDA_SCRIPT = "nvidia-smi | sed -n 's/.*CUDA Version: \\([0-9.]*\\).*/\\1/p' | head -n 1"


# ---------------------------------------------------------------------------
# small helpers


def root_dir():
    return os.environ.get("GPU_MONITOR_AGENT_ROOT") or os.path.expanduser(
        "~/.local/share/gpu-monitor-agent"
    )


def unit_path():
    override = os.environ.get("GPU_MONITOR_AGENT_UNIT")
    if override:
        return override
    return os.path.expanduser("~/.config/systemd/user/%s" % UNIT_NAME)


def now_ms():
    return int(time.time() * 1000)


def num(value):
    try:
        n = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    return n if n == n and n not in (float("inf"), float("-inf")) else None


def basename(path):
    return str(path).split("/")[-1]


def atomic_write(path, text, mode=0o600):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def log(message):
    sys.stderr.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), message))
    sys.stderr.flush()


def die(message, code=1):
    sys.stderr.write("%s\n" % message)
    sys.exit(code)


# ---------------------------------------------------------------------------
# parsing (kept byte-compatible with server.mjs)


def split_sections(out):
    parts = {}
    current = None
    for line in str(out).split("\n"):
        match = re.match(r"^#(HOST|UP|GPU|APPS|PS|USER|END)\s*$", line)
        if match:
            current = match.group(1)
            parts[current] = []
            continue
        if current:
            parts[current].append(line)
    return parts


def parse_gpus(lines):
    gpus = []
    for line in "\n".join(lines).strip().split("\n"):
        if not line.strip():
            continue
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < 6:
            continue
        gpus.append(
            {
                "index": int(num(parts[0]) or 0),
                "name": parts[1],
                "uuid": parts[2],
                "util": num(parts[3]),
                "memUsed": num(parts[4]),
                "memTotal": num(parts[5]),
                "temp": num(parts[6]) if len(parts) > 6 else None,
                "power": num(parts[7]) if len(parts) > 7 else None,
                "powerLimit": num(parts[8]) if len(parts) > 8 else None,
                "clock": num(parts[9]) if len(parts) > 9 else None,
                "mig": (parts[10] or None) if len(parts) > 10 else None,
                "driver": (parts[11] or None) if len(parts) > 11 else None,
            }
        )
    return sorted(gpus, key=lambda gpu: gpu["index"])


def parse_apps(lines):
    apps = []
    for line in "\n".join(lines).strip().split("\n"):
        if not line.strip():
            continue
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[1])
        except ValueError:
            continue
        apps.append({"uuid": parts[0], "pid": pid, "memMib": int(num(parts[2]) or 0)})
    return apps


PS_RE = re.compile(r"^\s*(\d+)\s+(\S+)\s+(\d+)\s+(\S+(?:\s+\S+){4})\s+(.*)$")


def parse_ps(lines):
    procs = {}
    for line in lines:
        match = PS_RE.match(line)
        if match:
            procs[int(match.group(1))] = {
                "user": match.group(2),
                "elapsed": int(match.group(3)),
                "started": match.group(4),
                "cmd": match.group(5).strip(),
            }
    return procs


def task_title(cmd):
    tokens = str(cmd).strip().split()
    if not tokens:
        return {"title": "", "sub": ""}
    index = next(
        (i for i, token in enumerate(tokens) if token.endswith(".py") or token.endswith("llamafactory-cli")),
        -1,
    )
    if index < 0:
        return {"title": basename(tokens[0]), "sub": " ".join(tokens[1:])}
    title = basename(tokens[index])
    cursor = index + 1
    if cursor < len(tokens):
        following = tokens[cursor]
        if not following.startswith("-") and "/" not in following and "=" not in following:
            title += " " + following
            cursor += 1
    rest = tokens[cursor:]
    config = re.search(r"--config[= ]+(\S+)", str(cmd))
    if config:
        title += " · " + re.sub(r"\.(ya?ml|json|py)$", "", basename(config.group(1)), flags=re.I)
    seed_index = next(
        (i for i, token in enumerate(rest) if re.match(r"^--(?:random_)?seed(?:=|$)", token)),
        -1,
    )
    seed_value = None
    if seed_index >= 0:
        token = rest[seed_index]
        seed_value = token.split("=", 1)[1] if "=" in token else (rest[seed_index + 1] if seed_index + 1 < len(rest) else None)
        del rest[seed_index : seed_index + (1 if "=" in token else 2)]
    sub = " ".join(rest)
    if seed_value is not None:
        sub = "seed %s · %s" % (seed_value, sub)
    return {"title": title, "sub": sub}


def available_count(gpus, watch, rule):
    if not watch:
        return 0
    cap = rule["utilIdlePct"]
    need = watch.get("min_free_gb", watch.get("minFreeGb", 0))
    count = 0
    for gpu in gpus:
        util = gpu.get("util")
        total = gpu.get("memTotal")
        used = gpu.get("memUsed")
        if util is None or total is None or used is None:
            continue
        if util <= cap and (total - used) / 1024.0 >= need:
            count += 1
    return count


def evaluate_window(samples, watch, rule, now, interval_ms):
    window_ms = rule["windowSec"] * 1000
    fresh = [s for s in samples if s["t"] <= now and s["t"] >= now - window_ms]
    window_full = bool(fresh) and (now - fresh[0]["t"]) >= window_ms - 2 * interval_ms
    ok = sum(1 for s in fresh if s.get("count", 0) >= watch["cards"])
    ratio = (ok / len(fresh)) if fresh else 0.0
    return {
        "qualified": bool(window_full and ratio >= 1 - rule["tolerance"] - 1e-9),
        "windowFull": window_full,
        "ratio": ratio,
        "samples": len(fresh),
        "durationMs": (now - fresh[0]["t"]) if fresh else 0,
    }


# ---------------------------------------------------------------------------
# config / secrets


def config_path():
    return os.path.join(root_dir(), "config.json")


def secrets_path():
    return os.path.join(root_dir(), "secrets.json")


def default_config():
    return {
        "schema": SCHEMA,
        "rev": 0,
        "client_id": "",
        "label": socket.gethostname(),
        "interval_ms": DEFAULT_INTERVAL_MS,
        "data_dir": os.path.join(root_dir(), "data"),
        "retain_ms": DEFAULT_RETAIN_MS,
        "max_bytes": DEFAULT_MAX_BYTES,
        "watch": {"cards": 1, "min_free_gb": 0, "rule": dict(DEFAULT_RULE)},
    }


def clean_rule(rule, fallback):
    source = rule if isinstance(rule, dict) else {}
    out = dict(fallback)
    if "utilIdlePct" in source:
        value = num(source.get("utilIdlePct"))
        if value is None or value < 0 or value > 100:
            raise ValueError("utilIdlePct 需在 0–100 之间")
        out["utilIdlePct"] = value
    if "windowSec" in source:
        value = num(source.get("windowSec"))
        if value is None or value < 60 or value > 1800:
            raise ValueError("windowSec 需在 60–1800 之间")
        out["windowSec"] = value
    if "tolerance" in source:
        value = num(source.get("tolerance"))
        if value is None or value < 0 or value > 0.5:
            raise ValueError("tolerance 需在 0–0.5 之间")
        out["tolerance"] = value
    return out


def clean_watch(watch, fallback):
    base = fallback if isinstance(fallback, dict) else {"cards": 1, "min_free_gb": 0, "rule": dict(DEFAULT_RULE)}
    if not isinstance(watch, dict):
        return base
    cards = watch.get("cards", base.get("cards", 1))
    cards = int(num(cards) or 0)
    if cards < 1 or cards > 32:
        raise ValueError("cards 需在 1–32 之间")
    min_free = num(watch.get("min_free_gb", base.get("min_free_gb", 0))) or 0
    if min_free < 0 or min_free > 1024:
        raise ValueError("min_free_gb 需在 0–1024 之间")
    return {
        "cards": cards,
        "min_free_gb": min_free,
        "rule": clean_rule(watch.get("rule"), base.get("rule") or DEFAULT_RULE),
    }


def load_config():
    raw = read_json(config_path(), None)
    config = default_config()
    if not isinstance(raw, dict):
        return config
    if isinstance(raw.get("label"), str) and raw["label"].strip():
        config["label"] = raw["label"].strip()[:80]
    if isinstance(raw.get("client_id"), str):
        config["client_id"] = raw["client_id"][:80]
    if isinstance(raw.get("rev"), int) and raw["rev"] >= 0:
        config["rev"] = raw["rev"]
    try:
        interval = int(num(raw.get("interval_ms")) or DEFAULT_INTERVAL_MS)
    except (TypeError, ValueError):
        interval = DEFAULT_INTERVAL_MS
    config["interval_ms"] = interval if interval in INTERVAL_OPTIONS else DEFAULT_INTERVAL_MS
    if isinstance(raw.get("data_dir"), str) and raw["data_dir"].startswith("/"):
        config["data_dir"] = raw["data_dir"]
    config["retain_ms"] = max(3600 * 1000, min(int(num(raw.get("retain_ms")) or DEFAULT_RETAIN_MS), 30 * 24 * 3600 * 1000))
    config["max_bytes"] = max(8 * 1024 * 1024, min(int(num(raw.get("max_bytes")) or DEFAULT_MAX_BYTES), 1024 * 1024 * 1024))
    try:
        config["watch"] = clean_watch(raw.get("watch"), config["watch"])
    except ValueError:
        pass
    return config


def save_config(config):
    atomic_write(config_path(), json.dumps(config, indent=2) + "\n", 0o600)


def load_secrets():
    raw = read_json(secrets_path(), {})
    return {
        "spt": raw.get("spt") if isinstance(raw.get("spt"), str) else "",
        "serverchanKey": raw.get("serverchanKey") if isinstance(raw.get("serverchanKey"), str) else "",
    }


def save_secrets(secrets):
    atomic_write(secrets_path(), json.dumps(secrets, indent=2) + "\n", 0o600)


def channels_of(secrets):
    channels = []
    if secrets.get("spt"):
        channels.append(("spt", secrets["spt"]))
    if secrets.get("serverchanKey"):
        channels.append(("serverchan", secrets["serverchanKey"]))
    return channels


def marker_path(data_dir):
    return os.path.join(data_dir, ".gpu-monitor-agent")


def ensure_data_dir(path, label):
    if not isinstance(path, str) or not path.startswith("/"):
        raise ValueError("数据目录必须是绝对路径")
    if os.path.realpath(path) in ("/", os.path.realpath(os.path.expanduser("~"))):
        raise ValueError("数据目录不能是根目录或家目录")
    created = not os.path.isdir(path)
    os.makedirs(path, mode=0o700, exist_ok=True)
    if created:
        os.chmod(path, 0o700)
    marker = marker_path(path)
    if not os.path.exists(marker):
        atomic_write(
            marker,
            json.dumps({"owner": os.environ.get("USER") or _login_user(), "label": label, "created_at": now_ms()}, indent=2) + "\n",
            0o600,
        )
    return path


def _login_user():
    try:
        return subprocess.run(["id", "-un"], capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        return "unknown"


# ---------------------------------------------------------------------------
# database


def db_path(config):
    return os.path.join(config["data_dir"], "samples.db")


def connect(path, write=True):
    if write:
        conn = sqlite3.connect(path, timeout=5)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
    else:
        uri = "file:%s?mode=ro" % urllib.parse.quote(path)
        conn = sqlite3.connect(uri, uri=True, timeout=3)
    conn.execute("PRAGMA busy_timeout=3000")
    return conn


def init_db(config):
    ensure_data_dir(config["data_dir"], config["label"])
    conn = connect(db_path(config), write=True)
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS samples (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          t INTEGER NOT NULL,
          interval_ms INTEGER NOT NULL,
          util TEXT NOT NULL,
          mem TEXT NOT NULL,
          total TEXT,
          temp TEXT,
          task_mem TEXT
        );
        CREATE INDEX IF NOT EXISTS samples_t ON samples(t);
        CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pushes (
          t INTEGER PRIMARY KEY, generation INTEGER, channel TEXT, ok INTEGER, detail TEXT
        );
        CREATE TABLE IF NOT EXISTS snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1), t INTEGER, json TEXT
        );
        """
    )
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    if version > SCHEMA:
        conn.close()
        raise RuntimeError("数据库版本 %d 高于 agent 支持的 %d" % (version, SCHEMA))
    conn.execute("PRAGMA user_version=%d" % SCHEMA)
    conn.commit()
    return conn


def state_get(conn, key, default=None):
    row = conn.execute("SELECT v FROM state WHERE k = ?", (key,)).fetchone()
    if row is None:
        return default
    try:
        return json.loads(row[0])
    except ValueError:
        return default


def state_set(conn, key, value):
    conn.execute(
        "INSERT INTO state(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        (key, json.dumps(value)),
    )


def db_bytes(config):
    total = 0
    base = db_path(config)
    for suffix in ("", "-wal", "-shm"):
        try:
            total += os.path.getsize(base + suffix)
        except OSError:
            pass
    return total


def disk_free(config):
    try:
        return shutil.disk_usage(config["data_dir"]).free
    except OSError:
        return 0


def trim(conn, config, now, force=False):
    conn.execute("DELETE FROM samples WHERE t < ?", (now - config["retain_ms"],))
    over = force or db_bytes(config) > config["max_bytes"]
    if over:
        count = conn.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
        if count > 1:
            drop = min(count - 1, max(1, count // 10))
            conn.execute(
                "DELETE FROM samples WHERE seq IN (SELECT seq FROM samples ORDER BY seq LIMIT ?)",
                (drop,),
            )
    conn.commit()
    if over:
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass


def read_rows(conn, after=None, since=None, limit=2000):
    if since is not None:
        cursor = conn.execute(
            "SELECT seq,t,interval_ms,util,mem,total,temp,task_mem FROM samples WHERE t > ? ORDER BY seq LIMIT ?",
            (int(since), int(limit)),
        )
    else:
        cursor = conn.execute(
            "SELECT seq,t,interval_ms,util,mem,total,temp,task_mem FROM samples WHERE seq > ? ORDER BY seq LIMIT ?",
            (int(after or 0), int(limit)),
        )
    rows = []
    for seq, t, interval, util, mem, total, temp, task_mem in cursor.fetchall():
        rows.append(
            {
                "seq": seq,
                "t": t,
                "interval_ms": interval,
                "util": json.loads(util),
                "mem": json.loads(mem),
                "total": json.loads(total) if total else [],
                "temp": json.loads(temp) if temp else [],
                "taskMem": json.loads(task_mem) if task_mem else [],
            }
        )
    return rows


def window_rows(conn, since, limit=2000):
    cursor = conn.execute(
        "SELECT t,util,mem,total FROM samples WHERE t >= ? ORDER BY seq DESC LIMIT ?",
        (int(since), int(limit)),
    )
    rows = []
    for t, util, mem, total in cursor.fetchall():
        util_list = json.loads(util)
        mem_list = json.loads(mem)
        total_list = json.loads(total) if total else []
        rows.append(
            {
                "t": t,
                "util": util_list,
                "mem": mem_list,
                "total": total_list,
            }
        )
    rows.reverse()
    return rows


def seed_ring(conn, config):
    since = now_ms() - config["watch"]["rule"]["windowSec"] * 1000
    out = []
    for row in window_rows(conn, since):
        gpus = [
            {"util": row["util"][i], "memUsed": row["mem"][i], "memTotal": row["total"][i] if i < len(row["total"]) else None}
            for i in range(len(row["util"]))
        ]
        out.append({"t": row["t"], "gpus": gpus, "count": available_count(gpus, config["watch"], config["watch"]["rule"])})
    return out


# ---------------------------------------------------------------------------
# sampling


def run_script(script, timeout=8):
    proc = subprocess.run(
        ["bash", "-c", script],
        capture_output=True,
        text=True,
        timeout=timeout,
        env={**os.environ, "LC_ALL": "C"},
    )
    if proc.returncode != 0:
        message = (proc.stderr or proc.stdout or "命令失败").strip().split("\n")[0]
        raise RuntimeError(message[:200])
    return proc.stdout


def build_sample(conn, config, cuda_cache):
    out = run_script(SAMPLE_SCRIPT)
    parts = split_sections(out)
    if "END" not in parts:
        raise RuntimeError("远程采样输出不完整")
    gpus = parse_gpus(parts.get("GPU") or [])
    if not gpus:
        raise RuntimeError("nvidia-smi 未返回显卡")
    apps = parse_apps(parts.get("APPS") or [])
    procs = parse_ps(parts.get("PS") or [])

    by_uuid = {gpu["uuid"]: gpu["index"] for gpu in gpus}
    tasks = []
    for app in apps:
        if app["pid"] not in procs or app["uuid"] not in by_uuid:
            continue
        proc = procs[app["pid"]]
        title = task_title(proc["cmd"])
        tasks.append(
            {
                "pid": app["pid"],
                "user": proc["user"],
                "gpu": by_uuid[app["uuid"]],
                "memMib": app["memMib"],
                "elapsed": proc["elapsed"],
                "cmd": proc["cmd"],
                "title": title["title"],
                "sub": title["sub"],
            }
        )
    tasks.sort(key=lambda task: (task["gpu"], -task["memMib"]))

    users = {}
    for task in tasks:
        entry = users.setdefault(task["user"], {"user": task["user"], "memMib": 0, "tasks": 0})
        entry["memMib"] += task["memMib"]
        entry["tasks"] += 1
    user_list = sorted(users.values(), key=lambda item: -item["memMib"])

    for gpu in gpus:
        gpu["taskMem"] = [
            [
                "%s:%s" % (task["pid"], procs[task["pid"]]["started"]),
                "%s #%s" % (task["title"][:80], task["pid"]),
                task["memMib"],
                task["user"],
            ]
            for task in tasks
            if task["gpu"] == gpu["index"] and task["memMib"] > 0 and task["pid"] in procs
        ]

    host = ([line.strip() for line in parts.get("HOST") or [] if line.strip()] or [config["label"]])[-1]
    uptime_raw = " ".join(parts.get("UP") or []).strip().split()
    uptime = int(float(uptime_raw[0])) if uptime_raw else None
    login_user = ([line.strip() for line in parts.get("USER") or [] if line.strip()] or [None])[-1]

    t = now_ms()
    row = {
        "t": t,
        "interval_ms": config["interval_ms"],
        "util": [gpu["util"] for gpu in gpus],
        "mem": [gpu["memUsed"] for gpu in gpus],
        "total": [gpu["memTotal"] for gpu in gpus],
        "temp": [gpu["temp"] for gpu in gpus],
        "taskMem": [gpu["taskMem"] for gpu in gpus],
    }
    snapshot = {
        "host": host,
        "cuda": cuda_cache.get("value"),
        "uptime": uptime,
        "sampledAt": t,
        "loginUser": login_user,
        "gpus": gpus,
        "tasks": tasks,
        "users": user_list,
    }
    return row, snapshot


def refresh_cuda(conn, cuda_cache):
    if cuda_cache.get("value") and now_ms() - cuda_cache.get("at", 0) < 3600 * 1000:
        return
    try:
        match = re.search(r"\d+\.\d+", run_script(CUDA_SCRIPT, timeout=8))
        if match:
            cuda_cache["value"] = match.group(0)
            cuda_cache["at"] = now_ms()
            state_set(conn, "cuda", cuda_cache["value"])
    except Exception:
        pass


def write_snapshot(conn, snapshot):
    conn.execute(
        "INSERT INTO snapshot(id, t, json) VALUES(1, ?, ?) ON CONFLICT(id) DO UPDATE SET t = excluded.t, json = excluded.json",
        (snapshot["sampledAt"], json.dumps(snapshot)),
    )
    atomic_write(os.path.join(root_dir(), "latest.json"), json.dumps(snapshot) + "\n", 0o600)


def write_health(config, payload):
    path = os.path.join(root_dir(), "health.json")
    try:
        atomic_write(path, json.dumps(payload) + "\n", 0o600)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# push


def render_message(config, watch, gpus, ratio):
    pool = [gpu for gpu in gpus if gpu.get("util") is not None and gpu.get("util") <= watch["rule"]["utilIdlePct"]]
    free = [
        (gpu["memTotal"] - gpu["memUsed"]) / 1024.0
        for gpu in pool
        if gpu.get("memTotal") is not None and gpu.get("memUsed") is not None
    ]
    cards = len([gpu for gpu in pool if gpu.get("memTotal") is not None and gpu.get("memUsed") is not None and (gpu["memTotal"] - gpu["memUsed"]) / 1024.0 >= watch["min_free_gb"]])
    biggest = max(free) if free else 0
    minutes = max(1, int(round(watch["rule"]["windowSec"] / 60.0)))
    stamp = time.strftime("%m-%d %H:%M")
    return (
        "【%s】%d 块 GPU 可用\n"
        "每块可用显存 ≥ %g GB，利用率 ≤ %g%%，已持续 %d 分钟。\n"
        "%s · %s"
        % (
            config["label"],
            cards,
            watch["min_free_gb"],
            watch["rule"]["utilIdlePct"],
            minutes,
            config["label"],
            stamp,
        )
    )


def http_json(request):
    with urllib.request.urlopen(request, timeout=10) as response:
        body = response.read().decode("utf-8", "replace")
        try:
            return json.loads(body)
        except ValueError:
            return None


def send_spt(spt, content, summary):
    payload = json.dumps({"spt": spt, "content": content, "summary": summary, "contentType": 1}).encode("utf-8")
    request = urllib.request.Request(
        PUSH_URL, data=payload, headers={"content-type": "application/json"}, method="POST"
    )
    body = http_json(request)
    if not (isinstance(body, dict) and (body.get("success") is True or body.get("code") == 1000)):
        raise RuntimeError((body or {}).get("msg") or "WxPusher 推送失败")


def send_serverchan(key, content, summary):
    title, _, rest = content.partition("\n")
    payload = urllib.parse.urlencode({"title": title[:32], "desp": rest or summary or title}).encode("utf-8")
    request = urllib.request.Request(
        "%s/%s.send" % (SERVERCHAN_URL, urllib.parse.quote(key, safe="")),
        data=payload,
        headers={"content-type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    body = http_json(request)
    if not (isinstance(body, dict) and (body.get("code") == 0 or (body.get("data") or {}).get("code") == 0)):
        raise RuntimeError((body or {}).get("message") or (body or {}).get("msg") or "Server酱推送失败")


def push_worker(config, watch, gpus, generation):
    conn = connect(db_path(config), write=True)
    try:
        channels = channels_of(load_secrets())
        if not channels:
            state_set(conn, "watch_state", "blocked_no_channel")
            conn.commit()
            return
        message = render_message(config, watch, gpus, 0)
        summary = "%s GPU 可用" % config["label"]
        last_error = None
        delays = [0, 1, 3, 9]
        for time.sleep_seconds in delays:
            if time.sleep_seconds:
                time.sleep(time.sleep_seconds)
            if state_get(conn, "generation", 0) != generation:
                return
            succeeded = False
            for name, key in channels:
                try:
                    if name == "spt":
                        send_spt(key, message, summary)
                    else:
                        send_serverchan(key, message, summary)
                    conn.execute(
                        "INSERT OR REPLACE INTO pushes(t, generation, channel, ok, detail) VALUES(?,?,?,?,?)",
                        (now_ms(), generation, name, 1, None),
                    )
                    succeeded = True
                except Exception as exc:  # noqa: BLE001 - surfaced through state
                    last_error = str(exc)[:200]
                    conn.execute(
                        "INSERT OR REPLACE INTO pushes(t, generation, channel, ok, detail) VALUES(?,?,?,?,?)",
                        (now_ms(), generation, name, 0, last_error),
                    )
            if succeeded:
                state_set(conn, "watch_state", "ended")
                state_set(conn, "last_push_t", now_ms())
                state_set(conn, "last_push_ok", True)
                state_set(conn, "last_push_error", None)
                state_set(conn, "retry_at", 0)
                conn.commit()
                return
            conn.commit()
        state_set(conn, "watch_state", "qualified")
        state_set(conn, "last_push_ok", False)
        state_set(conn, "last_push_error", last_error)
        state_set(conn, "retry_at", now_ms() + 60000)
        conn.commit()
    except Exception as exc:  # noqa: BLE001
        log("push worker failed: %s" % exc)
    finally:
        try:
            if (
                state_get(conn, "watch_state", None) == "pushing"
                and state_get(conn, "generation", 0) == generation
            ):
                state_set(conn, "watch_state", "qualified")
                state_set(conn, "retry_at", now_ms() + 60000)
                conn.commit()
        except Exception:
            pass
        conn.close()


# ---------------------------------------------------------------------------
# watch evaluation


def tick_watch(conn, config, ring, gpus, health, interval_ms):
    state = state_get(conn, "watch_state", "disarmed")
    if state not in ("armed", "qualified", "pushing"):
        health["watch_state"] = state
        return
    watch = config["watch"]
    rule = watch["rule"]
    now = now_ms()
    enriched = []
    for sample in ring:
        enriched.append(
            {
                "t": sample["t"],
                "count": available_count(sample["gpus"], watch, rule),
            }
        )
    result = evaluate_window(enriched, watch, rule, now, interval_ms)
    health["watch_state"] = state
    health["qualified"] = result["qualified"]
    health["ratio"] = result["ratio"]

    if state == "pushing":
        return
    if not result["qualified"]:
        if state == "qualified":
            state_set(conn, "watch_state", "armed")
            conn.commit()
        return
    retry_at = state_get(conn, "retry_at", 0) or 0
    if now < retry_at:
        return
    if not channels_of(load_secrets()):
        state_set(conn, "watch_state", "blocked_no_channel")
        conn.commit()
        return
    generation = state_get(conn, "generation", 0)
    state_set(conn, "watch_state", "pushing")
    conn.commit()
    health["watch_state"] = "pushing"
    thread = threading.Thread(
        target=push_worker,
        args=(config, watch, gpus, generation),
        daemon=True,
        name="gpu-monitor-push",
    )
    thread.start()


# ---------------------------------------------------------------------------
# systemd


UNIT_TEMPLATE = """[Unit]
Description=GPU Monitor offline agent
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=main
ExecStart=%s %s run
Restart=always
RestartSec=2
WatchdogSec=30
Environment=PYTHONUNBUFFERED=1
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
NoNewPrivileges=yes
PrivateTmp=yes
Nice=10

[Install]
WantedBy=default.target
"""


def systemctl(*args, timeout=20):
    return subprocess.run(
        ["systemctl", "--user", *args], capture_output=True, text=True, timeout=timeout
    )


def sd_notify(message):
    address = os.environ.get("NOTIFY_SOCKET")
    if not address:
        return False
    if address.startswith("@"):
        address = "\0" + address[1:]
    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        sock.connect(address)
        sock.sendall(message.encode("utf-8"))
        sock.close()
        return True
    except OSError:
        return False


# ---------------------------------------------------------------------------
# commands


def cmd_install(args):
    ensure_data_dir(args.data_dir, args.label or socket.gethostname())
    free = shutil.disk_usage(args.data_dir).free
    if free < MIN_FREE_BYTES:
        raise ValueError("数据目录所在磁盘只剩 %.0f MB，至少需要 512 MB" % (free / 1024.0 / 1024.0))
    source = os.path.realpath(__file__)
    target = os.path.join(root_dir(), "agent.py")
    if source != os.path.realpath(target):
        shutil.copyfile(source, target)
        os.chmod(target, 0o600)
    config = load_config()
    config["label"] = (args.label or config["label"])[:80]
    config["data_dir"] = args.data_dir
    config["interval_ms"] = int(args.interval_ms) if int(args.interval_ms) in INTERVAL_OPTIONS else DEFAULT_INTERVAL_MS
    config["retain_ms"] = max(3600 * 1000, min(int(args.retain_ms), 30 * 24 * 3600 * 1000))
    config["max_bytes"] = max(8 * 1024 * 1024, min(int(args.max_bytes), 1024 * 1024 * 1024))
    save_config(config)
    init_db(config)

    unit = UNIT_TEMPLATE % (shutil.which("python3") or sys.executable, os.path.join(root_dir(), "agent.py"))
    atomic_write(unit_path(), unit, 0o644)

    try:
        systemctl("daemon-reload")
        systemctl("enable", UNIT_NAME)
        result = systemctl("restart", UNIT_NAME)
        active = systemctl("is-active", UNIT_NAME).stdout.strip()
        for _ in range(10):
            if active == "active":
                break
            time.sleep(0.5)
            active = systemctl("is-active", UNIT_NAME).stdout.strip()
        if active != "active":
            raise RuntimeError(
                (result.stderr or result.stdout or "systemctl 启动失败").strip().split("\n")[0]
            )
    except FileNotFoundError:
        raise RuntimeError("target 上没有 systemctl，无法安装用户服务")

    linger = None
    if args.try_linger:
        try:
            show = subprocess.run(
                ["loginctl", "show-user", os.environ.get("USER") or _login_user(), "-p", "Linger"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            linger = show.stdout.strip()
            if linger == "Linger=no":
                subprocess.run(
                    ["loginctl", "enable-linger", os.environ.get("USER") or _login_user()],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                linger = "Linger=yes"
        except Exception:
            linger = None

    print(
        json.dumps(
            {
                "ok": True,
                "version": VERSION,
                "schema": SCHEMA,
                "root": root_dir(),
                "data_dir": config["data_dir"],
                "unit": unit_path(),
                "linger": linger,
            }
        )
    )


def cmd_uninstall(args):
    try:
        systemctl("disable", "--now", UNIT_NAME)
    except Exception:
        pass
    purge_dir = None
    if args.purge:
        config = load_config()
        purge_dir = args.data_dir or config.get("data_dir")
    for path in (unit_path(),):
        try:
            os.unlink(path)
        except OSError:
            pass
    try:
        systemctl("daemon-reload")
    except Exception:
        pass

    if purge_dir and _safe_to_purge(purge_dir):
        shutil.rmtree(purge_dir, ignore_errors=True)
        purge_dir = "removed"
    elif purge_dir:
        purge_dir = "refused"

    for name in ("agent.py", "agent.py.prev", "agent.py.new", "agent.py.b64", "config.json", "secrets.json", "health.json", "latest.json"):
        try:
            os.unlink(os.path.join(root_dir(), name))
        except OSError:
            pass
    try:
        os.rmdir(root_dir())
    except OSError:
        pass
    print(json.dumps({"ok": True, "purged": purge_dir}))


def _safe_to_purge(path):
    try:
        real = os.path.realpath(path)
    except OSError:
        return False
    if not os.path.isdir(real):
        return False
    if real in ("/", os.path.realpath(os.path.expanduser("~"))):
        return False
    marker = read_json(marker_path(real), None)
    if not isinstance(marker, dict) or not marker.get("owner"):
        return False
    # Only the user who created the directory may purge it. A marker alone used
    # to be enough, which let a different account delete someone else's data.
    return marker.get("owner") == (os.environ.get("USER") or _login_user())


def cmd_config(args):
    payload = json.loads(sys.stdin.read() or "{}")
    if not isinstance(payload, dict):
        raise ValueError("配置必须是 JSON 对象")
    current = load_config()
    rev = payload.get("rev")
    client_id = payload.get("client_id")
    if (
        isinstance(rev, int)
        and client_id
        and client_id == current.get("client_id")
        and rev < current.get("rev", 0)
    ):
        print(json.dumps({"ok": True, "stale": True, "rev": current["rev"]}))
        return

    next_config = dict(current)
    base_rev = current.get("rev", 0) or 0
    if isinstance(rev, int) and rev >= 0:
        next_config["rev"] = max(base_rev + 1, rev)
    else:
        next_config["rev"] = base_rev + 1
    for key in ("client_id", "label"):
        if isinstance(payload.get(key), str) and payload[key].strip():
            next_config[key] = payload[key].strip()[:80]
    if "interval_ms" in payload:
        interval = int(num(payload.get("interval_ms")) or 0)
        if interval not in INTERVAL_OPTIONS:
            raise ValueError("interval_ms 只能是 1000、2000 或 5000")
        next_config["interval_ms"] = interval
    if "retain_ms" in payload:
        next_config["retain_ms"] = max(3600 * 1000, min(int(num(payload.get("retain_ms")) or 0), 30 * 24 * 3600 * 1000))
    if "max_bytes" in payload:
        next_config["max_bytes"] = max(8 * 1024 * 1024, min(int(num(payload.get("max_bytes")) or 0), 1024 * 1024 * 1024))
    if "data_dir" in payload and payload["data_dir"] != current["data_dir"]:
        raise ValueError("修改数据目录请先卸载后重新安装")
    if "watch" in payload:
        next_config["watch"] = clean_watch(payload.get("watch"), current["watch"])

    changed = (
        next_config["watch"]["cards"] != current["watch"]["cards"]
        or next_config["watch"]["min_free_gb"] != current["watch"]["min_free_gb"]
        or next_config["watch"]["rule"] != current["watch"]["rule"]
    )
    save_config(next_config)

    conn = init_db(next_config)
    if changed:
        state = state_get(conn, "watch_state", "disarmed")
        if state in ("armed", "qualified", "pushing"):
            state_set(conn, "generation", (state_get(conn, "generation", 0) or 0) + 1)
            state_set(conn, "watch_state", "armed")
            state_set(conn, "retry_at", 0)
    conn.commit()
    result = {
        "ok": True,
        "rev": next_config["rev"],
        "generation": state_get(conn, "generation", 0) or 0,
        "watch_state": state_get(conn, "watch_state", "disarmed"),
    }
    conn.close()
    print(json.dumps(result))


def cmd_secrets(args):
    payload = json.loads(sys.stdin.read() or "{}")
    if not isinstance(payload, dict):
        raise ValueError("凭据必须是 JSON 对象")
    secrets = load_secrets()
    if "spt" in payload:
        spt = str(payload.get("spt") or "").strip()
        if spt and not re.match(r"^SPT_[A-Za-z0-9_-]{8,}$", spt):
            raise ValueError("SPT 格式不正确")
        secrets["spt"] = spt
    if "serverchanKey" in payload:
        key = str(payload.get("serverchanKey") or "").strip()
        if key and not re.match(r"^SCT[A-Za-z0-9]{5,}$", key):
            raise ValueError("Server酱 SendKey 格式不正确")
        secrets["serverchanKey"] = key
    save_secrets(secrets)
    print(json.dumps({"ok": True, "hasSpt": bool(secrets["spt"]), "hasServerchan": bool(secrets["serverchanKey"])}))


def cmd_arm(args):
    payload = {}
    if not sys.stdin.isatty():
        try:
            payload = json.loads(sys.stdin.read() or "{}")
        except ValueError:
            payload = {}
    if not isinstance(payload, dict):
        payload = {}
    config = load_config()
    watch = clean_watch(payload if payload else config["watch"], config["watch"])
    if not channels_of(load_secrets()):
        raise ValueError("未配置通知通道：请先在客户端填写 Server酱或 WxPusher 凭据")
    config["watch"] = watch
    save_config(config)
    conn = init_db(config)
    generation = (state_get(conn, "generation", 0) or 0) + 1
    state_set(conn, "generation", generation)
    state_set(conn, "watch_state", "armed")
    state_set(conn, "armed_at", now_ms())
    state_set(conn, "retry_at", 0)
    state_set(conn, "last_push_error", None)
    conn.commit()
    conn.close()
    print(json.dumps({"ok": True, "generation": generation, "state": "armed", "watch": watch}))


def cmd_disarm(args):
    config = load_config()
    conn = init_db(config)
    # Bump the generation so a push worker already retrying aborts instead of
    # delivering a message the user just cancelled.
    generation = (state_get(conn, "generation", 0) or 0) + 1
    state_set(conn, "generation", generation)
    state_set(conn, "watch_state", "disarmed")
    state_set(conn, "retry_at", 0)
    conn.commit()
    conn.close()
    print(json.dumps({"ok": True, "state": "disarmed", "generation": generation}))


def watch_view(conn, config, now=None):
    now = now or now_ms()
    state = state_get(conn, "watch_state", "disarmed")
    generation = state_get(conn, "generation", 0) or 0
    result = {"qualified": False, "windowFull": False, "ratio": 0, "samples": 0, "durationMs": 0}
    if state in ("armed", "qualified", "pushing"):
        watch = config["watch"]
        rule = watch["rule"]
        rows = window_rows(conn, now - rule["windowSec"] * 1000)
        samples = []
        for row in rows:
            gpus = [
                {
                    "util": row["util"][i],
                    "memUsed": row["mem"][i],
                    "memTotal": row["total"][i] if i < len(row["total"]) else None,
                }
                for i in range(len(row["util"]))
            ]
            samples.append({"t": row["t"], "count": available_count(gpus, watch, rule)})
        result = evaluate_window(samples, watch, rule, now, config["interval_ms"])
    return {
        "state": state,
        "generation": generation,
        "qualified": result["qualified"],
        "windowFull": result["windowFull"],
        "ratio": result["ratio"],
        "samples": result["samples"],
        "durationMs": result["durationMs"],
        "last_push_t": state_get(conn, "last_push_t", None),
        "last_push_ok": state_get(conn, "last_push_ok", None),
        "last_push_error": state_get(conn, "last_push_error", None),
        "retry_at": state_get(conn, "retry_at", 0) or 0,
        "cards": config["watch"]["cards"],
        "min_free_gb": config["watch"]["min_free_gb"],
    }


def cmd_sync(args):
    config = load_config()
    path = db_path(config)
    if not os.path.exists(path):
        raise RuntimeError("agent 数据库不存在，请先在客户端启用离线监控")
    conn = connect(path, write=False)
    try:
        oldest = conn.execute("SELECT seq, t FROM samples ORDER BY seq LIMIT 1").fetchone()
        newest = conn.execute("SELECT seq, t FROM samples ORDER BY seq DESC LIMIT 1").fetchone()
        latest_seq = newest[0] if newest else 0
        oldest_seq = oldest[0] if oldest else 0
        rows = read_rows(conn, after=args.after, since=args.since, limit=args.limit)
        latest_t = newest[1] if newest else 0
        gap = None
        if args.after is not None and oldest and int(args.after) < oldest_seq - 1:
            gap = {"from": oldest[1], "to": latest_t}
        elif args.since is not None and oldest and int(args.since) < oldest[1]:
            gap = {"from": oldest[1], "to": latest_t}
        snapshot_row = conn.execute("SELECT json FROM snapshot WHERE id = 1").fetchone()
        snapshot = json.loads(snapshot_row[0]) if snapshot_row else None
        watch = watch_view(conn, config)
        state_row = conn.execute("SELECT MAX(t) FROM samples").fetchone()
        health = read_json(os.path.join(root_dir(), "health.json"), None) or {}
        if not health.get("last_sample_t") and state_row and state_row[0]:
            health["last_sample_t"] = state_row[0]
        if state_row and state_row[0] and (health.get("last_sample_t") or 0) < state_row[0]:
            health["last_sample_t"] = state_row[0]
        response = {
            "agent": {
                "version": VERSION,
                "schema": SCHEMA,
                "rev": config["rev"],
                "generation": state_get(conn, "generation", 0) or 0,
                "pid": health.get("pid"),
            },
            "health": health,
            "watch": watch,
            "config": config_view(config),
            "channels": channels_view(),
            "rows": rows,
            "oldest_seq": oldest_seq,
            "latest_seq": latest_seq,
            "oldest_t": oldest[1] if oldest else 0,
            "latest_t": latest_t,
            "gap": gap,
            "snapshot": snapshot,
        }
    finally:
        conn.close()
    print(json.dumps(response, separators=(",", ":")))


def cmd_run(args):
    config = load_config()
    conn = init_db(config)
    cuda_cache = {"value": state_get(conn, "cuda", None), "at": 0}
    ring = seed_ring(conn, config)
    if state_get(conn, "watch_state", "disarmed") == "pushing":
        # A push thread does not survive a restart; retry from the qualified state.
        state_set(conn, "watch_state", "qualified")
        conn.commit()
    started = now_ms()
    errors = 0
    disk_guard = False
    recover_since = 0
    last_trim = 0
    sd_notify("READY=1")
    log("agent %s started (interval %dms, data %s)" % (VERSION, config["interval_ms"], config["data_dir"]))
    while True:
        tick_started = time.time()
        try:
            config = load_config()
            interval = config["interval_ms"]
            row, snapshot = build_sample(conn, config, cuda_cache)
            refresh_cuda(conn, cuda_cache)
            snapshot["cuda"] = cuda_cache.get("value")
            free = disk_free(config)
            if free < MIN_FREE_BYTES:
                disk_guard = True
                recover_since = 0
            elif disk_guard:
                if not recover_since:
                    recover_since = now_ms()
                if free > 1024 * 1024 * 1024 and now_ms() - recover_since > 300000:
                    disk_guard = False
            if not disk_guard:
                try:
                    conn.execute(
                        "INSERT INTO samples(t, interval_ms, util, mem, total, temp, task_mem) VALUES(?,?,?,?,?,?,?)",
                        (
                            row["t"],
                            row["interval_ms"],
                            json.dumps(row["util"]),
                            json.dumps(row["mem"]),
                            json.dumps(row["total"]),
                            json.dumps(row["temp"]),
                            json.dumps(row["taskMem"]),
                        ),
                    )
                    conn.commit()
                    write_snapshot(conn, snapshot)
                    conn.commit()
                except sqlite3.Error as exc:
                    disk_guard = True
                    log("write failed: %s" % exc)
                    try:
                        conn.rollback()
                    except sqlite3.Error:
                        pass
            ring.append(
                {
                    "t": row["t"],
                    "gpus": snapshot["gpus"],
                }
            )
            horizon = row["t"] - max(config["watch"]["rule"]["windowSec"] * 1000, 60000)
            while ring and ring[0]["t"] < horizon:
                ring.pop(0)
            if row["t"] - last_trim > 30000:
                last_trim = row["t"]
                try:
                    trim(conn, config, row["t"])
                except sqlite3.Error:
                    pass
            health = {
                "pid": os.getpid(),
                "version": VERSION,
                "schema": SCHEMA,
                "started_at": started,
                "last_sample_t": row["t"],
                "last_error": None,
                "degraded": None,
                "disk_guard": disk_guard,
                "disk_free": free,
                "db_bytes": db_bytes(config),
                "interval_ms": interval,
                "data_dir": config["data_dir"],
            }
            tick_watch(conn, config, ring, snapshot["gpus"], health, interval)
            health["watch_state"] = state_get(conn, "watch_state", "disarmed")
            health["generation"] = state_get(conn, "generation", 0) or 0
            write_health(config, health)
            errors = 0
        except Exception as exc:  # noqa: BLE001 - loop must survive everything
            errors += 1
            log("sample failed (%d): %s" % (errors, exc))
            try:
                health = {
                    "pid": os.getpid(),
                    "version": VERSION,
                    "schema": SCHEMA,
                    "started_at": started,
                    "last_sample_t": state_get(conn, "last_sample_t", 0),
                    "last_error": str(exc)[:200],
                    "degraded": "连续失败 %d 次" % errors if errors >= 3 else None,
                    "disk_guard": disk_guard,
                    "disk_free": disk_free(config),
                    "db_bytes": db_bytes(config),
                    "interval_ms": config["interval_ms"],
                    "watch_state": state_get(conn, "watch_state", "disarmed"),
                }
                write_health(config, health)
            except Exception:
                pass
        sd_notify("WATCHDOG=1")
        elapsed = time.time() - tick_started
        time.sleep(max(0.2, config["interval_ms"] / 1000.0 - elapsed))


def cmd_status(args):
    config = load_config()
    path = db_path(config)
    conn = connect(path, write=False) if os.path.exists(path) else None
    try:
        watch = watch_view(conn, config) if conn else {"state": "disarmed"}
        health = read_json(os.path.join(root_dir(), "health.json"), None)
        if conn:
            newest = conn.execute("SELECT MAX(t) FROM samples").fetchone()[0]
            if health is None:
                health = {}
            if newest and (health.get("last_sample_t") or 0) < newest:
                health["last_sample_t"] = newest
        print(
            json.dumps(
                {
                    "version": VERSION,
                    "schema": SCHEMA,
                    "root": root_dir(),
                    "data_dir": config["data_dir"],
                    "interval_ms": config["interval_ms"],
                    "config": config_view(config),
                    "channels": channels_view(),
                    "health": health,
                    "watch": watch,
                },
                separators=(",", ":"),
            )
        )
    finally:
        if conn:
            conn.close()


def config_view(config):
    """The part of config a second client needs to mirror it. Never includes secrets."""
    return {
        "label": config["label"],
        "data_dir": config["data_dir"],
        "interval_ms": config["interval_ms"],
        "rev": config["rev"],
        "watch": config["watch"],
    }


def channels_view():
    secrets = load_secrets()
    return {
        "hasSpt": bool(secrets.get("spt")),
        "hasServerchan": bool(secrets.get("serverchanKey")),
    }


def cmd_self_test(args):
    tmp = tempfile.mkdtemp(prefix="gpu-monitor-agent-")
    old_root = os.environ.get("GPU_MONITOR_AGENT_ROOT")
    os.environ["GPU_MONITOR_AGENT_ROOT"] = tmp
    try:
        config = default_config()
        config["data_dir"] = os.path.join(tmp, "data")
        conn = init_db(config)
        for index in range(3):
            conn.execute(
                "INSERT INTO samples(t, interval_ms, util, mem, total, temp, task_mem) VALUES(?,?,?,?,?,?,?)",
                (now_ms() + index, 2000, "[0]", "[0]", "[40960]", "[30]", "[[]]"),
            )
        conn.commit()
        rows = read_rows(conn, after=0)
        assert len(rows) == 3, rows
        gpus = parse_gpus(
            ["0, NVIDIA GeForce RTX 4090, GPU-x, 3, 1024, 40960, 31, 20.5, 450.0, 210, Default, 535.1"]
        )
        assert gpus[0]["index"] == 0 and gpus[0]["util"] == 3, gpus
        assert task_title("python train.py --config cfg/a.yaml --seed 1")["title"].startswith("train.py"), "task title"
        watch = {"cards": 1, "minFreeGb": 0, "min_free_gb": 0, "rule": dict(DEFAULT_RULE)}
        assert available_count(gpus, watch, DEFAULT_RULE) == 1
        conn.close()
        print(json.dumps({"ok": True, "version": VERSION, "schema": SCHEMA}))
    finally:
        if old_root is None:
            os.environ.pop("GPU_MONITOR_AGENT_ROOT", None)
        else:
            os.environ["GPU_MONITOR_AGENT_ROOT"] = old_root
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------------------


def main():
    parser = argparse.ArgumentParser(prog="agent.py")
    parser.add_argument("--version", action="store_true", help="print version")
    parser.add_argument("--self-test", action="store_true", help="run local self test")
    sub = parser.add_subparsers(dest="command")

    install = sub.add_parser("install")
    install.add_argument("--data-dir", required=True)
    install.add_argument("--label", default="")
    install.add_argument("--interval-ms", type=int, default=DEFAULT_INTERVAL_MS)
    install.add_argument("--retain-ms", type=int, default=DEFAULT_RETAIN_MS)
    install.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    install.add_argument("--try-linger", action="store_true")

    uninstall = sub.add_parser("uninstall")
    uninstall.add_argument("--purge", action="store_true")
    uninstall.add_argument("--data-dir", default="")

    sub.add_parser("run")
    sub.add_parser("status")

    sync = sub.add_parser("sync")
    sync.add_argument("--after", type=int, default=None)
    sync.add_argument("--since", type=int, default=None)
    sync.add_argument("--limit", type=int, default=2000)
    sync.add_argument("--lease", action="store_true")

    sub.add_parser("config")
    sub.add_parser("secrets")
    sub.add_parser("arm")
    sub.add_parser("disarm")
    sub.add_parser("self-test")

    args = parser.parse_args()
    if args.version:
        print(json.dumps({"version": VERSION, "schema": SCHEMA}))
        return
    if args.self_test:
        cmd_self_test(args)
        return
    commands = {
        "install": cmd_install,
        "uninstall": cmd_uninstall,
        "run": cmd_run,
        "status": cmd_status,
        "sync": cmd_sync,
        "config": cmd_config,
        "secrets": cmd_secrets,
        "arm": cmd_arm,
        "disarm": cmd_disarm,
        "self-test": cmd_self_test,
    }
    handler = commands.get(args.command)
    if handler is None:
        parser.print_help()
        return
    try:
        handler(args)
    except (ValueError, RuntimeError, OSError, sqlite3.Error) as exc:
        sys.stderr.write("%s\n" % exc)
        sys.exit(1)


if __name__ == "__main__":
    main()
