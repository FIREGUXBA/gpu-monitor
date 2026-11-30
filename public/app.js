(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const pad = (n) => String(n).padStart(2, '0');
  const MINUTE = 60000;
  const DAY = 1440 * MINUTE;

  const state = {
    data: null,
    paused: false,
    range: 15,
    gpu: null,
    mineView: 'tasks',
    route: location.hash.startsWith('#/mine') ? 'mine' : location.hash.startsWith('#/tasks') ? 'tasks' : 'overview',
    failed: false,
    cards: new Map(),
    pollMs: 2000,
  };
  // Query state belongs to the refresh loop, not to a CSS dataset on the toolbar.
  let queryStatus = null;

  const fmt = {
    gb: (mib) => (mib / 1024).toFixed(1),
    gbUnit: (mib) => `${(mib / 1024).toFixed(1)} GB`,
    gb0: (mib) => `${Math.round(mib / 1024)} GB`,
    // totals are summed from the figures as they are printed, so a column never disagrees with its total
    gbTenth: (mib) => Math.round((mib / 1024) * 10) / 10,
    gbSum: (list, key = 'memMib') => list.reduce((s, item) => s + Math.round(((item[key] || 0) / 1024) * 10) / 10, 0).toFixed(1),
    hhmm: (ts) => {
      const d = new Date(ts);
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    },
    clock: (ts) => {
      const d = new Date(ts);
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    },
    dur: (s) => {
      if (s == null) return '—';
      if (s < 60) return `${s} 秒`;
      if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
      if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分钟`;
      return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
    },
  };

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function live(msg) {
    setText($('#live'), msg);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch {}
      ta.remove();
      return ok;
    }
  }

  /* ---------- GPU cards ---------- */
  const temperatureThresholds = [38, 55, 70, 85];
  const memoryTints = ['#315d89', '#884655', '#376b52', '#654d89', '#876128', '#246b70', '#665748', '#87486f'];
  const memoryColours = new Map();
  const memoryAmount = (mib) => mib < 102.4 ? `${Math.round(mib)} MiB` : fmt.gbUnit(mib);

  function memorySegments(total, tasks, gpu) {
    if (!(total > 0)) return [];
    if (tasks == null) return [{ label: '未记录任务分项', value: total, colour: 'var(--text)' }];
    if (!memoryColours.has(gpu)) memoryColours.set(gpu, new Map());
    const colours = memoryColours.get(gpu);
    const sum = tasks.reduce((n, [, , value]) => n + value, 0);
    // The process and device queries run separately, so their totals can briefly disagree.
    const scale = sum > total ? total / sum : 1;
    const segments = [...tasks].sort(([a], [b]) => a.localeCompare(b)).map(([key, label, value, user]) => {
      if (!colours.has(key)) colours.set(key, memoryTints[colours.size % memoryTints.length]);
      return { label, user, value: value * scale, colour: `color-mix(in srgb, ${colours.get(key)}, white var(--memory-highlight))` };
    });
    if (total > sum) segments.push({ label: '未归属显存', value: total - sum, colour: 'var(--memory-unassigned)' });
    return segments;
  }

  function ensureCards(gpus) {
    const grid = $('#gpuGrid');
    if (!gpus.length) {
      const d = state.data;
      const kind = d?.configured === false ? 'unconfigured' : d?.sampledAt ? 'none' : 'sampling';
      if (grid._emptyKind !== kind) {
        grid._emptyKind = kind;
        state.cards.clear();
        grid.textContent = '';
        const note = document.createElement('div');
        note.className = 'grid-empty';
        if (kind === 'unconfigured') {
          note.innerHTML = '<p>尚未选择服务器。</p><button type="button" class="primary-btn" data-connect>登录 SSH</button>';
          note.querySelector('[data-connect]').addEventListener('click', () => openSettings('ssh'));
        } else if (kind === 'sampling') {
          note.innerHTML = '<p role="status">正在采样…</p>';
        } else {
          note.textContent = '这台机器上没有检测到 GPU。';
        }
        grid.appendChild(note);
      }
      return;
    }
    grid._emptyKind = null;
    grid.querySelector('.grid-empty')?.remove();
    grid.style.setProperty('--gpu-cols', String(Math.min(gpus.length, 4)));
    grid.style.setProperty('--gpu-cols-sm', String(Math.min(gpus.length, 2)));
    if (state.cards.size !== gpus.length) {
      grid.textContent = '';
      state.cards.clear();
      for (const g of gpus) {
        const cell = document.createElement('article');
        cell.className = 'gpu-cell';
        const card = document.createElement('div');
        card.className = 'gpu-card';
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-pressed', 'false');
        card.dataset.gpu = g.index;
        card.innerHTML = `
          <header class="gpu-head"><h3></h3><span class="gpu-util"><span class="val num"></span><span class="pct">%</span></span></header>
          <div class="spark"></div>
          <div class="gpu-mem"><span class="gpu-mem-label">显存</span><div class="track"></div><span class="num"></span></div>
          <p class="gpu-meta num">
            <span class="gpu-temp"><svg width="11" height="14" viewBox="0 0 11 14" aria-hidden="true">
              <g>
                <rect x="1.5" y="1.2" width="8" height="1.5" rx="0.75"/>
                <rect x="1.5" y="3.8" width="8" height="1.5" rx="0.75"/>
                <rect x="1.5" y="6.4" width="8" height="1.5" rx="0.75"/>
                <rect x="1.5" y="9" width="8" height="1.5" rx="0.75"/>
                <rect x="1.5" y="11.6" width="8" height="1.5" rx="0.75"/>
              </g>
            </svg><span class="gpu-temp-value"></span></span><span class="gpu-meta-rest"></span>
          </p>`;
        // the expand control sits outside the card's button role, so it is a real button, not a nested one
        const expand = document.createElement('button');
        expand.type = 'button';
        expand.className = 'expand';
        expand.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-expand"/></svg>`;
        expand.setAttribute('aria-label', `放大查看 GPU ${g.index}`);
        expand.title = '放大查看';
        expand.addEventListener('click', () => openDetail(g.index));
        const toggle = () => {
          state.gpu = state.gpu === g.index ? null : g.index;
          live(state.gpu == null ? '已显示全部 GPU 的任务' : `只看 GPU ${state.gpu} 的任务`);
          if (state.data) render(state.data);
        };
        card.addEventListener('click', toggle);
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
        });
        const spark = card.querySelector('.spark');
        spark.addEventListener('pointerenter', () => { spark._hovered = true; });
        spark.addEventListener('pointerleave', () => {
          spark._hovered = false;
          if (state.data) drawSparks(state.data);
        });
        const memory = card.querySelector('.gpu-mem');
        const track = memory.querySelector('.track');
        const showMemoryTip = Charts.segmentTooltip(memory, memoryAmount);
        track.addEventListener('pointermove', (e) => showMemoryTip(e, e.target._memorySegment));
        track.addEventListener('pointerleave', () => showMemoryTip());
        cell.append(card, expand);
        state.cards.set(g.index, card);
        grid.appendChild(cell);
      }
    }
  }

  function updateCard(card, g) {
    const util = g.util == null ? '—' : String(g.util);
    setText(card.querySelector('h3'), `GPU ${g.index}`);
    card.querySelector('h3').title = g.name;
    const val = card.querySelector('.gpu-util .val');
    setText(val, util);
    setText(card.querySelector('.gpu-util .pct'), g.util == null ? '' : '%');
    const total = g.memTotal || 0;
    setText(card.querySelector('.gpu-mem .num'), `${fmt.gb(g.memUsed)} / ${fmt.gb(total)} GB`);
    const track = card.querySelector('.gpu-mem .track');
    const segments = memorySegments(g.memUsed, g.taskMem, g.index);
    segments.forEach((segment, i) => {
      const span = track.children[i] || track.appendChild(document.createElement('span'));
      span._memorySegment = segment;
      span.style.backgroundColor = segment.colour;
      span.style.width = total ? `${segment.value / Math.max(total, g.memUsed) * 100}%` : '0%';
    });
    while (track.children.length > segments.length) track.lastElementChild.remove();
    card.setAttribute('aria-description', segments.map(({ label, user, value }) => [label, user, memoryAmount(value)].filter(Boolean).join(' · ')).join('\n'));
    const clock = g.clock == null ? '—' : `${(g.clock / 1000).toFixed(2)} GHz`;
    const temp = g.temp == null ? '—' : `${g.temp}°C`;
    const power = g.power == null ? '—' : `${Math.round(g.power)} W`;
    const limit = g.powerLimit == null ? '—' : `${Math.round(g.powerLimit)} W`;
    const temperature = card.querySelector('.gpu-temp');
    temperature.dataset.level = g.temp == null ? 0 : 1 + temperatureThresholds.filter((threshold) => g.temp >= threshold).length;
    setText(temperature.querySelector('.gpu-temp-value'), temp);
    setText(card.querySelector('.gpu-meta-rest'), ` · ${power} / ${limit} · ${clock}`);
    const on = state.gpu === g.index;
    card.setAttribute('aria-pressed', on ? 'true' : 'false');
    card.setAttribute('aria-label', `GPU ${g.index}：利用率 ${util}${g.util == null ? '' : '%'}，显存 ${fmt.gb(g.memUsed)} / ${fmt.gb(total)} GB，温度 ${temp}。${on ? '已选中，点按取消筛选。' : '点按只看这张卡上的任务。'}`);
  }

  function clearChart(el, data) {
    el._draw = null;
    el.classList.add('chart-empty');
    setText(el, data.history ? '所选时段暂无采样' : '正在读取历史…');
  }

  // Fold samples into short means while retaining empty buckets on the time axis.
  function bucketHistory(data, pos, width, withTasks = false) {
    const hist = data.history;
    if (!hist?.t.length) return null;
    const { t, util, mem: memory } = hist;
    const plot = Math.max(120, (width || 240) - 52);
    const count = Math.max(24, Math.min(90, Math.floor(plot / 6)));
    const size = Math.ceil(t.length / count);
    const labels = [], mean = [], mem = [], taskMem = [];
    for (let i = 0; i < t.length; i += size) {
      let sum = 0, seen = 0, memSum = 0, memSeen = 0;
      let tasks = null;
      for (let k = i; k < Math.min(i + size, t.length); k++) {
        const v = util[pos]?.[k];
        if (v != null) { sum += v; seen++; }
        const m = memory?.[pos]?.[k];
        if (m == null) continue;
        memSum += m; memSeen++;
        const sample = withTasks ? hist.taskMem?.[pos]?.[k] : null;
        if (sample == null) continue;
        tasks ??= new Map();
        for (const [key, label, value, user] of sample) {
          const previous = tasks.get(key);
          tasks.set(key, [label, (previous?.[1] ?? 0) + value, user ?? previous?.[2] ?? null]);
        }
      }
      labels.push(fmt.hhmm(t[i]));
      mean.push(seen ? sum / seen : null);
      mem.push(memSeen ? memSum / memSeen / 1024 : null);
      if (withTasks) taskMem.push(tasks ? [...tasks].map(([key, [label, value, user]]) => [key, label, value / memSeen, user]) : null);
    }
    return { labels, mean, mem, taskMem };
  }

  function minutePicks(labels, width) {
    const n = labels.length;
    if (n <= 1) return n ? [0] : [];
    const firsts = [];
    labels.forEach((l, i) => {
      if (!firsts.length || labels[firsts.at(-1)] !== l) firsts.push(i);
    });
    const plot = Math.max(140, width - 48);
    const gapPx = 54;
    const px = (i) => (i / Math.max(1, n - 1)) * plot;
    const picks = [firsts.at(-1)];
    for (let k = firsts.length - 2; k >= 0 && picks.length < 4; k--) {
      if (px(picks[0]) - px(firsts[k]) >= gapPx) picks.unshift(firsts[k]);
    }
    return picks;
  }

  function drawUtilization(el, labels, values, { height, xAt }) {
    Charts.line(el, {
      labels,
      name: '利用率',
      series: [{ name: '利用率', values }],
      fill: values.every((v) => v != null),
      format: (v) => `${Math.round(v)}%`,
      tickFormat: (v) => `${v}%`,
      height,
      yTicks: [0, 50, 100],
      min: 0,
      max: 100,
      xAt,
    });
  }

  function drawSparks(data, refreshCharts = false) {
    if (state.route !== 'overview') return;
    data.gpus.forEach((g, pos) => {
      const card = state.cards.get(g.index);
      if (!card) return;
      const el = card.querySelector('.spark');
      if (!el.clientWidth || (el._hovered && !refreshCharts)) return;
      const buckets = bucketHistory(data, pos, el.clientWidth);
      if (!buckets?.mean.some((v) => v != null)) { clearChart(el, data); return; }
      drawUtilization(el, buckets.labels, buckets.mean, {
        height: Math.round(el.clientHeight) || 88,
        xAt: minutePicks(buckets.labels, el.clientWidth),
      });
    });
  }

  /* ---------- GPU detail: the card opens into its own charts ---------- */
  const gpuDetail = $('#view-gpu');
  const overviewView = $('#view-overview');
  const rangePopover = $('#rangePopover');
  const tempChart = $('#gpuTempChart');
  let detailGpu = null;
  let overviewScroll = 0;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const ZOOM_MS = 320;
  let detailZoom = null;

  function zoomTransform(base, target) {
    return `translate(${target.left - base.left}px, ${target.top - base.top}px) scale(${target.width / base.width}, ${target.height / base.height})`;
  }

  // Pin the detail to its laid-out box so it can fly between the page and the card.
  function pinDetail(base) {
    gpuDetail.hidden = false;
    gpuDetail.style.cssText = `position:fixed;left:${base.left}px;top:${base.top}px;width:${base.width}px;margin:0;padding:var(--pad);z-index:20;pointer-events:none;transform-origin:0 0;background:var(--surface);`;
  }

  function releaseDetail() {
    detailZoom?.forEach((animation) => animation.cancel());
    detailZoom = null;
    gpuDetail.style.cssText = '';
  }

  // Panel and content fly separately: the content fades before the panel shrinks, so the
  // scaled text is never squeezed into the card's shape.
  function flyIn(base, from) {
    const panel = gpuDetail.animate([
      { transform: zoomTransform(base, from), borderRadius: '6px' },
      { transform: 'none', borderRadius: '0px' },
    ], { duration: ZOOM_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    const content = [...gpuDetail.children].map((el) => el.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: ZOOM_MS * 0.6, delay: ZOOM_MS * 0.4, easing: 'linear', fill: 'backwards' },
    ));
    return settleZoom(panel, [panel, ...content], false);
  }

  function flyOut(base, target) {
    const panel = gpuDetail.animate([
      { transform: 'none', borderRadius: '0px' },
      { transform: zoomTransform(base, target), borderRadius: '6px' },
    ], { duration: ZOOM_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' });
    const content = [...gpuDetail.children].map((el) => el.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: ZOOM_MS * 0.45, easing: 'linear', fill: 'forwards' },
    ));
    return settleZoom(panel, [panel, ...content], true);
  }

  // Only the panel's timeline decides completion; a content fade interrupted by a hidden
  // block must not strand the pinned detail on screen.
  function settleZoom(panel, animations, hide) {
    detailZoom = animations;
    panel.finished.then(() => {
      if (detailZoom !== animations) return;
      releaseDetail();
      if (hide) {
        gpuDetail.hidden = true;
        gpuDetail.classList.remove('is-zoomed');
      }
    }).catch(() => {});
  }

  function drawTemperature(data, pos) {
    const values = data.history?.temp?.[pos] || [];
    const readings = values.filter((value) => value != null);
    const empty = $('#gpuTempEmpty');
    empty.hidden = readings.length > 0;
    tempChart.hidden = readings.length === 0;
    if (!readings.length) {
      setText(empty, data.history ? '所选时段暂无温度采样' : '正在读取历史…');
      return;
    }
    const labels = data.history.t.map(fmt.hhmm);
    Charts.line(tempChart, {
      labels,
      name: '温度',
      series: [{ name: '温度', values }],
      smooth: true,
      colourStops: [[38, 'var(--temp-cool)'], [55, 'var(--warning)'], [70, 'var(--temp-warm)'], [85, 'var(--negative)']],
      format: (v) => `${v}°C`,
      height: 140,
      min: Math.min(...readings) - 5,
      max: Math.max(...readings) + 5,
      xAt: minutePicks(labels, tempChart.clientWidth),
    });
  }

  function drawDetail() {
    const data = state.data;
    const pos = data ? data.gpus.findIndex((g) => g.index === detailGpu) : -1;
    if (pos < 0) { closeDetail(); return; }
    const g = data.gpus[pos];
    const lineEl = $('#gpuChart'), barEl = $('#gpuMemChart');
    setText($('#gpuDetailTitle'), `GPU ${g.index}`);
    setText($('#gpuDetailSub'), `${g.name} · 利用率 ${g.util == null ? '—' : `${g.util}%`} · 显存 ${fmt.gb(g.memUsed || 0)} / ${fmt.gb(g.memTotal || 0)} GB · ${g.temp == null ? '—' : `${g.temp}°C`}`);
    drawTemperature(data, pos);
    const b = bucketHistory(data, pos, lineEl.clientWidth, true);
    // memory history only starts with the first sample recorded after this version, so the bars keep their place
    // on the time axis and simply leave the earlier buckets empty
    const withMem = b?.mem.some((v) => v != null);
    if (!b?.mean.some((v) => v != null)) clearChart(lineEl, data);
    else drawUtilization(lineEl, b.labels, b.mean, {
      height: 200,
      xAt: withMem ? [] : minutePicks(b.labels, lineEl.clientWidth),
    });
    $('#gpuMemBlock').hidden = !withMem;
    if (!withMem) return;
    Charts.bars(barEl, {
      labels: b.labels,
      name: '显存',
      values: b.mem,
      segments: b.mem.map((gb, i) => memorySegments(gb * 1024, b.taskMem[i], g.index)
        .map((segment) => ({ ...segment, value: segment.value / 1024 }))),
      formatSegment: (gb) => memoryAmount(gb * 1024),
      format: (v) => (v == null ? '—' : `${v.toFixed(1)} GB`),
      tickFormat: (v) => `${v}`,
      height: 128,
      xAt: minutePicks(b.labels, barEl.clientWidth),
    });
  }

  function openDetail(index) {
    releaseDetail();
    const card = state.cards.get(index);
    const from = overviewView.hidden || !card ? null : card.getBoundingClientRect();
    if (!overviewView.hidden) overviewScroll = window.scrollY;
    detailGpu = index;
    rangePopover.hidePopover();
    $('#gpuDetailRange').append(rangePopover);
    overviewView.hidden = true;
    gpuDetail.hidden = false;
    gpuDetail.classList.add('is-zoomed');
    window.scrollTo(0, 0);
    drawDetail();
    if (from && !reduceMotion.matches) {
      const base = gpuDetail.getBoundingClientRect();
      pinDetail(base);
      flyIn(base, from);
    }
    $('#gpuDetailBack').focus({ preventScroll: true });
  }

  function focusOverview(card) {
    (card || $('#rangeTrigger')).focus({ preventScroll: true });
  }

  function closeDetail(restoreOverview = true) {
    if (detailGpu == null) return;
    const card = state.cards.get(detailGpu);
    rangePopover.hidePopover();
    $('#historyRange').append(rangePopover);
    detailGpu = null;
    // cancel an in-flight open animation and unpin, so the base box is the natural layout
    releaseDetail();
    if (!restoreOverview || !card || reduceMotion.matches) {
      gpuDetail.hidden = true;
      gpuDetail.classList.remove('is-zoomed');
      if (!restoreOverview) return;
      overviewView.hidden = false;
      if (state.data) drawSparks(state.data, true);
      focusOverview(card);
      window.scrollTo(0, overviewScroll);
      return;
    }
    // The overview scrolls back into place behind the shrinking detail, then the detail
    // lands exactly on its card and fades out.
    const base = gpuDetail.getBoundingClientRect();
    pinDetail(base);
    overviewView.hidden = false;
    window.scrollTo(0, overviewScroll);
    if (state.data) drawSparks(state.data, true);
    const target = card.getBoundingClientRect();
    flyOut(base, target);
    focusOverview(card);
  }

  $('#gpuDetailBack').addEventListener('click', () => closeDetail());
  $$('a[href="#/"]').forEach((link) => link.addEventListener('click', (e) => {
    if (detailGpu == null) return;
    e.preventDefault();
    closeDetail();
  }));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || detailGpu == null) return;
    if (rangePopover.matches(':popover-open') || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    closeDetail();
  });
  const detailCharts = [$('#gpuChart'), $('#gpuMemChart'), tempChart];
  for (const el of detailCharts) {
    el.addEventListener('pointerenter', () => { el._hovered = true; });
    el.addEventListener('pointerleave', () => { el._hovered = false; if (!gpuDetail.hidden) drawDetail(); });
  }

  /* ---------- 整机统计（侧栏 2×2） ---------- */
  function renderKpis(data) {
    // both figures come from the per-card values on screen (31.9 + 29.3 + …), never from the unrounded sum
    const used = Number(data.gpus.reduce((s, g) => s + fmt.gbTenth(g.memUsed || 0), 0).toFixed(1));
    const total = Number(data.gpus.reduce((s, g) => s + fmt.gbTenth(g.memTotal || 0), 0).toFixed(1));
    const utils = data.gpus.map((g) => g.util).filter((v) => v != null);
    const avg = utils.length ? Math.round(utils.reduce((s, v) => s + v, 0) / utils.length) : null;
    const memPct = data.gpus.length && total ? Math.round((used / total) * 100) : null;
    const idle = data.configured === false;
    const sampling = !idle && !data.sampledAt;
    const memText = data.gpus.length ? `${Math.round(used)}/${Math.round(total)} GB` : '';
    const tasksText = idle || sampling ? '—' : String(data.tasks.length);
    const usersText = idle || sampling ? '—' : String(data.users.length);
    setText($('#kpiMem'), memPct == null ? '—' : String(memPct));
    setText($('#kpiMemSub'), memText);
    $('#kpiMemSub').title = memText;
    setText($('#kpiUtil'), avg == null ? '—' : String(avg));
    setText($('#kpiUtil').nextElementSibling, avg == null ? '' : '%');
    setText($('#kpiTasks'), tasksText);
    setText($('#kpiUsers'), usersText);
    // 收起侧栏后只剩一个图标，四个指标放进悬浮/聚焦提示
    const summary = [
      `显存 ${memPct == null ? '—' : `${memPct}%`}${memText ? ` · ${memText}` : ''}`,
      `利用率 ${avg == null ? '—' : `${avg}%`}`,
      `运行任务 ${tasksText}`,
      `活跃用户 ${usersText}`,
    ];
    setText($('#tipMem'), memPct == null ? '—' : String(memPct));
    setText($('#tipMemSub'), memText);
    setText($('#tipUtil'), avg == null ? '—' : String(avg));
    setText($('#tipTasks'), tasksText);
    setText($('#tipUsers'), usersText);
    $('#railStatsMini').setAttribute('aria-label', `整机概览：${summary.join('，')}`);
  }

  /* ---------- tasks ---------- */
  function buildTaskRow(task, detail) {
    const li = document.createElement('li');
    li.className = 'task-row';
    li.dataset.pid = String(task.pid);
    li.innerHTML = `
      <span class="who"><span class="avatar" aria-hidden="true"></span><span class="who-name"></span></span>
      <span class="t-main"><span class="t-name"></span><span class="t-sub"></span></span>
      <span class="t-gpu num"></span>
      <span class="t-mem num"></span>
      <span class="t-eta num"></span>
      <button class="icon-btn" type="button">
        <svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>
      </button>`;
    const btn = li.querySelector('.icon-btn');
    btn.dataset.copyPid = String(task.pid);
    btn.setAttribute('aria-label', `复制 PID ${task.pid} 的完整命令`);
    btn.title = '复制完整命令';
    return li;
  }

  function updateTaskRow(li, task) {
    li.querySelector('.avatar').textContent = (task.user || '?').slice(0, 1).toUpperCase();
    const who = li.querySelector('.who-name');
    setText(who, task.user);
    who.title = task.user || '';
    const name = li.querySelector('.t-name');
    setText(name, task.title);
    name.title = task.title || '';
    setText(li.querySelector('.t-sub'), `#${task.pid} · ${task.sub}`);
    li.querySelector('.t-sub').title = task.cmd;
    setText(li.querySelector('.t-gpu'), `GPU ${task.gpu}`);
    setText(li.querySelector('.t-mem'), memoryAmount(task.memMib));
    setText(li.querySelector('.t-eta'), fmt.dur(task.elapsed));
  }

  function renderTaskList(ol, tasks, detail) {
    const seen = new Set();
    const map = ol._map || (ol._map = new Map());
    ol.querySelector(':scope > .empty')?.remove();
    tasks.forEach((t, i) => {
      // one process using several GPUs is several rows, so a row is identified by pid and GPU
      const key = `${t.pid}:${t.gpu}`;
      let li = map.get(key);
      if (!li) {
        li = buildTaskRow(t, detail);
        li.classList.add('is-new');
        setTimeout(() => li.classList.remove('is-new'), 320);
        map.set(key, li);
      }
      updateTaskRow(li, t);
      if (ol.children[i] !== li) ol.insertBefore(li, ol.children[i] || null);
      seen.add(key);
    });
    for (const [key, li] of map) {
      if (!seen.has(key)) { li.remove(); map.delete(key); }
    }
    if (!tasks.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      const d = state.data;
      empty.textContent = d?.configured === false
        ? '尚未选择服务器，点左下角的钥匙图标登录。'
        : !d?.sampledAt
          ? '正在采样…'
          : state.gpu == null
            ? '这台机器上现在没有任务。'
            : `GPU ${state.gpu} 上现在没有任务。`;
      ol.appendChild(empty);
    }
  }

  function renderTasksOverview(data) {
    const tasks = state.gpu == null ? data.tasks : data.tasks.filter((t) => t.gpu === state.gpu);
    // the counts already sit in the KPI strip; this line only says which filter is narrowing the list
    const meta = $('#taskMeta');
    meta.hidden = state.gpu == null;
    setText(meta, state.gpu == null ? '' : `只看 GPU ${state.gpu}`);
    const foot = $('#taskFoot');
    foot.hidden = !tasks.length;
    setText(foot, tasks.length ? `运行最久 ${fmt.dur(Math.max(...tasks.map((t) => t.elapsed || 0)))}` : '');
    $('.lower').classList.toggle('filtered', state.gpu != null);
    renderTaskList($('#taskList'), tasks, false);
  }

  function renderUsers(data) {
    const list = $('#userList');
    list.textContent = '';
    // each user's figure is the sum of the memory its rows print, so the panel and the task list agree
    const byUser = new Map();
    for (const t of data.tasks) {
      const row = byUser.get(t.user) || { user: t.user, tasks: 0, mem: 0 };
      row.tasks += 1;
      row.mem += fmt.gbTenth(t.memMib || 0);
      byUser.set(t.user, row);
    }
    const users = [...byUser.values()].sort((a, b) => b.mem - a.mem);
    if (!users.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = state.data?.configured === false
        ? '尚未选择服务器。'
        : !state.data?.sampledAt
          ? '正在采样…'
          : '现在没有用户占用 GPU。';
      list.appendChild(empty);
      return;
    }
    const max = users[0].mem || 1;
    for (const u of users) {
      const li = document.createElement('li');
      li.className = 'user-row';
      li.innerHTML = `
        <span class="avatar" aria-hidden="true"></span>
        <span><span class="u-name"></span><span class="u-sub"></span></span>
        <span class="u-val num"></span>
        <span class="u-bar"><span></span></span>`;
      li.querySelector('.avatar').textContent = (u.user || '?').slice(0, 1).toUpperCase();
      const name = li.querySelector('.u-name');
      setText(name, u.user);
      name.title = u.user || '';
      setText(li.querySelector('.u-sub'), `${u.tasks} 个任务`);
      setText(li.querySelector('.u-val'), `${u.mem.toFixed(1)} GB`);
      li.querySelector('.u-bar > span').style.width = `${Math.round((u.mem / max) * 100)}%`;
      list.appendChild(li);
    }
  }

  function renderMachine(data) {
    const g0 = data.gpus[0] || {};
    const rows = [
      ['驱动', g0.driver || '—'],
      ['CUDA', data.cuda || '—'],
      ['MIG', g0.mig === 'Disabled' ? '已禁用' : g0.mig === 'Enabled' ? '已启用' : '—'],
      ['运行时长', data.uptime ? fmt.dur(data.uptime) : '—'],
    ];
    const dl = $('#machineList');
    dl.textContent = '';
    for (const [k, v] of rows) {
      const div = document.createElement('div');
      div.innerHTML = `<dt></dt><dd class="num"></dd>`;
      setText(div.querySelector('dt'), k);
      setText(div.querySelector('dd'), v);
      dl.appendChild(div);
    }
  }

  /* ---------- tasks view ---------- */
  function renderFilterTabs(data) {
    const wrap = $('#filterTabs');
    const counts = new Map();
    for (const t of data.tasks) counts.set(t.gpu, (counts.get(t.gpu) || 0) + 1);
    const opts = [{ gpu: null, label: '全部', n: data.tasks.length }];
    for (const g of data.gpus) opts.push({ gpu: g.index, label: `GPU ${g.index}`, n: counts.get(g.index) || 0 });
    // update in place: rebuilding the buttons on every poll would drop keyboard focus
    while (wrap.children.length > opts.length) wrap.lastElementChild.remove();
    opts.forEach((o, i) => {
      let btn = wrap.children[i];
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.innerHTML = '<span class="tab-label"></span> (<span class="num"></span>)';
        btn.addEventListener('click', () => {
          if (btn._gpu === state.gpu) return;
          state.gpu = btn._gpu;
          live(btn._gpu == null ? '已显示全部 GPU 的任务' : `只看 GPU ${btn._gpu} 的任务`);
          render(state.data);
        });
        wrap.appendChild(btn);
      }
      btn._gpu = o.gpu;
      setText(btn.querySelector('.tab-label'), o.label);
      setText(btn.querySelector('.num'), String(o.n));
      btn.setAttribute('aria-pressed', String(state.gpu === o.gpu));
    });
  }

  function renderTasksView(data) {
    if (data.configured === false) {
      setText($('#tasksFinding'), '尚未选择服务器。');
      setText($('#tasksFoot'), '');
      $('#tasksFoot').hidden = true;
      renderFilterTabs(data);
      renderTaskList($('#taskListFull'), [], true);
      return;
    }
    if (!data.sampledAt) {
      // 首个快照之前 tasks 一定是空数组，不能说成「0 个任务」
      setText($('#tasksFinding'), '正在采样…');
      setText($('#tasksFoot'), '');
      $('#tasksFoot').hidden = true;
      renderFilterTabs(data);
      renderTaskList($('#taskListFull'), [], true);
      return;
    }
    $('#tasksFoot').hidden = false;
    const tasks = state.gpu == null ? data.tasks : data.tasks.filter((t) => t.gpu === state.gpu);
    const used = fmt.gbSum(tasks);
    const gpusUsed = new Set(tasks.map((t) => t.gpu)).size;
    setText($('#tasksFinding'), state.gpu == null
      ? `${data.tasks.length} 个任务 · ${data.users.length} 位用户 · 合计 ${used} GB 显存`
      : `GPU ${state.gpu} 上 ${tasks.length} 个任务 · 合计 ${used} GB 显存`);
    setText($('#tasksFoot'), tasks.length
      ? `共 ${tasks.length} 个任务 · 分布在 ${gpusUsed} 张卡 · 最久 ${fmt.dur(Math.max(...tasks.map((t) => t.elapsed || 0)))}`
      : '共 0 个任务');
    renderFilterTabs(data);
    renderTaskList($('#taskListFull'), tasks, true);
  }

  /* ---------- 我的：当前登录账号的任务 ---------- */
  const mineIdentity = (data) => data.myUser || data.loginUser || null;

  // 同一进程占多张卡时后端会按卡拆成多条，这里按 pid 合回一行
  function mineRows(data, me) {
    const byPid = new Map();
    for (const t of data.tasks) {
      if (t.user !== me) continue;
      const row = byPid.get(t.pid);
      if (!row) {
        byPid.set(t.pid, {
          pid: t.pid, title: t.title, sub: t.sub, cmd: t.cmd,
          elapsed: t.elapsed, memMib: t.memMib, gpus: [t.gpu],
        });
      } else {
        row.memMib += t.memMib;
        if (!row.gpus.includes(t.gpu)) row.gpus.push(t.gpu);
      }
    }
    return [...byPid.values()]
      .map((row) => ({ ...row, gpus: row.gpus.sort((a, b) => a - b) }))
      .sort((a, b) => a.gpus[0] - b.gpus[0] || b.memMib - a.memMib);
  }

  function gpuChip(g, index) {
    if (!g) return `GPU ${index}`;
    const util = g.util == null ? '—' : `${g.util}%`;
    const temp = g.temp == null ? '—' : `${g.temp}°C`;
    return `GPU ${index} · ${util} · ${fmt.gbTenth(g.memUsed || 0)}/${fmt.gbTenth(g.memTotal || 0)} GB · ${temp}`;
  }

  // 微缩折线：无坐标轴、固定 0–100，只画当前选中时段里的利用率
  function sparkPath(values, w, h) {
    if (!values?.length) return '';
    const size = Math.max(1, Math.ceil(values.length / 32));
    const mean = [];
    for (let i = 0; i < values.length; i += size) {
      let sum = 0, seen = 0;
      for (let k = i; k < Math.min(i + size, values.length); k++) {
        const v = values[k];
        if (v != null) { sum += v; seen++; }
      }
      mean.push(seen ? sum / seen : null);
    }
    const x = (i) => 1 + (i / Math.max(1, mean.length - 1)) * (w - 2);
    const y = (v) => h - 2 - (Math.min(100, Math.max(0, v)) / 100) * (h - 4);
    let d = '', pen = false;
    mean.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  }

  function sparkNode(values, w = 44, h = 16) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    node.setAttribute('class', 'mine-spark');
    node.setAttribute('width', String(w));
    node.setAttribute('height', String(h));
    node.setAttribute('viewBox', `0 0 ${w} ${h}`);
    node.setAttribute('aria-hidden', 'true');
    const d = sparkPath(values, w, h);
    if (d) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.5');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      node.appendChild(path);
    }
    return node;
  }

  function buildMineRow() {
    const li = document.createElement('li');
    li.className = 'mine-row';
    li.innerHTML = `
      <span class="t-main"><span class="t-name"></span><span class="t-sub"></span></span>
      <span class="t-mem num"></span>
      <span class="t-eta num"></span>
      <span class="mine-gpus"></span>
      <button class="icon-btn" type="button">
        <svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>
      </button>`;
    return li;
  }

  function updateMineRow(li, row, gpus, history) {
    li.dataset.pid = String(row.pid);
    const name = li.querySelector('.t-name');
    setText(name, row.title);
    name.title = row.title || '';
    const sub = li.querySelector('.t-sub');
    setText(sub, `#${row.pid} · ${row.sub}`);
    sub.title = row.cmd;
    setText(li.querySelector('.t-mem'), memoryAmount(row.memMib));
    setText(li.querySelector('.t-eta'), fmt.dur(row.elapsed));
    const wrap = li.querySelector('.mine-gpus');
    wrap.textContent = '';
    row.gpus.forEach((index) => {
      const pos = gpus.findIndex((g) => g.index === index);
      const chip = document.createElement('span');
      chip.className = 'mine-gpu';
      chip.tabIndex = 0;
      chip.setAttribute('aria-label', `${gpuChip(gpus[pos], index)}，最近利用率走势`);
      chip.dataset.tip = gpuChip(gpus[pos], index);
      chip.appendChild(sparkNode(history?.util?.[pos]));
      wrap.appendChild(chip);
    });
    const btn = li.querySelector('.icon-btn');
    btn.dataset.copyPid = String(row.pid);
    btn.setAttribute('aria-label', `复制 PID ${row.pid} 的完整命令`);
    btn.title = '复制完整命令';
  }

  function renderMineList(rows, emptyText, data) {
    const ol = $('#mineList');
    const gpus = data?.gpus || [];
    const history = data?.history;
    const map = ol._map || (ol._map = new Map());
    ol.querySelector(':scope > .empty')?.remove();
    rows.forEach((row, i) => {
      let li = map.get(row.pid);
      if (!li) {
        li = buildMineRow();
        li.classList.add('is-new');
        setTimeout(() => li.classList.remove('is-new'), 320);
        map.set(row.pid, li);
      }
      updateMineRow(li, row, gpus, history);
      if (ol.children[i] !== li) ol.insertBefore(li, ol.children[i] || null);
    });
    const alive = new Set(rows.map((row) => row.pid));
    for (const [pid, li] of map) {
      if (!alive.has(pid)) { li.remove(); map.delete(pid); }
    }
    if (!rows.length && emptyText) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = emptyText;
      ol.appendChild(empty);
    }
  }

  function gpuMetaText(g) {
    if (!g) return '';
    const util = g.util == null ? '—' : `${g.util}%`;
    const temp = g.temp == null ? '—' : `${g.temp}°C`;
    return `${util} · ${fmt.gbTenth(g.memUsed || 0)}/${fmt.gbTenth(g.memTotal || 0)} GB · ${temp}`;
  }

  // 显卡视图：一张卡一组，任务按卡归位；多卡进程在每张卡下各出现一次，显存按卡分开算
  function renderMineGroups(data, emptyText, me) {
    const host = $('#mineGroups');
    host.textContent = '';
    if (!me) return;
    const groups = new Map();
    for (const t of data.tasks) {
      if (t.user !== me) continue;
      const list = groups.get(t.gpu);
      if (list) list.push(t);
      else groups.set(t.gpu, [t]);
    }
    if (!groups.size) {
      if (emptyText) {
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = emptyText;
        host.appendChild(empty);
      }
      return;
    }
    const gpus = data.gpus || [];
    [...groups.keys()].sort((a, b) => a - b).forEach((index) => {
      const pos = gpus.findIndex((g) => g.index === index);
      const tasks = groups.get(index).slice().sort((a, b) => b.memMib - a.memMib);
      const group = document.createElement('section');
      group.className = 'mine-group';
      const head = document.createElement('header');
      head.className = 'mine-group-head';
      const name = document.createElement('h3');
      name.textContent = `GPU ${index}`;
      name.title = gpus[pos]?.name || '';
      const meta = document.createElement('span');
      meta.className = 'mine-group-meta num';
      meta.textContent = gpuMetaText(gpus[pos]);
      head.append(name, sparkNode(data.history?.util?.[pos], 90, 20), meta);
      const list = document.createElement('ol');
      list.className = 'task-list detail mine-tasks';
      tasks.forEach((t) => {
        const li = document.createElement('li');
        li.className = 'mine-task';
        li.innerHTML = `
          <span class="t-main"><span class="t-name"></span><span class="t-sub"></span></span>
          <span class="t-mem num"></span>
          <span class="t-eta num"></span>
          <button class="icon-btn" type="button">
            <svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>
          </button>`;
        const title = li.querySelector('.t-name');
        setText(title, t.title);
        title.title = t.title || '';
        const sub = li.querySelector('.t-sub');
        setText(sub, `#${t.pid} · ${t.sub}`);
        sub.title = t.cmd;
        setText(li.querySelector('.t-mem'), memoryAmount(t.memMib));
        setText(li.querySelector('.t-eta'), fmt.dur(t.elapsed));
        const btn = li.querySelector('.icon-btn');
        btn.dataset.copyPid = String(t.pid);
        btn.setAttribute('aria-label', `复制 PID ${t.pid} 的完整命令`);
        btn.title = '复制完整命令';
        list.appendChild(li);
      });
      group.append(head, list);
      host.appendChild(group);
    });
  }

  function renderMine(data) {
    const me = mineIdentity(data);
    const taskMode = state.mineView !== 'gpus';
    const rows = data.configured !== false && data.sampledAt && me ? mineRows(data, me) : [];
    const cards = new Set(rows.flatMap((row) => row.gpus)).size;
    setText($('#mineFinding'), me ? `我的任务 · ${me}` : '我的任务');
    setText($('#mineTasksCount'), String(rows.length));
    setText($('#mineGpusCount'), String(cards));
    $$('#mineTabs [data-mine-view]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.mineView === state.mineView));
    });
    $('#mineHead').hidden = !taskMode;
    $('#mineList').hidden = !taskMode;
    $('#mineGroups').hidden = taskMode;
    $('#mineSetup').hidden = !(data.configured !== false && data.sampledAt && !me);
    const emptyText = data.configured === false
      ? '尚未选择服务器，点左下角的钥匙图标登录。'
      : !data.sampledAt
        ? '正在采样…'
        : !me
          ? ''
          : rows.length ? '' : `当前没有 ${me} 的任务。`;
    if (taskMode) renderMineList(rows, emptyText, data);
    else renderMineGroups(data, emptyText, me);
    $('#mineFoot').hidden = !me || data.configured === false || !data.sampledAt;
    setText($('#mineFoot'), rows.length
      ? `共 ${rows.length} 个任务 · 分布在 ${cards} 张卡 · 合计 ${fmt.gbSum(rows)} GB 显存 · 最久 ${fmt.dur(Math.max(...rows.map((row) => row.elapsed || 0)))}`
      : '共 0 个任务');
  }

  function hostLabel() {
    return state.data?.host || state.data?.target || '服务器';
  }

  function syncTitle() {
    const label = state.data?.host || state.data?.target;
    const title = document.documentElement.dataset.settings === 'open'
      ? '设置 · GPU Monitor'
      : state.route === 'tasks' ? '任务 · GPU 监控' : state.route === 'mine' ? '我的 · GPU 监控' : label ? `GPU 监控 · ${label}` : 'GPU 监控';
    document.title = title;
    setText($('#windowTitle'), title);
  }

  function syncNotifyButton(n) {
    const watch = n?.watch;
    const btn = $('#notifyBtn');
    $('#notifyDot').hidden = !watch;
    document.body.dataset.watch = watch ? 'on' : 'off';
    $('#notifyIcon').setAttribute('href', watch ? '#i-radar' : '#i-bell');
    $('#notifyNavIcon').setAttribute('href', watch ? '#i-radar' : '#i-bell');
    setText($('#notifyLabel'), watch ? '蹲守中' : '通知');
    const watchBtn = $('#notifyWatch');
    if (watchBtn.getAttribute('aria-busy') !== 'true') {
      setText($('#notifyWatchLabel'), watch ? '取消蹲守' : '开始蹲守');
    }
    watchBtn.setAttribute('aria-pressed', String(Boolean(watch)));
    const label = watch
      ? `蹲守中：${watch.cards} 块 GPU，每块 ≥${watch.minFreeGb} GB`
      : '通知设置';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function syncAgentStatus(agent) {
    const dot = $('#agentRailDot');
    const navDot = $('#agentNavDot');
    const enabled = Boolean(agent?.enabled);
    const healthy = Boolean(agent?.healthy);
    const failed = Boolean(agent?.error) && !healthy;
    if (dot) {
      dot.hidden = !enabled;
      if (enabled && failed) dot.dataset.state = 'error';
      else if (enabled && healthy) dot.dataset.state = 'running';
      else dot.removeAttribute('data-state');
    }
    if (navDot) {
      if (enabled && failed) navDot.dataset.state = 'error';
      else if (enabled && healthy) navDot.dataset.state = 'running';
      else navDot.removeAttribute('data-state');
    }
  }

  /* ---------- stamp / notice ---------- */
  function renderStamp() {
    const d = state.data;
    const unconfigured = d?.configured === false;
    const starting = Boolean(d) && !unconfigured && !d.sampledAt && (d.error === '正在采样…' || !d.error);
    const stale = Boolean(d?.sampledAt) && state.failed;
    const text = unconfigured
      ? '未连接'
      : state.paused
        ? d?.sampledAt ? `已暂停 · 数据停在 ${fmt.clock(d.sampledAt)}` : '已暂停'
        : stale
          ? `连接中断 · 数据停在 ${fmt.clock(d.sampledAt)}`
          : !d?.sampledAt
            ? state.failed ? '连接中断' : '正在采样…'
            : `更新于 ${fmt.clock(d.sampledAt)}`;
    setText($('#stamp'), text);
    setText($('#stamp2'), text);
    setText($('#stamp3'), text);
    document.body.classList.toggle('paused', state.paused);
    document.body.dataset.state = unconfigured
      ? 'unconfigured'
      : state.failed
        ? 'stale'
        : starting ? 'sampling' : d?.sampledAt ? 'live' : 'idle';
  }

  function showNotice() {
    const n = $('#notice');
    n.hidden = false;
    const d = state.data;
    setText($('#noticeText'), d?.sampledAt
      ? `无法连接 ${hostLabel()}：${d.error || '连接中断'} · 显示 ${fmt.clock(d.sampledAt)} 的旧数据，正在重试…`
      : `无法连接 ${hostLabel()}：${d?.error || '连接中断'} · 正在重试…`);
  }

  /* ---------- render ---------- */
  function render(data, refreshCharts = false) {
    ensureCards(data.gpus);
    renderStamp();
    syncTitle();
    syncNotifyButton(data.notify);
    syncAgentStatus(data.agent);
    syncAgentPanelLive(data.agent);
    const overview = state.route === 'overview';
    if (overview) {
      setText($('#scope'), data.configured === false
        ? '未选择服务器'
        : data.host
          ? `${data.host} · ${data.gpus.length} × ${(data.gpus[0]?.name || 'GPU')}`
          : `正在采样 ${data.target || '服务器'}…`);
      setText($('#rack-h'), data.gpus.length ? `${data.gpus.length} 张卡` : '显卡');
    }
    data.gpus.forEach((g) => {
      const card = state.cards.get(g.index);
      if (card) updateCard(card, g);
    });
    renderKpis(data);
    renderTasksOverview(data);
    renderUsers(data);
    renderMachine(data);
    renderTasksView(data);
    renderMine(data);
    drawSparks(data, refreshCharts);
    if (!gpuDetail.hidden && (refreshCharts || !detailCharts.some((el) => el._hovered))) drawDetail();
  }

  /* ---------- polling ---------- */
  let timer = null;
  let prompted = false;
  let latestRequest = 0;
  let loopBusy = false;
  async function fetchState(historyOnly = false) {
    const request = ++latestRequest;
    const range = state.range;
    const liveSnapshot = !historyOnly && queryStatus !== 'loading';
    const wasPaused = state.paused;
    const pausedAt = historyOnly ? state.data?.sampledAt : null;
    const query = Array.isArray(range) ? { from: range[0], to: range[1] }
      : pausedAt ? { from: pausedAt - range * MINUTE, to: pausedAt }
      : { minutes: range };
    try {
      const res = await fetch(`/api/state?${new URLSearchParams(query)}`, { cache: 'no-store' });
      if (!res.ok && res.status !== 503) throw new Error(String(res.status));
      const data = await res.json();
      if (request !== latestRequest) return;
      // A live reply that left before the user paused must not advance the frozen snapshot.
      if (liveSnapshot && !wasPaused && state.paused) return;
      const refreshCharts = Boolean(queryStatus);
      if (historyOnly && state.paused && state.data) {
        if (data.target !== state.data.target) throw new Error('监控目标已变更');
        state.data.history = data.history;
        render(state.data, refreshCharts);
        if (refreshCharts) finishRangeQuery();
        return;
      }
      state.data = data;
      if (Number.isFinite(data.pollMs) && data.pollMs > 0) state.pollMs = data.pollMs;
      const starting = data.error === '正在采样…';
      state.failed = !!data.error && !starting;
      if (starting) $('#notice').hidden = true;
      else if (!data.error) $('#notice').hidden = true;
      else showNotice();
      render(data, refreshCharts);
      if (refreshCharts) finishRangeQuery();
      // The shared agent config can change from another client while this panel
      // is open; refresh the summary without reloading the form.
      if (!$('#panel-notify').hidden) syncNotifyStatus();
      if (data.configured === false && !prompted) {
        prompted = true;
        if (!settingsDialog.open) openSettings('ssh');
      }
    } catch {
      if (request !== latestRequest) return;
      if (queryStatus) {
        setRangeQuery('error');
        return;
      }
      state.failed = true;
      showNotice();
      renderStamp();
    }
  }

  async function loop() {
    if (loopBusy) return;
    loopBusy = true;
    try {
      if (!state.paused && queryStatus !== 'loading') await fetchState();
    } finally {
      loopBusy = false;
      timer = setTimeout(loop, state.pollMs);
    }
  }

  function restartPolling() {
    if (state.paused) return;
    clearTimeout(timer);
    void loop();
  }

  const customRange = $('#customRange');
  const rangeForm = $('#rangeForm');
  const rangeFrom = $('#rangeFrom');
  const rangeTo = $('#rangeTo');
  const rangeError = $('#rangeError');
  const rangeTrigger = $('#rangeTrigger');
  const detailRangeTrigger = $('#gpuDetailRangeTrigger');
  const rangeControls = $$('.history-range');
  const rangeLabels = $$('.range-label');
  const rangeQueryStatuses = $$('.range-query-status');
  const rangeQueryError = $('#rangeQueryError');
  const historyCharts = $$('#gpuGrid, #view-gpu .detail-block');
  const presets = $$('[data-range]');

  function setRangeQuery(status) {
    queryStatus = status;
    rangeControls.forEach((el) => {
      if (status) el.dataset.query = status;
      else delete el.dataset.query;
    });
    const busy = status === 'loading';
    historyCharts.forEach((el) => el.setAttribute('aria-busy', String(busy)));
    rangeQueryError.hidden = status !== 'error';
    const message = busy ? '查询中…' : status === 'error' ? '查询失败' : '';
    rangeQueryStatuses.forEach((el) => setText(el, message));
    if (message) live(busy ? '正在查询所选时间范围' : '时间范围查询失败，仍显示上次的图表');
  }

  function finishRangeQuery() {
    setRangeQuery(null);
    live('所选时间范围已加载');
  }

  function localMinute(time) {
    const date = new Date(time);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${fmt.hhmm(time)}`;
  }

  function showRangeForm(show) {
    rangeForm.hidden = !show;
    customRange.setAttribute('aria-expanded', String(show));
    rangeError.hidden = true;
    rangeFrom.removeAttribute('aria-invalid');
    rangeTo.removeAttribute('aria-invalid');
    if (!show) return;
    const now = Date.now();
    const first = Math.ceil((now - DAY) / MINUTE) * MINUTE;
    const last = Math.floor(now / MINUTE) * MINUTE;
    rangeFrom.min = rangeTo.min = localMinute(first);
    rangeFrom.max = rangeTo.max = localMinute(last);
    const [from, to] = Array.isArray(state.range) ? state.range : [Math.max(first, last - state.range * MINUTE), last];
    rangeFrom.value = localMinute(from);
    rangeTo.value = localMinute(to);
  }

  function setRange(btn, range) {
    presets.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    // 自定义不是预设按钮，漏掉会同时高亮两项
    customRange.setAttribute('aria-pressed', String(btn === customRange));
    const label = Array.isArray(range)
      ? `自定义 · ${fmt.dur((range[1] - range[0]) / 1000)}`
      : `最近 ${btn.textContent}`;
    rangeLabels.forEach((el) => setText(el, label));
    rangePopover.hidePopover();
    (gpuDetail.hidden ? rangeTrigger : detailRangeTrigger).focus();
    if (range === state.range && state.data?.history && !queryStatus) return;
    state.range = range;
    setRangeQuery('loading');
    fetchState(state.paused);
  }

  rangePopover.addEventListener('beforetoggle', (event) => {
    const open = event.newState === 'open';
    [rangeTrigger, detailRangeTrigger].forEach((b) => b.setAttribute('aria-expanded', String(open)));
    if (open) showRangeForm(Array.isArray(state.range));
  });

  // light dismiss / Esc 关闭时把焦点还给当前可见的触发器
  rangePopover.addEventListener('toggle', (event) => {
    if (event.newState === 'closed' || document.activeElement !== document.body) return;
    (gpuDetail.hidden ? rangeTrigger : detailRangeTrigger).focus({ preventScroll: true });
  });

  customRange.addEventListener('click', () => {
    showRangeForm(rangeForm.hidden);
    if (!rangeForm.hidden) rangeFrom.focus();
  });

  rangeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const from = new Date(rangeFrom.value).getTime();
    const to = new Date(rangeTo.value).getTime();
    const now = Date.now();
    const badFrom = !Number.isFinite(from) || !(from < to) || from < now - DAY;
    const badTo = !Number.isFinite(to) || !(from < to) || to > now;
    if (badFrom || badTo) {
      rangeFrom.setAttribute('aria-invalid', String(badFrom));
      rangeTo.setAttribute('aria-invalid', String(badTo));
      setText(rangeError, '请选择最近 24 小时内的时段，结束时间须晚于开始时间。');
      rangeError.hidden = false;
      (badFrom ? rangeFrom : rangeTo).focus();
      return;
    }
    setText(rangeError, '');
    rangeError.hidden = true;
    setRange(customRange, [from, to]);
  });

  [rangeFrom, rangeTo].forEach((el) => el.addEventListener('input', () => {
    el.removeAttribute('aria-invalid');
    rangeError.hidden = true;
  }));

  function applyRoute() {
    closeDetail(false);
    state.route = location.hash.startsWith('#/mine') ? 'mine' : location.hash.startsWith('#/tasks') ? 'tasks' : 'overview';
    const tv = $('#view-tasks');
    const notice = $('#notice');
    overviewView.hidden = state.route !== 'overview';
    tv.hidden = state.route !== 'tasks';
    $('#view-mine').hidden = state.route !== 'mine';
    // the active view's h1 is first in DOM order, so headline probes and screen readers meet it first
    notice.after(state.route === 'tasks' ? tv : state.route === 'mine' ? $('#view-mine') : overviewView);
    $$('[data-nav]').forEach((a) => {
      const on = a.dataset.nav === state.route;
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    syncTitle();
    if (state.data) render(state.data);
    window.scrollTo(0, 0);
  }

  /* ---------- theme ---------- */
  const THEME_KEY = 'gpu-theme';

  function storedTheme() {
    try {
      const v = localStorage.getItem(THEME_KEY);
      return v === 'system' || v === 'light' || v === 'dark' ? v : null;
    } catch {
      return null;
    }
  }

  function themePreference() {
    return storedTheme() || 'system';
  }

  function systemTheme() {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function syncThemeControls() {
    const pref = themePreference();
    $$('#themeOptions [data-theme-choice]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.themeChoice === pref));
    });
  }

  function applyTheme(pref) {
    const choice = pref === 'light' || pref === 'dark' ? pref : 'system';
    const theme = choice === 'system' ? systemTheme() : choice;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.themePref = choice;
    try { localStorage.setItem(THEME_KEY, choice); } catch {}
    syncThemeControls();
    syncTitleBar();
    // the charts bake their stroke colours at draw time, so a theme flip needs a redraw
    if (state.data) drawSparks(state.data);
    if (!gpuDetail.hidden) drawDetail();
  }

  // Windows 的自定义标题栏由系统覆盖层绘制，换主题后必须同步底色与符号色
  function syncTitleBar() {
    if (document.documentElement.dataset.window !== 'win' || !window.desktop?.titleBarColor) return;
    const style = getComputedStyle(document.documentElement);
    window.desktop.titleBarColor(
      style.getPropertyValue('--ground').trim(),
      style.getPropertyValue('--muted').trim(),
    );
  }

  /* ---------- 侧栏 ---------- */
  const railToggle = $('#railToggle');
  const settingsRailToggle = $('#settingsRailToggle');
  const railCheckbox = $('#setRailCollapsed');
  const RAIL_KEY = 'gpu-rail';

  function syncRail(collapsed) {
    document.documentElement.dataset.rail = collapsed ? 'collapsed' : 'expanded';
    const label = collapsed ? '展开侧栏' : '收起侧栏';
    railToggle.setAttribute('aria-expanded', String(!collapsed));
    railToggle.setAttribute('aria-label', label);
    railToggle.title = label;
    if (settingsRailToggle) {
      settingsRailToggle.setAttribute('aria-expanded', String(!collapsed));
      settingsRailToggle.setAttribute('aria-label', label);
      settingsRailToggle.title = label;
    }
    if (railCheckbox) railCheckbox.checked = collapsed;
    // 展开时标签可见，不再弹重复 tooltip；收起后图标只剩形状，才补上名称
    const back = document.getElementById('settingsBack');
    if (back) back.title = collapsed ? '返回监控' : '';
    $$('#settingsNav .settings-nav-item').forEach((btn) => {
      btn.title = collapsed ? btn.textContent.trim() : '';
    });
  }

  function saveRail(collapsed) {
    syncRail(collapsed);
    try { localStorage.setItem(RAIL_KEY, collapsed ? 'collapsed' : 'expanded'); } catch {}
    if (settingsDialog?.open) showSaved();
  }

  syncRail(document.documentElement.dataset.rail === 'collapsed');
  railToggle.addEventListener('click', () => {
    const collapsed = document.documentElement.dataset.rail !== 'collapsed';
    saveRail(collapsed);
    live(collapsed ? '已收起侧栏' : '已展开侧栏');
  });
  settingsRailToggle?.addEventListener('click', () => {
    const collapsed = document.documentElement.dataset.rail !== 'collapsed';
    saveRail(collapsed);
    live(collapsed ? '已收起侧栏' : '已展开侧栏');
  });
  railCheckbox?.addEventListener('change', () => {
    saveRail(railCheckbox.checked);
    live(railCheckbox.checked ? '已收起侧栏' : '已展开侧栏');
  });

  /* ---------- 设置 ---------- */
  const SETTINGS_KEY = 'gpu-settings-section';
  const SETTINGS_SECTIONS = ['general', 'appearance', 'ssh', 'agent', 'notify', 'update'];
  const settingsDialog = $('#settingsDialog');
  const settingsContent = $('#settingsContent');
  const settingsNav = $('#settingsNav');
  const settingsNavItems = $$('.settings-nav-item');
  const settingsPanels = $$('#settingsContent .settings-panel');
  const settingsBack = $('#settingsBack');
  const setPoll = $('#setPoll');
  const pollNote = $('#pollNote');
  const setMyUser = $('#setMyUser');
  const setAutostart = $('#setAutostart');
  const setCloseBehavior = $('#setCloseBehavior');
  const generalNote = $('#generalNote');
  const generalError = $('#generalError');
  const generalReset = $('#generalReset');
  const appearanceReset = $('#appearanceReset');
  const themeOptions = $$('#themeOptions [data-theme-choice]');
  const updateVersion = $('#updateVersion');
  const updateBadge = $('#updateBadge');
  const updatePlatform = $('#updatePlatform');
  const setAutoUpdate = $('#setAutoUpdate');
  const updateCheck = $('#updateCheck');
  const updateNote = $('#updateNote');
  const updateError = $('#updateError');
  const settingsSaved = $('#settingsSaved');
  let settingsOpener = null;
  let appInfo = null;
  let currentPollMs = 2000;
  let currentMyUser = '';
  let savedStampTimer = null;

  function hideSaved() {
    clearTimeout(savedStampTimer);
    savedStampTimer = null;
    settingsSaved.hidden = true;
  }

  function showSaved() {
    if (!settingsDialog.open) return;
    settingsSaved.textContent = '已保存';
    settingsSaved.hidden = false;
    clearTimeout(savedStampTimer);
    savedStampTimer = setTimeout(() => {
      savedStampTimer = null;
      settingsSaved.hidden = true;
    }, 1600);
  }

  function storedSettingsSection() {
    try {
      const saved = localStorage.getItem(SETTINGS_KEY);
      return SETTINGS_SECTIONS.includes(saved) ? saved : 'general';
    } catch {
      return 'general';
    }
  }

  function showGeneralError(msg) {
    generalError.textContent = msg;
    generalError.hidden = false;
  }

  function showUpdateError(msg) {
    updateError.textContent = msg;
    updateError.hidden = false;
  }

  function platformName() {
    if (appInfo?.platform === 'darwin') return 'macOS';
    if (appInfo?.platform === 'win32') return 'Windows';
    return appInfo?.platform || '桌面版';
  }

  function archName() {
    if (appInfo?.arch === 'arm64') return 'Apple Silicon';
    if (appInfo?.arch === 'x64') return 'x64';
    return appInfo?.arch || '';
  }

  function syncSystemControls() {
    const packaged = Boolean(appInfo?.packaged);
    setAutostart.disabled = !packaged;
    setCloseBehavior.disabled = !packaged;
    setAutostart.checked = Boolean(appInfo?.autoStart);
    setCloseBehavior.value = appInfo?.closeToTray === false ? 'quit' : 'tray';
    generalNote.hidden = packaged;
    if (!window.desktop) generalNote.textContent = '这些系统级设置只在桌面应用中可用。';
  }

  function syncUpdateUI() {
    if (!appInfo) return;
    updateVersion.textContent = appInfo.version ? `v${appInfo.version}` : 'v—';
    updateBadge.hidden = Boolean(appInfo.packaged);
    const platform = [platformName(), archName()].filter(Boolean).join(' · ');
    updatePlatform.textContent = platform;
    const can = Boolean(appInfo.packaged && appInfo.canCheckUpdates);
    updateCheck.disabled = !can;
    setAutoUpdate.disabled = !can;
    setAutoUpdate.checked = appInfo.autoCheckUpdates !== false;
    if (!appInfo.packaged) {
      updateNote.textContent = '开发版不检查更新；打包后可用。';
    } else if (!appInfo.canCheckUpdates) {
      updateNote.textContent = '当前构建没有配置更新源，无法检查更新。';
    } else {
      updateNote.textContent = '';
    }
  }

  async function loadAppInfo() {
    try {
      appInfo = window.desktop?.appInfo
        ? await window.desktop.appInfo()
        : {
            version: null, platform: null, arch: null, packaged: false,
            canCheckUpdates: false, autoCheckUpdates: true, closeToTray: true, autoStart: false,
          };
    } catch {
      appInfo = {
        version: null, platform: null, arch: null, packaged: false,
        canCheckUpdates: false, autoCheckUpdates: true, closeToTray: true, autoStart: false,
      };
    }
    syncSystemControls();
    syncUpdateUI();
  }

  async function loadPollSettings() {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `读取设置失败（${res.status}）`);
      if (![1000, 2000, 5000].includes(body.pollMs)) throw new Error('服务端返回了未知的刷新频率');
      currentPollMs = body.pollMs;
      state.pollMs = body.pollMs;
      setPoll.value = String(currentPollMs);
      setText(pollNote, `当前生效：${currentPollMs / 1000} 秒`);
      currentMyUser = typeof body.myUser === 'string' ? body.myUser : '';
      setMyUser.value = currentMyUser;
      generalError.hidden = true;
    } catch (err) {
      showGeneralError(String(err.message || err));
    }
  }

  async function savePoll(ms, { confirmCost = true } = {}) {
    if (ms === 1000 && currentPollMs !== 1000 && confirmCost) {
      const ok = confirm('1 秒刷新更实时，但 SSH 与采样开销会更高。确定切换吗？');
      if (!ok) {
        setPoll.value = String(currentPollMs);
        return false;
      }
    }
    setPoll.disabled = true;
    generalError.hidden = true;
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pollMs: ms }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `保存失败（${res.status}）`);
      currentPollMs = body.pollMs;
      state.pollMs = body.pollMs;
      setPoll.value = String(currentPollMs);
      setText(pollNote, `当前生效：${currentPollMs / 1000} 秒`);
      restartPolling();
      live(`刷新频率已改为 ${currentPollMs / 1000} 秒`);
      showSaved();
      return true;
    } catch (err) {
      setPoll.value = String(currentPollMs);
      showGeneralError(String(err.message || err));
      return false;
    } finally {
      setPoll.disabled = false;
    }
  }

  async function saveMyUser() {
    const value = setMyUser.value.trim();
    setMyUser.disabled = true;
    generalError.hidden = true;
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ myUser: value }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `保存失败（${res.status}）`);
      currentMyUser = typeof body.myUser === 'string' ? body.myUser : '';
      setMyUser.value = currentMyUser;
      if (state.data) {
        state.data.myUser = currentMyUser;
        render(state.data);
      }
      live(currentMyUser ? `「我的」页按 ${currentMyUser} 筛选任务` : '「我的」页改用 SSH 登录名');
      showSaved();
    } catch (err) {
      setMyUser.value = currentMyUser;
      showGeneralError(String(err.message || err));
    } finally {
      setMyUser.disabled = false;
    }
  }

  async function changeAutoStart(enabled) {
    setAutostart.disabled = true;
    generalError.hidden = true;
    try {
      const result = await window.desktop.setAutoStart(enabled);
      if (!result.ok) throw new Error(result.reason === 'packaged-only' ? '打包版才能修改开机自启' : '保存失败');
      appInfo.autoStart = Boolean(result.autoStart);
      setAutostart.checked = appInfo.autoStart;
      live(appInfo.autoStart ? '已开启开机自启' : '已关闭开机自启');
      showSaved();
    } catch (err) {
      setAutostart.checked = !enabled;
      showGeneralError(String(err.message || err));
    } finally {
      setAutostart.disabled = !appInfo?.packaged;
    }
  }

  async function changeCloseBehavior(value) {
    setCloseBehavior.disabled = true;
    generalError.hidden = true;
    try {
      const result = await window.desktop.setPref('closeToTray', value === 'tray');
      appInfo.closeToTray = result.closeToTray;
      setCloseBehavior.value = result.closeToTray ? 'tray' : 'quit';
      live(result.closeToTray ? '关闭窗口后会隐藏到托盘' : '关闭窗口会退出应用');
      showSaved();
    } catch (err) {
      setCloseBehavior.value = appInfo?.closeToTray === false ? 'quit' : 'tray';
      showGeneralError(String(err.message || err));
    } finally {
      setCloseBehavior.disabled = !appInfo?.packaged;
    }
  }

  setPoll.addEventListener('change', () => { void savePoll(Number(setPoll.value)); });
  setMyUser.addEventListener('change', () => { void saveMyUser(); });
  setAutostart.addEventListener('change', () => { void changeAutoStart(setAutostart.checked); });
  setCloseBehavior.addEventListener('change', () => { void changeCloseBehavior(setCloseBehavior.value); });

  generalReset.addEventListener('click', async () => {
    generalReset.disabled = true;
    generalError.hidden = true;
    try {
      await savePoll(2000, { confirmCost: false });
      if (setMyUser.value) {
        setMyUser.value = '';
        await saveMyUser();
      }
      if (appInfo?.packaged) {
        setAutostart.checked = false;
        await changeAutoStart(false);
        setCloseBehavior.value = 'tray';
        await changeCloseBehavior('tray');
      } else {
        setAutostart.checked = false;
        setCloseBehavior.value = 'tray';
      }
      live('通用设置已恢复默认');
    } finally {
      generalReset.disabled = false;
    }
  });

  themeOptions.forEach((b) => b.addEventListener('click', () => {
    applyTheme(b.dataset.themeChoice);
    live(b.dataset.themeChoice === 'system'
      ? '主题已跟随系统'
      : b.dataset.themeChoice === 'light' ? '已切换到浅色模式' : '已切换到深色模式');
    showSaved();
  }));

  appearanceReset.addEventListener('click', () => {
    applyTheme('system');
    saveRail(false);
    live('外观设置已恢复默认');
    showSaved();
  });

  setAutoUpdate.addEventListener('change', async () => {
    const enabled = setAutoUpdate.checked;
    setAutoUpdate.disabled = true;
    updateError.hidden = true;
    try {
      const result = await window.desktop.setPref('autoCheckUpdates', enabled);
      appInfo.autoCheckUpdates = result.autoCheckUpdates;
      setAutoUpdate.checked = appInfo.autoCheckUpdates;
      live(appInfo.autoCheckUpdates ? '启动时会自动检查更新' : '启动时不再自动检查更新');
      showSaved();
    } catch (err) {
      setAutoUpdate.checked = !enabled;
      showUpdateError(String(err.message || err));
    } finally {
      syncUpdateUI();
    }
  });

  updateCheck.addEventListener('click', async () => {
    updateCheck.disabled = true;
    updateCheck.textContent = '检查中…';
    updateError.hidden = true;
    try {
      const result = await window.desktop.checkForUpdates();
      if (!result.ok) throw new Error(result.reason === 'unsupported' ? '当前构建不支持检查更新' : '无法检查更新');
      live('正在检查更新');
    } catch (err) {
      showUpdateError(String(err.message || err));
    } finally {
      updateCheck.textContent = '检查更新';
      syncUpdateUI();
    }
  });

  function selectSection(name, { focus = true } = {}) {
    if (!SETTINGS_SECTIONS.includes(name)) name = 'general';
    hideSaved();
    try { localStorage.setItem(SETTINGS_KEY, name); } catch {}
    settingsNavItems.forEach((b) => {
      const current = b.dataset.section === name;
      if (current) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    settingsPanels.forEach((panel) => { panel.hidden = panel.dataset.panel !== name; });
    const activeHead = settingsPanels.find((panel) => panel.dataset.panel === name)
      ?.querySelector('.settings-section-head');
    if (activeHead) activeHead.appendChild(settingsSaved);
    settingsContent.scrollTop = 0;
    if (name === 'ssh') primeConnect();
    if (name === 'agent') void loadAgentPanel();
    if (name === 'notify') void ensureNotify();
    if (name === 'update') {
      syncUpdateUI();
      void loadAppInfo();
    }
    if (focus) settingsNavItems.find((b) => b.dataset.section === name)?.focus();
  }

  function openSettings(section) {
    if (settingsDialog.open) {
      if (section) selectSection(section);
      return;
    }
    settingsOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const next = SETTINGS_SECTIONS.includes(section) ? section : storedSettingsSection();
    document.documentElement.dataset.settings = 'open';
    settingsDialog.showModal();
    syncTitle();
    selectSection(next, { focus: false });
    void loadPollSettings();
    void loadAppInfo();
    const target = settingsNavItems.find((b) => b.dataset.section === next);
    requestAnimationFrame(() => target?.focus());
  }

  function closeSettings() {
    if (settingsDialog.open) settingsDialog.close();
  }

  settingsBack.addEventListener('click', closeSettings);
  settingsNavItems.forEach((b) => b.addEventListener('click', () => selectSection(b.dataset.section)));
  settingsNav.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const index = settingsNavItems.indexOf(document.activeElement);
    if (index < 0) return;
    const offset = e.key === 'ArrowDown' ? 1 : -1;
    const next = settingsNavItems[(index + offset + settingsNavItems.length) % settingsNavItems.length];
    selectSection(next.dataset.section);
  });

  settingsDialog.addEventListener('close', () => {
    document.documentElement.dataset.settings = '';
    syncTitle();
    passInput.value = '';
    connectPrimed = false;
    hideSaved();
    if (notifyLoaded) void saveNotify(false).catch(() => {});
    notifyLoaded = false;
    const opener = settingsOpener;
    settingsOpener = null;
    if (opener?.isConnected) opener.focus();
  });

  $('#settingsBtn').addEventListener('click', () => openSettings());

  /* ---------- SSH 连接 ---------- */
  const connectForm = $('#connectForm');
  const connectError = $('#connectError');
  const trustRow = $('#trustRow');
  const trustFp = $('#trustFp');
  const connectSubmit = $('#connectSubmit');
  const connectClear = $('#connectClear');
  const passInput = $('#cPass');
  const aliasSelect = $('#cAlias');
  const keyFields = $('#keyFields');
  const passFields = $('#passFields');
  let connectMode = 'key';
  let connectPrimed = false;
  let hostsLoaded = false;
  let hostsLoading = false;
  let preferredAlias = '';

  function addAliasOption(alias, isDefault) {
    const opt = document.createElement('option');
    opt.value = alias;
    opt.textContent = isDefault ? `${alias}（默认）` : alias;
    aliasSelect.appendChild(opt);
  }

  function selectAlias(alias) {
    if (!alias) return;
    if (![...aliasSelect.options].some((o) => o.value === alias)) addAliasOption(alias);
    aliasSelect.value = alias;
  }

  function setAliasPlaceholder(text) {
    aliasSelect.textContent = '';
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = text;
    aliasSelect.appendChild(opt);
    aliasSelect.disabled = true;
  }

  async function loadSshHosts() {
    if (hostsLoaded) {
      selectAlias(preferredAlias);
      return;
    }
    if (hostsLoading) return;
    hostsLoading = true;
    try {
      const res = await fetch('/api/ssh-hosts', { cache: 'no-store' });
      if (!res.ok) {
        setAliasPlaceholder(res.status === 404 ? '需要重启监控服务后读取列表' : `读取 ~/.ssh/config 失败（${res.status}）`);
        return;
      }
      const body = await res.json();
      const hosts = body.hosts || [];
      if (!hosts.length) {
        setAliasPlaceholder('~/.ssh/config 里没有可用的 Host');
        return;
      }
      aliasSelect.textContent = '';
      aliasSelect.disabled = false;
      hosts.forEach((h) => addAliasOption(h, h === body.default));
      hostsLoaded = true;
      selectAlias(preferredAlias || hosts[0]);
    } catch {
      setAliasPlaceholder('无法连接本地监控服务');
    } finally {
      hostsLoading = false;
    }
  }

  function setConnectMode(mode) {
    connectMode = mode;
    $$('#sshSection .mode-tabs button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.mode === mode ? 'true' : 'false'));
    keyFields.hidden = mode !== 'key';
    passFields.hidden = mode !== 'password';
    trustRow.hidden = true;
    setText($('#modeNote'), mode === 'key'
      ? '从本机 ~/.ssh/config 里选择主机，密钥、端口、用户名都来自该配置。'
      : '账号密码登录，适合没有配置免密的主机；密码只保存在本机的系统凭据存储中。');
  }

  function primeConnect() {
    if (connectPrimed) return;
    connectPrimed = true;
    const c = state.data?.connection;
    const pwd = c?.mode === 'password' ? c : null;
    $('#cHost').value = pwd?.host || '';
    $('#cPort').value = pwd?.port || 22;
    $('#cUser').value = pwd?.user || '';
    preferredAlias = c?.mode === 'key' ? (c.host || '') : '';
    passInput.value = '';
    connectError.hidden = true;
    trustFp.checked = false;
    connectClear.hidden = !state.data?.saved;
    setText($('#connectStatus'), !c?.host
      ? '尚未登录，选择一台服务器开始监控'
      : pwd
        ? `当前：${pwd.user}@${pwd.host}:${pwd.port}（账号密码）`
        : `当前：${c.host}（SSH 配置，免密）`);
    setConnectMode(pwd ? 'password' : 'key');
    void loadSshHosts();
  }

  function showConnectError(msg) {
    connectError.textContent = msg;
    connectError.hidden = false;
  }

  connectForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const typing = connectMode === 'password';
    const payload = typing
      ? {
          mode: 'password',
          host: $('#cHost').value.trim(),
          port: Number($('#cPort').value || 22),
          user: $('#cUser').value.trim(),
          password: passInput.value,
        }
      : { mode: 'key', host: aliasSelect.value.trim() };
    if (!payload.host) {
      showConnectError(typing ? '请填写主机地址' : '请选择一个 SSH 主机');
      (typing ? $('#cHost') : aliasSelect).focus();
      return;
    }
    if (typing) {
      if (!payload.user) { showConnectError('请填写用户名'); $('#cUser').focus(); return; }
      if (!payload.password) { showConnectError('请填写密码'); passInput.focus(); return; }
      if (trustFp.checked && !trustRow.hidden) payload.trustNewFingerprint = true;
    }
    trustRow.hidden = true;
    connectError.hidden = true;
    connectSubmit.disabled = true;
    connectSubmit.textContent = '连接中…';
    try {
      const res = await fetch('/api/connection', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = body.error || `连接失败（${res.status}）`;
        showConnectError(body.fingerprint ? `${msg}。服务器指纹：${body.fingerprint}` : msg);
        trustRow.hidden = res.status !== 409;
        live('SSH 登录失败');
        return;
      }
      closeSettings();
      passInput.value = '';
      location.hash = '#/';
      await fetchState();
      live(`已连接 ${body.target}`);
    } catch {
      showConnectError('无法连接本地监控服务');
    } finally {
      connectSubmit.disabled = false;
      connectSubmit.textContent = '连接并监控';
    }
  });

  connectClear.addEventListener('click', async () => {
    const current = state.data?.connection;
    const target = current?.mode === 'password'
      ? `${current.user}@${current.host}`
      : current?.host;
    if (!confirm(target ? `清除 ${target} 的登录？` : '清除已保存的登录？')) return;
    let purgeAgent = false;
    if (state.data?.agent?.enabled) {
      purgeAgent = confirm('该服务器还启用了离线监控。\n\n确定：同时移除代理、token 和数据目录。\n取消：只清除登录，agent 会继续在 target 上采样和推送。');
    }
    connectClear.disabled = true;
    try {
      const res = await fetch(`/api/connection${purgeAgent ? '?agent=purge' : ''}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('clear failed');
      passInput.value = '';
      connectClear.hidden = true;
      setText($('#connectStatus'), '尚未登录，选择一台服务器重新连接');
      await fetchState();
      live(purgeAgent ? '已清除登录并移除离线监控' : '已清除登录');
    } catch {
      showConnectError('清除失败，请稍后重试');
    } finally {
      connectClear.disabled = false;
    }
  });

  $$('#sshSection .mode-tabs button').forEach((b) => b.addEventListener('click', () => setConnectMode(b.dataset.mode)));

  /* ---------- 蹲守通知 ---------- */
  const notifyForm = $('#notifyForm');
  const notifyError = $('#notifyError');
  const notifyStatus = $('#notifyStatus');
  const notifyLast = $('#notifyLast');
  const notifyWatchBtn = $('#notifyWatch');
  const notifyWatchIcon = $('#notifyWatchIcon');
  const nSpt = $('#nSpt');
  const nSck = $('#nSck');
  const sptFields = $('#notifySptFields');
  const scFields = $('#notifyScFields');
  const channelTabs = $$('#panel-notify [data-channel]');
  const nCards = $('#nCards');
  const nFree = $('#nFree');
  const nUtil = $('#nUtil');
  const nWindow = $('#nWindow');
  const nTolerance = $('#nTolerance');
  let notifyView = null;
  let notifyChannel = 'spt';
  // 首次 GET 失败时表单里是空值，此时关闭设置不能回写，否则会把已保存的凭据清空
  let notifyLoaded = false;
  let notifyLoading = false;

  function syncNotifyStatus() {
    if (!notifyView) return;
    const agent = state.data?.agent;
    const managed = Boolean(agent?.enabled);
    const channels = managed ? (agent.channels || {}) : notifyView;
    const names = [channels.hasSpt && 'WxPusher', channels.hasServerchan && 'Server酱'].filter(Boolean);
    if (managed) {
      const who = agent.config?.label ? `（${agent.config.label}）` : '';
      setText(notifyStatus, `${names.length ? `已配置 ${names.join(' 和 ')}` : '尚未配置通道'}${who}；配置由这台服务器的离线监控保管，所有客户端共用。`);
    } else if (names.length === 2) setText(notifyStatus, '已配置 WxPusher 和 Server酱，达标时都会推送。');
    else if (names.length === 1) setText(notifyStatus, `已配置 ${names[0]}，达标时推送。`);
    else setText(notifyStatus, '未配置通道：填写任一凭据即可。');
    if (nSpt) {
      nSpt.placeholder = managed && channels.hasSpt && !notifyView.hasSpt
        ? '已保存在服务器，留空则不修改'
        : 'SPT_…';
    }
    if (nSck) {
      nSck.placeholder = managed && channels.hasServerchan && !notifyView.hasServerchan
        ? '已保存在服务器，留空则不修改'
        : 'SCT…';
    }
  }

  function setNotifyChannel(channel) {
    notifyChannel = channel === 'serverchan' ? 'serverchan' : 'spt';
    channelTabs.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.channel === notifyChannel)));
    sptFields.hidden = notifyChannel !== 'spt';
    scFields.hidden = notifyChannel !== 'serverchan';
    syncNotifyStatus();
  }

  function notifyRequest(method, path, body) {
    return fetch(path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
      return data;
    });
  }

  function showNotifyError(msg) {
    notifyError.textContent = msg;
    notifyError.hidden = false;
  }

  function notifyLastText(last) {
    if (!last) return '还没有推送记录。';
    const when = fmt.clock(last.at);
    return last.ok
      ? `上次推送成功 · ${when}${last.error ? ` · ${last.error}` : ''}`
      : `上次推送失败 · ${when} · ${last.error || '未知错误'}`;
  }

  function fillNotify(v) {
    notifyView = v;
    const w = v.watch || v.defaults;
    nSpt.value = v.spt || '';
    nSck.value = v.serverchanKey || '';
    nCards.value = w.cards;
    nFree.value = w.minFreeGb;
    nUtil.value = v.rule.utilIdlePct;
    nWindow.value = v.rule.windowSec;
    nTolerance.value = v.rule.tolerance;
    setNotifyChannel(v.channel || 'spt');
    setText(notifyLast, notifyLastText(v.lastNotify));
    notifyError.hidden = true;
    syncNotifyButton(v);
  }

  async function ensureNotify() {
    if (notifyLoading) return;
    notifyLoading = true;
    notifyError.hidden = true;
    notifyForm.setAttribute('aria-busy', 'true');
    try {
      // Re-read on every visit: another client may have changed the shared config.
      fillNotify(await notifyRequest('GET', '/api/notify'));
      notifyLoaded = true;
    } catch (err) {
      showNotifyError(String(err.message || err));
    } finally {
      notifyForm.removeAttribute('aria-busy');
      notifyLoading = false;
    }
  }

  async function saveNotify(syncFields = true) {
    if (!notifyLoaded) throw new Error('通知设置尚未加载完成');
    const v = await notifyRequest('PUT', '/api/notify', {
      channel: notifyChannel,
      spt: nSpt.value.trim(),
      serverchanKey: nSck.value.trim(),
      defaults: { cards: Number(nCards.value), minFreeGb: Number(nFree.value) },
      rule: { utilIdlePct: Number(nUtil.value), windowSec: Number(nWindow.value), tolerance: Number(nTolerance.value) },
    });
    if (syncFields) {
      fillNotify(v);
    } else {
      notifyView = v;
      syncNotifyStatus();
      syncNotifyButton(v);
      setText(notifyLast, notifyLastText(v.lastNotify));
      notifyError.hidden = true;
    }
    return v;
  }

  function autoSaveNotify() {
    if (!notifyLoaded) return;
    void saveNotify(false).then(() => showSaved()).catch((err) => showNotifyError(String(err.message || err)));
  }

  async function withNotifyBusy(btn, run, busyLabel = null) {
    const busy = Boolean(busyLabel);
    btn.disabled = true;
    if (busy) {
      btn.setAttribute('aria-busy', 'true');
      notifyWatchIcon.setAttribute('href', '#i-spinner');
      setText($('#notifyWatchLabel'), busyLabel);
    }
    notifyError.hidden = true;
    try {
      await run();
    } catch (err) {
      showNotifyError(String(err.message || err));
    } finally {
      btn.disabled = false;
      if (busy) {
        btn.removeAttribute('aria-busy');
        notifyWatchIcon.setAttribute('href', '#i-radar');
        setText($('#notifyWatchLabel'), notifyView?.watch ? '取消蹲守' : '开始蹲守');
      }
    }
  }

  notifyForm.addEventListener('submit', (e) => {
    e.preventDefault();
    autoSaveNotify();
  });

  // No save button: leaving a field stores the current values.
  [nSpt, nSck, nCards, nFree, nUtil, nWindow, nTolerance].forEach((el) => el.addEventListener('change', autoSaveNotify));

  notifyWatchBtn.addEventListener('click', () => {
    const cancelling = Boolean(notifyView?.watch);
    void withNotifyBusy(notifyWatchBtn, async () => {
      if (notifyView?.watch) {
        fillNotify(await notifyRequest('DELETE', '/api/notify/watch'));
        live('已取消蹲守');
      } else {
        const v = await saveNotify();
        if (!v.ready) {
          showNotifyError('先填写任一通道的凭据才能接收通知。');
          return;
        }
        fillNotify(await notifyRequest('POST', '/api/notify/watch', {
          cards: v.defaults.cards,
          minFreeGb: v.defaults.minFreeGb,
        }));
        live('已开始蹲守，余量达标后会推送微信');
      }
      await fetchState();
    }, cancelling ? '正在取消…' : '正在开始…');
  });

  $('#notifyTest').addEventListener('click', () => {
    const btn = $('#notifyTest');
    void withNotifyBusy(btn, async () => {
      const v = await saveNotify();
      if (!v.ready) {
        showNotifyError('先填写任一通道的凭据才能发送测试消息。');
        return;
      }
      const result = await notifyRequest('POST', '/api/notify/test');
      if (!result.ok) {
        showNotifyError(`测试推送失败：${result.error || '未知错误'}`);
        return;
      }
      const note = result.error ? `测试消息已发送，但 ${result.error}` : '测试消息已发送';
      setText(notifyLast, `${note} · ${fmt.clock(Date.now())}`);
      live(note);
    });
  });

  $('#agentBtn').addEventListener('click', () => openSettings('agent'));
  $('#notifyBtn').addEventListener('click', () => openSettings('notify'));
  $('#mineSetupBtn').addEventListener('click', () => {
    openSettings('general');
    requestAnimationFrame(() => $('#setMyUser')?.focus());
  });
  $$('#mineTabs [data-mine-view]').forEach((btn) => btn.addEventListener('click', () => {
    const next = btn.dataset.mineView === 'gpus' ? 'gpus' : 'tasks';
    if (state.mineView === next) return;
    state.mineView = next;
    if (state.data) render(state.data);
    live(next === 'gpus' ? '已切换到显卡视图' : '已切换到任务视图');
  }));
  channelTabs.forEach((b) => b.addEventListener('click', () => {
    setNotifyChannel(b.dataset.channel);
    autoSaveNotify();
  }));
  // A masked credential must not get a new token appended to it.
  nSpt.addEventListener('focus', () => { if (nSpt.value.startsWith('SPT_•')) nSpt.select(); });
  nSck.addEventListener('focus', () => { if (nSck.value.includes('••••')) nSck.select(); });

  /* ---------- 离线监控 ---------- */
  const agentEnable = $('#agentEnable');
  const agentDataDir = $('#agentDataDir');
  const agentDirCandidates = $('#agentDirCandidates');
  const agentStatusText = $('#agentStatusText');
  const agentRefresh = $('#agentRefresh');
  const agentRemove = $('#agentRemove');
  const agentProbe = $('#agentProbe');
  const agentError = $('#agentError');
  const agentLingerNote = $('#agentLingerNote');
  let agentPanel = null;
  let agentLoading = false;
  let agentBusy = false;

  function setAgentBusy(busy) {
    agentBusy = Boolean(busy);
    const track = agentEnable.closest('.switch');
    if (track) track.dataset.busy = agentBusy ? 'true' : 'false';
    agentEnable.setAttribute('aria-busy', agentBusy ? 'true' : 'false');
    agentEnable.disabled = agentBusy || !state.data?.configured;
  }

  async function agentRequest(method, body) {
    const res = await fetch('/api/agent', {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  }

  function showAgentError(message) {
    agentError.textContent = message;
    agentError.hidden = false;
  }

  function agentStatusLine(v) {
    if (!state.data?.configured) return '先连接一台服务器。';
    if (!v.enabled) return '未启用：客户端关闭后不会采样，也不会推送蹲守通知。';
    if (v.error) return `已中断：${v.error}。界面已回退直连采样，蹲守暂停。`;
    if (!v.healthy) return '正在连接 agent…';
    const parts = [`运行中 · v${v.version || '?'}`];
    if (v.health?.last_sample_t) parts.push(`最近采样 ${fmt.clock(v.health.last_sample_t)}`);
    if (v.health?.db_bytes) parts.push(`缓冲 ${(v.health.db_bytes / 1048576).toFixed(1)} MB`);
    if (v.health?.disk_guard) parts.push('磁盘保护中（停止落盘）');
    const labels = {
      armed: '蹲守中',
      qualified: '蹲守达标',
      pushing: '正在推送',
      ended: '本次蹲守已结束',
      blocked_no_channel: '缺少通知通道',
      disarmed: '未蹲守',
    };
    if (v.watch?.state) parts.push(labels[v.watch.state] || v.watch.state);
    if (v.watch?.last_push_t) parts.push(`上次推送 ${fmt.clock(v.watch.last_push_t)}`);
    return parts.join(' · ');
  }

  function fillAgentPanel(v) {
    const previous = agentPanel;
    agentPanel = v;
    const pre = v.preflight || previous?.preflight || {};
    agentEnable.checked = Boolean(v.enabled);
    agentEnable.disabled = agentBusy || !state.data?.configured;
    agentDataDir.disabled = Boolean(v.enabled);
    agentRemove.disabled = !(v.enabled || v.dataDir);
    setText(agentStatusText, agentStatusLine(v));

    agentDirCandidates.textContent = '';
    const candidates = Array.isArray(pre.candidates) ? pre.candidates : [];
    candidates.forEach((candidate) => {
      const option = document.createElement('option');
      option.value = candidate.path === pre.home ? pre.defaultDataDir : candidate.path;
      option.label = `${(candidate.freeKb / 1024 / 1024).toFixed(0)} MB 可用`;
      agentDirCandidates.appendChild(option);
    });
    const fallbackDir = (candidates[0] && (candidates[0].path === pre.home ? pre.defaultDataDir : candidates[0].path)) || '';
    if (!agentDataDir.value) agentDataDir.value = v.dataDir || pre.suggestedDataDir || pre.defaultDataDir || fallbackDir;

    agentError.hidden = true;
    if (pre.error) showAgentError(`探测 target 失败：${pre.error}`);
    if (pre.linger === 'no') {
      agentLingerNote.textContent = '注意：这台机器没有为你的账号开启 linger，注销或重启后 agent 不会自动恢复。';
    } else if (pre.linger === 'yes') {
      agentLingerNote.textContent = 'linger 已开启：注销和重启后 agent 会自动恢复。';
    } else if (pre.linger) {
      agentLingerNote.textContent = `linger 状态：${pre.linger}`;
    } else {
      agentLingerNote.textContent = '';
    }
  }

  function syncAgentPanelLive(agent) {
    if (!agent || !settingsDialog?.open || agentBusy) return;
    const panel = $('#panel-agent');
    if (!panel || panel.hidden) return;
    setText(agentStatusText, agentStatusLine(agent));
    agentEnable.checked = Boolean(agent.enabled);
    agentRemove.disabled = !(agent.enabled || agent.dataDir);
  }

  async function loadAgentPanel() {    if (agentLoading) return;
    agentLoading = true;
    agentError.hidden = true;
    agentEnable.disabled = true;
    setText(agentStatusText, '正在读取…');
    try {
      fillAgentPanel(await agentRequest('GET'));
    } catch (err) {
      setText(agentStatusText, '读取失败');
      showAgentError(String(err.message || err));
    } finally {
      agentLoading = false;
      if (!agentBusy) setAgentBusy(false);
    }
  }

  async function setAgentEnabled(enable) {
    setAgentBusy(true);
    agentError.hidden = true;
    setText(agentStatusText, enable ? '正在启用离线监控…' : '正在停用离线监控…');
    try {
      if (enable) {
        const dataDir = agentDataDir.value.trim();
        if (!dataDir.startsWith('/')) throw new Error('数据目录必须是绝对路径');
        const ok = confirm(
          `将在 target 上安装并常驻离线监控：\n\n` +
            `• 数据目录：${dataDir}\n` +
            `• 服务：systemd 用户服务 gpu-monitor-agent\n` +
            `• 脚本：~/.local/share/gpu-monitor-agent/agent.py\n\n` +
            `不需要 root；通知 token 会以 0600 写入 target。\n可以随时在这里移除。继续吗？`,
        );
        if (!ok) {
          agentEnable.checked = false;
          if (agentPanel) setText(agentStatusText, agentStatusLine(agentPanel));
          return;
        }
        fillAgentPanel(await agentRequest('POST', { action: 'enable', dataDir }));
        live('离线监控已启用，agent 正在接管采样');
      } else {
        if (!confirm('停用后保留脚本和数据，但客户端关闭时不再采样和推送。继续吗？')) {
          agentEnable.checked = true;
          if (agentPanel) setText(agentStatusText, agentStatusLine(agentPanel));
          return;
        }
        fillAgentPanel(await agentRequest('POST', { action: 'disable' }));
        live('离线监控已停用，数据仍保留');
      }
      showSaved();
      await fetchState();
    } catch (err) {
      agentEnable.checked = !enable;
      if (agentPanel) setText(agentStatusText, agentStatusLine(agentPanel));
      showAgentError(String(err.message || err));
    } finally {
      setAgentBusy(false);
    }
  }

  agentEnable.addEventListener('change', () => { void setAgentEnabled(agentEnable.checked); });
  agentRefresh.addEventListener('click', () => { void loadAgentPanel(); });
  agentProbe.addEventListener('click', () => { void loadAgentPanel(); });
  agentRemove.addEventListener('click', () => {
    void (async () => {
      if (!confirm('将停止服务并删除 target 上的脚本、配置、token 和数据目录。确定移除吗？')) return;
      agentRemove.disabled = true;
      agentError.hidden = true;
      try {
        fillAgentPanel(await agentRequest('POST', { action: 'uninstall', purge: true }));
        live('离线监控已移除');
        showSaved();
        await fetchState();
      } catch (err) {
        agentRemove.disabled = false;
        showAgentError(String(err.message || err));
      }
    })();
  });

  /* ---------- events ---------- */
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy-pid]');
    if (!btn) return;
    const task = state.data?.tasks.find((t) => t.pid === Number(btn.dataset.copyPid));
    if (!task) return;
    const label = `复制 PID ${task.pid} 的完整命令`;
    if (await copyText(task.cmd)) {
      btn.classList.add('done');
      btn.setAttribute('aria-label', '已复制');
      btn.querySelector('use').setAttribute('href', '#i-check');
      live(`已复制 PID ${task.pid} 的命令`);
      setTimeout(() => {
        btn.classList.remove('done');
        btn.setAttribute('aria-label', label);
        btn.querySelector('use').setAttribute('href', '#i-copy');
      }, 1500);
    } else {
      // 只写进 aria-live 的话视力用户看不到任何失败信号
      btn.classList.add('failed');
      btn.setAttribute('aria-label', '复制失败，请手动选择命令');
      live('复制失败，请手动选择命令');
      setTimeout(() => {
        btn.classList.remove('failed');
        btn.setAttribute('aria-label', label);
      }, 1500);
    }
  });

  $('#pause').addEventListener('click', () => {
    state.paused = !state.paused;
    const btn = $('#pause');
    btn.setAttribute('aria-pressed', state.paused ? 'true' : 'false');
    btn.setAttribute('aria-label', state.paused ? '继续刷新' : '暂停刷新');
    btn.title = state.paused ? '继续刷新' : '暂停刷新';
    btn.querySelector('use').setAttribute('href', state.paused ? '#i-play' : '#i-pause');
    setText($('#pauseLabel'), state.paused ? '继续' : '暂停');
    live(state.paused ? '已暂停刷新' : '已恢复刷新');
    renderStamp();
    if (!state.paused) fetchState();
  });

  $('#retry').addEventListener('click', () => fetchState());

  presets.forEach((b) => b.addEventListener('click', () => setRange(b, Number(b.dataset.range))));

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.paused && queryStatus !== 'loading') fetchState();
  });
  window.addEventListener('hashchange', applyRoute);
  // 平台快捷键：设置面板 + 两个视图（mac 用 ⌘，Windows 用 Ctrl）
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    // 设置打开时由设置页接管键盘，避免切换路由
    if (settingsDialog.open) return;
    if (e.key === ',') {
      e.preventDefault();
      openSettings();
    } else if (e.key === 'r') {
      // macOS 的 Reload 已由应用菜单提供；Windows 和网页版没有菜单，这里补数据刷新
      if (document.documentElement.dataset.os === 'mac') return;
      e.preventDefault();
      void fetchState();
    } else if (e.key === '1' || e.key === '2' || e.key === '3') {
      e.preventDefault();
      location.hash = e.key === '1' ? '#/' : e.key === '2' ? '#/tasks' : '#/mine';
    }
  });
  window.addEventListener('resize', () => { if (state.data) drawSparks(state.data); });
  // follow the system only while the preference is "system"
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (themePreference() === 'system') applyTheme('system');
  });

  if (document.documentElement.dataset.window && window.OverlayScrollbarsGlobal) {
    const { OverlayScrollbars } = window.OverlayScrollbarsGlobal;
    const scrollbarOptions = { scrollbars: { theme: 'monitor-scrollbar', autoHide: 'leave' } };
    OverlayScrollbars(document.body, scrollbarOptions);
    $$('#rangePopover').forEach((el) => {
      OverlayScrollbars({ target: el, elements: { viewport: el } }, scrollbarOptions);
    });
  }

  window.desktop?.onOpenSettings?.(() => openSettings());

  applyRoute();
  syncThemeControls();
  void loadAppInfo();
  loop();
})();
