# 离线监控代理 · 设计方案

> 状态：已确认；Phase 1 已实现（`agent/agent.py`、`agent-client.mjs`、客户端接入）
> 对齐基线：`29b8790`（`server.mjs` 单 target 采样 + `history.mjs` + `notify.mjs`）
> 术语基线：`GLOSSARY.md`
> 一句话：**在 target 上常驻一个用户级 Python agent，接管采样、历史缓冲和蹲守推送；客户端只负责配置、展示和回放，因此笔记本关机也能收到通知。**

---

## 1. 问题

现有架构把「采样、历史、蹲守判定、推送」全部放在客户端：

- 客户端必须保持运行，电脑睡眠、退出应用、网络断开都会让蹲守失效。
- 历史只存在于客户端本机，客户端不在线时的时间段没有任何数据。
- 多台 target 需要各自开客户端才能蹲守。

真实痛点是 README 里那句：**「应用必须保持运行……电脑睡眠期间不会推送。」**

## 2. 目标与非目标

**目标**

1. 客户端离线期间，target 持续采样并按 24h 环形缓冲保留。
2. 客户端离线期间，蹲守由远端 agent 判定并直接推送。
3. 客户端重连后补齐曲线，空档如实标注，不伪造、不重复。
4. agent 被误杀、崩溃、机器重启后能自愈；自愈失败时客户端能明确告警。
5. 在共享 GPU 服务器上可审计、可停用、可彻底卸载；不需要 root。
6. 数据目录可由用户指定（`/DATACENTER*` 等大容量盘），并有硬上限。

**非目标（Phase 1 不做）**

- 远端 Web UI 或对外监听端口；所有访问仍只走 SSH。
- 系统级 systemd 服务、root 权限、容器。
- 离线期间的任务级历史（只回放图表序列；任务明细只保留最新快照）。
- NFS/CIFS 上的 SQLite；数据目录必须是本地文件系统。
- Windows target。
- 多 target 总览与自动迁移（Phase 2）。

## 3. 环境实测（2026-11-30，`zhichen-server`）

| 项目 | 实测 | 影响 |
|---|---|---|
| 系统 | Ubuntu 20.04.6 / kernel 5.4 / systemd 245 | 用户级 systemd 可用 |
| Python | 3.8.10，`sqlite3` 模块可用 | 单文件、零第三方依赖；不用 3.9+ 语法 |
| `systemd --user` | 运行中，`XDG_RUNTIME_DIR` 正常 | 无需 sudo 安装用户服务 |
| `Linger` | 已是 `yes` | 服务本来就能扛注销和重启 |
| `KillUserProcesses` | 默认（不杀） | SSH 断开不影响 agent |
| sudo | 无免密 | 只能用户态，符合约束 |
| 时钟 | Asia/Shanghai，NTP 已同步 | 回放只信 agent 时间戳 |
| 出网 | `wxpusher` / `sctapi` 均 200 | agent 可自行推送 |
| GPU | 4 × 4090 40GB | 采样成本可忽略 |
| 磁盘 | `/` 884G 已用 837G，剩 2.1G（100%） | 家目录不安全，必须限额 + 可配目录 |
| `/DATACENTER1~5` | 本地 ext4，可用 37G / 309G / 350G / 304G / 128G，使用率 90–97% | 可作缓冲目录，但仍是共享空间 |
| 家目录 | 489M，755 | token 用 `0600`，普通用户不可读 |

## 4. 已定决策

| # | 决策 | 结论 |
|---|---|---|
| 1 | 离线能力边界 | 采样 + 蹲守推送（B）；不做远端完整自治 |
| 2 | 数据源 | agent 为唯一采样源；客户端在线时也不再跑 `nvidia-smi` |
| 3 | agent 运行时 | Python 3.8 标准库单文件 |
| 4 | 常驻方式 | `systemd --user` + `Restart=always` + `WatchdogSec` |
| 5 | 缓冲 | SQLite 环形表，默认 24h，硬上限 `min(512MB, 目录可用×1%)` |
| 6 | 数据目录 | 每 target 可配；客户端探测 `/DATACENTER*/<login_user>` 候选 |
| 7 | 传输 | 每 2s 一次 SSH 短连接，`sync` 增量读 SQLite |
| 8 | 推送凭据 | Server酱/WxPusher token 以 `0600` 存 target；可远程清除 |
| 9 | 推送权 | agent 唯一推送方；客户端只展示状态 |
| 10 | agent 故障 | 客户端回退直连采样保界面；不接管推送，界面标红 |
| 11 | 多设备 | 最后写入者赢；旧设备提示被接管；改规则/重新 arm 会开新代次 |
| 12 | 版本同步 | 客户端每次连接比对哈希，原子替换 + restart，保留上一版 |
| 13 | 判定逻辑 | 客户端下发全量规则；Python/JS 用共享 fixture 做对照测试 |
| 14 | 启用方式 | 设置里显式开关，首次开启弹窗确认；默认不装 |
| 15 | 多 target | 所有已启用的 agent 都常驻；每 target 独立规则与 token |
| 16 | 通知文案 | 带 target label |
| 17 | 改数据目录 | 自动迁移 → 校验 → 切换；旧目录标 `.old` 保留待确认 |
| 18 | 离线数据粒度 | 只存 `t/util/mem/temp/taskMem`；任务明细只留最新快照 |
| 19 | 采样间隔 | 跟随客户端「刷新频率」`1s/2s/5s`；每行记录 `interval_ms` |
| 20 | 关闭开关 | 停用但保留脚本/配置/数据 |
| 21 | 清除登录 | 弹窗勾选“同时移除离线监控”（默认勾选）→ purge |
| 22 | 第一版范围 | 单 target 完整闭环；多 target 与迁移放 Phase 2 |
| 23 | 健康 | 重连校验 + 可选每日心跳（默认关） |
| 24 | 心跳/告警 | agent 自身死亡在离线时无外部告警，文档必须写明 |

## 5. 架构

### 5.1 组件

```
客户端（Electron / server.mjs）
  ├─ agent 安装/升级/卸载（经 SSH）
  ├─ 配置下发：interval、规则、token、数据目录、label
  ├─ sync：增量读样本 + 最新快照 + 健康/蹲守状态
  ├─ historyStore：追加、去重、回放、空档标记
  └─ 回退：agent 不健康时直连 nvidia-smi（只保界面）

target
  ├─ ~/.local/share/gpu-monitor-agent/agent.py
  ├─ ~/.config/systemd/user/gpu-monitor-agent.service
  ├─ config.json (0600)
  ├─ secrets.json (0600)
  └─ <data_dir>/samples.db (WAL)；root 下有 health.json / latest.json
```

### 5.2 三种运行态

| 状态 | agent | 客户端 | 推送 |
|---|---|---|---|
| 在线 | 运行，light + full 采样 | `sync` 增量拉取 | agent |
| 离线 | 运行，light 采样 | 不在 | agent |
| 回退 | 不可用 | 直连 `nvidia-smi` 采样，历史标 `direct` | 无（界面标红） |

agent 不可用时客户端的直连采样**只用于展示**，不参与蹲守，避免“双推”和口径分裂。

### 5.3 数据流

```
nvidia-smi ──parse──> samples(seq, t, interval_ms, util, mem, temp, taskMem)
                          │
             ┌────────────┼─────────────┐
             ▼            ▼             ▼
         watch 判定    sync 增量     latest 快照
             │            │             │
         push 通道    客户端 history   任务/卡片
```

## 6. agent 规格

### 6.1 文件布局

```
~/.local/share/gpu-monitor-agent/
├── agent.py                 # 单文件，版本号 + schema 写在文件头
├── agent.py.prev            # 上一版，用于回滚
├── config.json              # 0600
├── secrets.json             # 0600
├── data -> /DATACENTER4/…   # 可选：data_dir 可指向别处
```

`data_dir` 内：

```
samples.db  samples.db-wal  samples.db-shm
health.json latest.json .gpu-monitor-agent
```

`.gpu-monitor-agent` 是 marker，内容含 owner/label/created_at；卸载时只有 marker 匹配才允许删除，防止 `rm` 错目录。

### 6.2 配置

`config.json`：

```json
{
  "schema": 1,
  "rev": 7,
  "client_id": "8c1f…",
  "label": "zhichen-server",
  "interval_ms": 2000,
  "data_dir": "/DATACENTER4/zhichen.lin/.gpu-monitor-agent",
  "retain_ms": 86400000,
  "max_bytes": 67108864,
  "watch": {
    "generation": 3,
    "state": "armed",
    "cards": 2,
    "min_free_gb": 20,
    "rule": { "utilIdlePct": 10, "windowSec": 300, "tolerance": 0.1 }
  }
}
```

`secrets.json`：`{ "sct": "...", "spt": "..." }`，与配置分开，便于日志/诊断时不泄露。

- `rev` 单调递增，最后写入者赢；收到不同 `client_id` 的更高 `rev` 就接管。
- 任何规则变化（`cards/min_free_gb/rule`）或重新 arm → `generation++`，窗口从零累计。
- `max_bytes` 在安装/改目录时由客户端计算并写死，避免运行时随磁盘波动。

### 6.3 数据库

```sql
PRAGMA journal_mode = WAL;
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA user_version = 1;

CREATE TABLE samples (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  t           INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL,
  util        TEXT NOT NULL,   -- JSON 数组，按 GPU index
  mem         TEXT NOT NULL,   -- MiB used
  total       TEXT,            -- MiB total，蹲守判定需要
  temp        TEXT,
  task_mem    TEXT
);
CREATE INDEX samples_t ON samples(t);

CREATE TABLE state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE pushes (t INTEGER PRIMARY KEY, generation INTEGER, channel TEXT, ok INTEGER, detail TEXT);
CREATE TABLE snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), t INTEGER, json TEXT);
```

- WAL 允许 daemon 写、`sync` 子进程只读并发。
- `sync` 用 `file:…?mode=ro` 打开，`busy_timeout=3000`。
- 启动时 `PRAGMA user_version` 做前向迁移；不认识的更高版本直接拒绝启动并在 health 里报错。

### 6.4 采样循环

Phase 1 每个周期执行一次完整采样：GPU 指标 + compute apps + 对 compute PID 的 `ps`（数量有界）。`hostname`、`/proc/uptime`、`id -un` 与 CUDA 版本一并读取，因此快照始终是最新的；CUDA 版本每小时才刷新一次。

后续优化保留 light/full 的接口空间：无客户端租约时跳过 `hostname/uptime`，但 Phase 1 不实现，避免两套解析路径漂移。`sync` 的 `--lease` 参数已预留，当前是 no-op。

采样失败：记录 `last_error`，不退出；连续失败 3 次后把 health 标为 `degraded`，客户端显示但仍保留蹲守（窗口会因没有新样本自然不达标）。

时间戳只用 target 本地 `time.time()*1000`；拒绝写入未来超过 5 分钟的样本。

### 6.5 蹲守状态机

```
disarmed ──arm──> armed ──窗口满足──> qualified ──> pushing ──成功──> ended
                     ▲                    │                   │
                     └── 改规则/重新 arm ──┘                   └─失败─> qualified（60s 后重试）
```

- 判定读取内存中最近 `windowSec` 的样本环形队列（启动时从 DB 回填），因此重启不丢窗口。
- `qualified = windowFull && ratio >= 1 - tolerance`；`windowFull` 要求最早样本距现在 ≥ `windowSec - 2*interval_ms`，agent 刚重启时不会误判。
- 每个周期重新计算；`ratio` 与 `samples` 一并暴露给客户端。
- 成功推送后写 `pushes`、置 `ended`，**不会重复推送**；再次 arm 才开新代次。
- 没有任何可用通道时拒绝 arm（`state=blocked_no_channel`），不允许“静默失效的蹲守”。

### 6.6 推送

- 通道与文案沿用 `notify.mjs`：Server酱 `SCT…`、WxPusher `SPT_…`，并行发送，任一成功即结束。
- 标题/首行带 `label`，正文含卡数、显存阈值、窗口时长。
- 3 次快速重试（1s/2s/4s），仍失败则 60s 后再试；重试期间 `state=pushing`。
- 失败详情写 `pushes.detail`，客户端可展示“上次推送失败原因”。
- 只用 `urllib.request`，10s 超时。

### 6.7 保留与磁盘保护

每个周期：

1. 删除 `t < now - retain_ms` 的行。
2. 文件（含 WAL）超过 `max_bytes` 时，按最旧 10% 分批删，直到低于上限。
3. 每 60s 检查数据目录剩余空间：
   - `< 512MB` 或写失败（ENOSPC/EROFS）→ `disk_guard=true`，停止落盘，保留内存 300s 队列，**蹲守与推送继续**；
   - 恢复 `> 1GB` 持续 5 分钟 → `disk_guard=false`，恢复落盘，并在 `pushes`/health 记一次事件。
4. 任何磁盘错误都不得让进程退出或让蹲守停摆。

### 6.8 健康与 systemd

`health.json`（原子写）：

```json
{
  "pid": 12345, "version": "1.0.0", "schema": 1,
  "started_at": 1796000000000, "last_sample_t": 1796000123000,
  "last_error": null, "disk_guard": false,
  "disk_free": 304000000000, "db_bytes": 9437184,
  "watch_state": "armed", "generation": 3
}
```

若 health 写不进去（磁盘满），`sync` 以 DB 最新行的 `t` 判断存活。

用户级 unit：

```ini
[Unit]
Description=GPU Monitor offline agent
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=main
ExecStart=/usr/bin/python3 %h/.local/share/gpu-monitor-agent/agent.py run
Restart=always
RestartSec=2
WatchdogSec=30
Environment=PYTHONUNBUFFERED=1
NoNewPrivileges=yes
PrivateTmp=yes
Nice=10

[Install]
WantedBy=default.target
```

- Python 用 `NOTIFY_SOCKET` 发 `READY=1` 和 `WATCHDOG=1`（约 10 行），这样**卡死**也会被拉起，而不只是进程退出。
- `MemoryMax` 作为可选加固；用户 slice 未启用内存控制器时省略，避免 unit 起不来。
- 安装时若 `Linger=no`：先尝试 `loginctl enable-linger "$USER"`；失败则照装，但界面明确标注“重启后不会自动恢复”。

### 6.9 安全

- 无监听端口；只有 `/run/user/<uid>` 与 SSH 会话可达。
- `config.json`/`secrets.json` `0600`，数据目录与其父目录收紧为 `0700`（候选父级是 777，只在里面建自己的子目录）。
- 客户端与 agent 之间只传 JSON（stdin），不拼 shell 字符串；`label`、路径等一律当数据。
- 数据目录必须是绝对路径，拒绝 `/`、家目录本身、非本地文件系统；创建前写 marker。
- token 可读性：同机普通用户不可读，root/管理员可读；文档与首次确认弹窗都要写明。

## 7. 客户端改动

### 7.1 采样路径

`server.mjs` 的采样入口增加模式判断：

- agent 启用且健康 → `sync` 拉取，不再执行 `SAMPLE_SCRIPT`。
- agent 未启用 → 现有直连逻辑不变。
- agent 启用但失败 → 直连采样（标 `direct`），每 30s 重试 agent；恢复后自动切回并回放。

`sample()` 与 `notifier` 的职责拆分：

- `notify.mjs` 在 agent 模式下只读状态，不再判定/推送。
- 直连回退期间也不推送，界面显示“离线监控已中断，蹲守暂停”。

### 7.2 历史合并

- 客户端为每个 target 保存 `agent-cursor.json`：`{ seq, t }`。
- 增量同步：`sync --after cursor.seq`，按 seq 追加。
- **空洞回填**：启动后首次同步前检查本地历史；若存在 >5 分钟的空洞，先用 `sync --after 0 --limit 1` 读 agent 的 `oldest_t` / `latest_t`，覆盖该区间时把游标退到空洞起点，再按 `--since gap.from` 拉取。
- 合并规则：返回行若全部晚于本地最新样本则追加；否则在内存里按时间戳取并集、排序、去重后整文件重写（`mergeInMemory` + `writeAll`）。**不再丢弃 `t <= lastT` 的行**——这正是隔夜后看不到昨晚数据的原因。
- `latest_seq < cursor.seq`（agent 重装/重建库）→ 游标退到本地最老样本前重新拉取并合并，而不是从最新样本开始跳过。
- 游标初始化：首次启用/接管时用本地最老样本，而不是最新样本，避免把 backlog 挡在门外。
- `sync` 响应新增 `oldest_t` / `latest_t`，供空洞覆盖判断。
- 空档判定：`now - lastT > 3 * interval_ms` 时，在窗口响应里带 `gap` 标记；前端画断点，不插值。
- alter target（`switch`）沿用现有 `resetForTarget`，游标按 target key 隔离。

### 7.3 安装 / 升级 / 卸载

**安装（首次开启开关）**

1. 预检（一次 SSH 脚本）：`python3 >= 3.8` + `sqlite3` 模块、`systemd --user`、`nvidia-smi`、数据目录可写、剩余 ≥512MB、文件系统为本地。
2. 客户端弹窗列出：脚本路径、unit 名、数据目录、运行身份、如何卸载；用户确认。
3. 经 SSH 以 base64 上传 `agent.py`（不依赖 `scp`）、写 unit、`daemon-reload`、`enable --now`。
4. 轮询 `health.json` ≤10s，成功后写入本地 target 配置并下发规则。

**升级（每次连接）**

1. `sync` 返回 `version` + `hash`。
2. hash 一致 → 跳过；版本不同 → 只有版本 **更高** 的客户端才上传，低版本客户端标记 `stale` 后保持只读（避免两台机器互相覆盖脚本）。
3. 上传到 `agent.py.new` → `--self-test`（解析一次假样本 + 打开临时 SQLite）→ 原子 `mv` → 仅当 unit 仍为 `active` 时 `systemctl --user restart` → 10s 内健康则完成；否则回滚 `.prev` 并报错。
4. 升级前把内存窗口落盘；重启后从 DB 回填，空档在曲线上标注。

**停用（关开关）**

`systemctl --user disable --now`，保留脚本、配置、token、数据。

**卸载**

- 弹窗二选一：仅停用 / 彻底移除（勾选）。
- 彻底移除：`disable --now` → 删 unit、`daemon-reload`、删脚本/配置/token →（purge）删数据目录（校验 marker）。
- 「清除登录」弹窗默认勾选“同时移除该服务器的离线监控”。

### 7.4 界面

- 设置 → SSH 连接：每 target 增加「离线监控」块，含开关、数据目录输入 + 「探测候选」、状态行、卸载入口。
- 侧栏/顶部：`离线监控：运行中 / 已中断 / 未启用`。中断时红色并说明“蹲守已暂停”。
- 蹲守面板：agent 模式下显示 `armed/qualified/pushing/ended`、`ratio`、样本数、上次推送结果。
- Phase 2：一屏总览，列出所有已启用 target 的指令状态与蹲守状态。

### 7.5 多客户端（同一个 SSH 账号）

agent 是账号级单例，`config.json` 和 `secrets.json` 只有一份。因此约定 **target 上的配置是唯一事实源**：

- 客户端连接后（以及未启用时的每 2 分钟探测）先 `status`；发现已有 agent 就 **adopt**：读取 `config`（label / data_dir / interval_ms / watch / rule）和 `channels`（hasSpt / hasServerchan）填进界面，**不写 config、不写 secrets、不 arm、不拉 token 明文**。
- 本地只保留显示镜像：`notify.json` 的 watch / rule 由 agent 同步而来，token 始终留在 target 的 `secrets.json`（`0600`）。
- 修改走 patch：只发用户真正改过的字段（`interval_ms` / `watch` / 单个 secret）。未触碰的字段不发，第二台空配置不会清掉第一台的 token。
- 版本：只有较新的一方能上传脚本，旧客户端 `stale` 只读；`systemctl restart` 只在 unit 仍为 `active` 时执行，避免把别人停用的服务拉起来。
- 停用 / 卸载是账号级操作：另一个客户端在下一次 `sync` 失败时回退直连采样，并清掉本地 entry。
- **仍不支持**：同一个账号下两个不同的人各自要一套 token 和 watch。那需要 `config.clients` 多订阅者模型，单写者/adopt 模型不覆盖。

## 8. 协议（`sync`）

```bash
python3 ~/.local/share/gpu-monitor-agent/agent.py sync \
  --after 12345 --limit 2000 --lease
```

```json
{
  "agent": { "version": "1.0.0", "schema": 1, "rev": 7, "generation": 3, "pid": 12345 },
  "health": { "last_sample_t": 1796000123000, "interval_ms": 2000,
              "disk_free": 304000000000, "db_bytes": 9437184,
              "disk_guard": false, "degraded": null },
  "watch": { "state": "armed", "qualified": false, "ratio": 0.42,
             "samples": 150, "generation": 3, "last_push_t": null },
  "config": { "label": "zhichen-server", "data_dir": "/DATACENTER/lin/gpu-monitor",
              "interval_ms": 2000, "rev": 7,
              "watch": { "cards": 2, "min_free_gb": 24,
                         "rule": { "utilIdlePct": 10, "windowSec": 300, "tolerance": 0.1 } } },
  "channels": { "hasSpt": true, "hasServerchan": false },
  "rows": [
    { "seq": 12346, "t": 1796000123000, "interval_ms": 2000,
      "util": [0, 12, 99, 3], "mem": [1024, 20480, 40960, 0],
      "total": [40960, 40960, 40960, 40960],
      "temp": [31, 55, 78, 29], "taskMem": [[], [["1:…","job #1",20480,"alice"]], [], []] }
  ],
  "oldest_seq": 12000,
  "latest_seq": 12400,
  "latest_t": 1796000123000,
  "gap": { "from": 1795900000000 },
  "snapshot": { "host": "…", "cuda": "12.2", "uptime": 123456,
                "sampledAt": 1796000123000, "loginUser": "zhichen.lin",
                "gpus": [], "tasks": [], "users": [] }
}
```

- `gap.from` 表示游标早于保留起点，客户端据此标断点。
- `snapshot` 在重连后可能延迟一个采样周期；客户端显示“同步中”，不阻断曲线回放。
- `config` / `channels` 供第二台客户端 adopt 显示，**永远不含 token 明文**。
- 其他子命令：`install`、`uninstall [--purge]`、`status --json`、`config --set`、`watch --arm/--disarm`、`migrate --to --keep-old`、`--version`、`--self-test`。

## 9. 生命周期矩阵

| 事件 | agent | 客户端 | 数据 | 推送 |
|---|---|---|---|---|
| 关窗口 | 继续 | 后台 | 继续 | 继续 |
| 退出应用 | 继续 | 停 | 继续 | 继续 |
| 笔记本睡眠 | 继续 | 停 | 继续 | 继续 |
| SSH 断开 | 继续 | 回退/重连 | 继续 | 继续 |
| agent `kill -9` | systemd 拉起 | 30s 内发现 | 保留 | 窗口从 DB 回填 |
| target 重启 | linger 自启 | 重连后校验 | 保留 | 5 分钟窗口重新积累 |
| linger 被关 | 注销即停 | 重连报错 | 保留 | 暂停并告警 |
| 关开关 | 停用 | 直连采样 | 保留 | 停 |
| 清除登录 + 勾选 | 卸载 | 清连接 | 删除 | 停 |
| 磁盘 <512MB | 停写，保内存 | 告警 | 不再增长 | 继续 |

## 10. 失败模式

| 失败 | 检测 | 行为 |
|---|---|---|
| `nvidia-smi` 偶发失败 | 单轮异常 | 记 `last_error`，下轮重试，不退出 |
| 连续失败 | 3 次 | `degraded`，客户端橙色提示；窗口自然不达标 |
| SQLite 锁冲突 | `busy_timeout` | 读方退避重试；写方串行 |
| 磁盘满/只读 | 60s 检查 | `disk_guard`，只在内存保留 300s |
| 推送失败 | HTTP/异常 | 3 次后 60s 重试，状态可见 |
| 客户端时钟漂移 | 只用 agent `t` | 不受影响；拒绝未来样本 |
| agent 重装导致 seq 回退 | `latest_seq < cursor.seq` | 重置游标，按 `t` 回放 |
| 两客户端同时改规则 | `rev` | 高 `rev` 接管；旧端提示 |
| 规则口径漂移 | 对照 fixture 测试 | CI 阻止合并 |

## 11. 测试

- **Python 单测**：CSV 解析、环形裁剪（按时间/按字节）、ENOSPC 降级、窗口判定、状态机（不重复推送）、配置 rev 接管。
- **口径对照**：`test/fixtures/watch/*.json`（`samples/rule/watch/now/expected`），JS 与 Python 各跑一遍，结果必须逐字段一致。覆盖：空窗口、刚好 5 分钟、容忍边界、未来样本、间隔从 2s 变 5s。
- **集成**：用假 `nvidia-smi`（PATH 注入）和临时 HOME 跑 agent；`kill -9` 后重启验证窗口连续；验证 `sync` 增量、`gap`、游标重置。
- **磁盘**：小 tmpfs 填满，验证 `disk_guard` 下蹲守仍能推送。
- **客户端**：去重、回放、间隔变更、回退切换、清除登录 purge 的单元测试。
- **手工验收**（在 `zhichen-server`）：见 §12。

## 12. 分期与验收

**Phase 1（单 target 闭环，已实现）**

范围：`agent.py` + unit + 安装/升级/卸载 + `sync` + 回放 + 远端蹲守推送 + 健康 + 回退 + 设置界面。

验收标准：

1. 开启开关后 `systemctl --user status gpu-monitor-agent` 为 active，`ps` 可见，24h 数据量 <64MB（体积上限为 `min(512MB, 目录可用×1%)`）。
2. 退出应用、笔记本睡眠 10 分钟，制造可用卡，5 分钟内收到带 `zhichen-server` 的微信。
3. `kill -9` agent，30s 内自动拉起，蹲守状态恢复，不重复推送。
4. 离线 2 小时后重连，曲线补齐、无重复点、空档有断点标记。
5. 停掉 agent，界面 10s 内标红并回退直连；恢复后自动切回。
6. 关闭开关：服务停、数据留；清除登录勾选卸载：target 无 unit/脚本/token/数据残留。
7. 数据目录剩 <512MB：停止落盘、界面告警、蹲守仍能推送。

**Phase 2**

多 target 总览与独立规则 UI、自动迁移（跨盘拷贝 + 校验 + `.old` 保留）、可选每日心跳、`MemoryMax` 加固。

## 13. 风险（必须写进 README）

1. **token 明文在共享机**：`0600`，root 可读；可重置、可 purge。首次确认弹窗必须写明。
2. **Server酱免费额度 5 条/天**：多 target 同时蹲守会烧额度，总览里显示各 target 状态。
3. **agent 离线死亡无人知**：默认只能靠重连发现；可选心跳默认关。
4. **管理员可重置 linger**：重连校验失败并提示；尝试 `enable-linger`，失败则标注“不扛重启”。
5. **共享盘全线 90%+**：缓冲目录优先 `/DATACENTER*`，硬上限不随磁盘放大。
6. **Python 3.8**：零第三方依赖，禁用 3.9+ 语法。
7. **间隔可变**：历史步长不恒定，图表与判定都必须按时间戳，不按行号。

## 14. 术语追加（建议写入 `GLOSSARY.md`）

**agent**:
在 **target** 上以 **login user** 身份常驻的用户级进程，负责采样、缓冲、蹲守判定与推送。
_Avoid_: daemon, service, 服务端

**offline mode**:
agent 接管采样与推送、客户端可以不在线的运行状态。
_Avoid_: 后台模式, 远程模式

**agent data dir**:
**agent** 存放 SQLite 缓冲与健康文件的目录；每个 **target** 独立配置。
_Avoid_: 缓存目录, 存储路径

**sync**:
客户端经 SSH 拉取 agent 增量样本、最新快照与健康状态的一次调用。
_Avoid_: poll, 拉取

**replay**:
客户端重连后，把 agent 缓冲中缺失时间段的样本补进本地历史。
_Avoid_: 补数据, 回填

**fallback sampling**:
agent 不可用时，客户端直连 `nvidia-smi` 只为维持界面的采样；不参与蹲守。
_Avoid_: 备用采样, 本地采样

**watch generation**:
一次蹲守意图的代次；改规则或重新 arm 都会开启新代次，旧代次不再推送。
_Avoid_: 轮次, 版本

**disk guard**:
数据目录空间不足时停止落盘、保留内存窗口并继续推送的降级状态。
_Avoid_: 磁盘保护, 限流

## 附录 A：探针命令

```bash
ssh zhichen-server 'bash -s' <<'EOF'
. /etc/os-release; echo "$PRETTY_NAME"; uname -r
python3 -VV; python3 -c "import sqlite3;print(sqlite3.sqlite_version)"
command -v nvidia-smi setsid nohup flock sqlite3 curl systemctl loginctl crontab
systemctl --version | head -1; systemctl --user is-system-running
loginctl show-user "$(id -un)" -p Linger
df -hT / /DATACENTER* /dev/shm
mount | grep DATACENTER
timedatectl | grep -E 'Time zone|synchronized'
curl -sS -m 5 -o /dev/null -w '%{http_code}\n' https://wxpusher.zjiecode.com/
EOF
```
