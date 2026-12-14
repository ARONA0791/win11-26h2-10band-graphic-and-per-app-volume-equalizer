/* ==========================================================================
   VolumeForge — renderer logic
   ========================================================================== */
'use strict';

const BANDS = [
  { f: 31, label: '31' }, { f: 63, label: '63' }, { f: 125, label: '125' },
  { f: 250, label: '250' }, { f: 500, label: '500' }, { f: 1000, label: '1k' },
  { f: 2000, label: '2k' }, { f: 4000, label: '4k' }, { f: 8000, label: '8k' },
  { f: 16000, label: '16k' },
];
const GAIN_MIN = -12, GAIN_MAX = 12;

const PRESETS = [
  { name: '平直', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { name: '流行', gains: [-1, 0.5, 2, 3, 1.5, 0, 1, 2.5, 3, 2] },
  { name: '摇滚', gains: [4.5, 3.5, 1.5, -1, -2, 0, 2, 3.5, 4, 3.5] },
  { name: '电子', gains: [5, 4, 1, 0, -1.5, -1, 1, 2.5, 4, 4.5] },
  { name: '低音增强', gains: [7, 6, 4, 2, 0.5, 0, 0, 0, 0, 0] },
  { name: '人声', gains: [-2, -1, 0, 1.5, 4, 4.5, 3, 1, 0, -1] },
  { name: '古典', gains: [3, 2, 1, 0, -0.5, 0, 1.5, 2.5, 3.5, 4] },
  { name: '夜间', gains: [-4, -2.5, -1, 0.5, 2, 2.5, 1.5, 0, -1.5, -3] },
];

const state = {
  gains: PRESETS[0].gains.slice(),
  preamp: 0,
  enabled: true,
  preset: 0,
  master: { volume: 0.4, mute: false, peak: 0 },
  sessions: [],
  devices: [],
  defaultDeviceId: null,
  apoInstalled: false,
  apoPath: null,
  dragBand: -1,
  dragging: false,
};

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fmtDb = (v) => (v > 0 ? '+' : '') + v.toFixed(1);

/* --------------------------------------------------------------- 网络 */
async function api(path, body) {
  try {
    const opt = body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
    const r = await fetch(path, opt);
    return await r.json();
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

/* --------------------------------------------------------------- 主题 */
const THEME_KEY = 'vf.theme';
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem(THEME_KEY, t);
  drawEq();
}
$('#themeBtn').addEventListener('click', () => {
  applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
});

/* --------------------------------------------------------------- 标签页 */
const pill = $('#tabPill');
function movePill(btn) {
  if (!btn) return;
  pill.style.width = btn.offsetWidth + 'px';
  pill.style.transform = `translateX(${btn.offsetLeft - 3}px)`;
}
$$('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.tab').forEach((b) => b.classList.toggle('is-active', b === btn));
    $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === 'view-' + btn.dataset.tab));
    movePill(btn);
    if (btn.dataset.tab === 'eq') { drawEq(); layoutFaders(); }
    if (btn.dataset.tab === 'mix') setTimeout(drawStrip, 60);
  });
});

/* --------------------------------------------------------------- 横向滑杆 */
/**
 * 通用横向滑杆。opts: get() -> 0..1, set(v) -> void
 */
function makeSlider(root, opts) {
  const track = $('.hs-track', root);
  const fill = $('.hs-fill', root);
  const thumb = $('.hs-thumb', root);
  let dragging = false;

  const paint = (p) => {
    p = clamp(p, 0, 1);
    fill.style.width = (p * 100) + '%';
    thumb.style.left = (p * 100) + '%';
  };

  const fromEvent = (e) => {
    const r = track.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1);
  };

  const down = (e) => {
    dragging = true;
    root.classList.add('is-drag');
    opts.set(fromEvent(e));
    track.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };
  const move = (e) => { if (dragging) opts.set(fromEvent(e)); };
  const up = (e) => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove('is-drag');
    track.releasePointerCapture?.(e.pointerId);
    opts.commit?.(opts.get());
  };

  track.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);

  return {
    sync() { if (!dragging) paint(opts.get()); },
    paint,
    get isDragging() { return dragging; },
  };
}

/* --------------------------------------------------------------- 推子 */
function buildFaders() {
  const wrap = $('#faders');
  wrap.innerHTML = '';
  BANDS.forEach((b, i) => {
    const el = document.createElement('div');
    el.className = 'fader';
    el.innerHTML = `
      <div class="fader-track">
        <div class="fader-center"></div>
        <div class="fader-fill"></div>
        <div class="fader-thumb"></div>
      </div>
      <div class="fader-val">0.0</div>
      <div class="fader-freq">${b.label}</div>`;
    wrap.appendChild(el);

    const track = $('.fader-track', el);
    const fill = $('.fader-fill', el);
    const thumb = $('.fader-thumb', el);
    const val = $('.fader-val', el);

    const paint = () => {
      const g = state.gains[i];
      const h = track.clientHeight || 132;
      const p = (GAIN_MAX - g) / (GAIN_MAX - GAIN_MIN);
      const y = p * h;
      const cy = h / 2;
      thumb.style.top = y + 'px';
      const top = Math.min(cy, y), height = Math.abs(cy - y);
      fill.style.top = top + 'px';
      fill.style.height = Math.max(1.5, height) + 'px';
      val.textContent = fmtDb(g);
      val.style.color = Math.abs(g) < 0.05 ? '' : 'var(--text)';
    };

    let dragging = false;
    const setFromEvent = (e) => {
      const r = track.getBoundingClientRect();
      const p = clamp((e.clientY - r.top) / r.height, 0, 1);
      state.gains[i] = Math.round((GAIN_MAX - p * (GAIN_MAX - GAIN_MIN)) * 2) / 2;
      state.preset = -1;
      syncPresets();
      paint();
      drawEq();
    };

    track.addEventListener('pointerdown', (e) => {
      dragging = true;
      el.classList.add('is-drag');
      track.setPointerCapture?.(e.pointerId);
      setFromEvent(e);
      e.preventDefault();
    });
    track.addEventListener('pointermove', (e) => { if (dragging) setFromEvent(e); });
    const stop = () => { dragging = false; el.classList.remove('is-drag'); };
    track.addEventListener('pointerup', stop);
    track.addEventListener('pointercancel', stop);

    el._paint = paint;
  });
  paintFaders();
}

function layoutFaders() {
  const g = eqGeometry();
  $$('#faders .fader').forEach((el, i) => {
    el.style.left = freqToX(BANDS[i].f, g) + 'px';
  });
}

function paintFaders() {
  $$('#faders .fader').forEach((el) => el._paint && el._paint());
}

/* --------------------------------------------------------------- 曲线画布 */
const canvas = $('#eqCanvas');
const ctx = canvas.getContext('2d');
const tip = $('#curveTip');

function eqGeometry() {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(320, rect.width), h = Math.max(160, rect.height);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const padL = 40, padR = 14, padT = 16, padB = 12;
  return { w, h, dpr, padL, padR, padT, padB, plotW: w - padL - padR, plotH: h - padT - padB };
}

const F_MIN = 20, F_MAX = 20000;
const freqToX = (f, g) => g.padL + (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * g.plotW;
const xToFreq = (x, g) => F_MIN * Math.pow(F_MAX / F_MIN, (x - g.padL) / g.plotW);
const dbToY = (db, g) => g.padT + ((GAIN_MAX - db) / (GAIN_MAX - GAIN_MIN)) * g.plotH;
const yToDb = (y, g) => GAIN_MAX - ((y - g.padT) / g.plotH) * (GAIN_MAX - GAIN_MIN);

/** 单调三次插值，得到平滑响应曲线 */
function curveGain(freq) {
  const gs = state.gains;
  if (freq <= BANDS[0].f) return gs[0];
  if (freq >= BANDS[BANDS.length - 1].f) return gs[gs.length - 1];
  let i = 0;
  while (i < BANDS.length - 2 && freq > BANDS[i + 1].f) i++;
  const x0 = Math.log(BANDS[i].f), x1 = Math.log(BANDS[i + 1].f);
  const x = Math.log(freq);
  let t = (x - x0) / (x1 - x0);
  t = t * t * (3 - 2 * t); // smoothstep，视觉上比线性更贴近听感
  return gs[i] + (gs[i + 1] - gs[i]) * t;
}

function themeColor(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function drawEq() {
  if (!canvas.offsetParent) return;
  const g = eqGeometry();
  ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
  ctx.clearRect(0, 0, g.w, g.h);

  const grid = themeColor('--grid', 'rgba(255,255,255,.06)');
  const gridStrong = themeColor('--grid-strong', 'rgba(255,255,255,.12)');
  const text3 = themeColor('--text-3', '#63718a');

  // 水平 dB 网格
  ctx.lineWidth = 1;
  ctx.font = '10px "Cascadia Code", Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let db = GAIN_MIN; db <= GAIN_MAX; db += 6) {
    const y = Math.round(dbToY(db, g)) + 0.5;
    ctx.strokeStyle = db === 0 ? gridStrong : grid;
    ctx.beginPath();
    ctx.moveTo(g.padL, y);
    ctx.lineTo(g.w - g.padR, y);
    ctx.stroke();
    ctx.fillStyle = text3;
    ctx.fillText((db > 0 ? '+' : '') + db, g.padL - 9, y);
  }

  // 垂直频段网格
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  BANDS.forEach((b, i) => {
    const x = Math.round(freqToX(b.f, g)) + 0.5;
    ctx.strokeStyle = grid;
    ctx.beginPath();
    ctx.moveTo(x, g.padT);
    ctx.lineTo(x, g.h - g.padB);
    ctx.stroke();
  });

  // 曲线
  const pts = [];
  const step = 3;
  for (let x = 0; x <= g.plotW; x += step) {
    const f = xToFreq(g.padL + x, g);
    const db = state.enabled ? curveGain(f) : 0;
    pts.push([g.padL + x, dbToY(db, g)]);
  }

  const zeroY = dbToY(0, g);
  const grad = ctx.createLinearGradient(0, g.padT, 0, g.h - g.padB);
  grad.addColorStop(0, 'rgba(77,208,255,0.42)');
  grad.addColorStop(0.5, 'rgba(91,140,255,0.20)');
  grad.addColorStop(1, 'rgba(140,107,255,0.06)');

  ctx.beginPath();
  ctx.moveTo(pts[0][0], zeroY);
  pts.forEach(([x, y]) => ctx.lineTo(x, y));
  ctx.lineTo(pts[pts.length - 1][0], zeroY);
  ctx.closePath();
  ctx.fillStyle = state.enabled ? grad : 'rgba(128,140,160,0.10)';
  ctx.fill();

  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  const line = ctx.createLinearGradient(g.padL, 0, g.w - g.padR, 0);
  if (state.enabled) {
    line.addColorStop(0, '#4dd0ff');
    line.addColorStop(0.55, '#5b8cff');
    line.addColorStop(1, '#8c6bff');
  } else {
    line.addColorStop(0, 'rgba(150,165,185,.6)');
    line.addColorStop(1, 'rgba(150,165,185,.6)');
  }
  ctx.strokeStyle = line;
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = state.enabled ? 'rgba(91,140,255,0.55)' : 'transparent';
  ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.shadowBlur = 0;

  // 节点
  BANDS.forEach((b, i) => {
    const x = freqToX(b.f, g);
    const y = dbToY(state.gains[i], g);
    const active = state.dragBand === i;
    const r = active ? 7 : 5;
    ctx.beginPath();
    ctx.arc(x, y, r + 2.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(91,140,255,0.16)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,.35)';
    ctx.shadowBlur = 6;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = state.enabled ? '#4dd0ff' : 'rgba(160,172,190,.8)';
    ctx.lineWidth = 2;
    ctx.stroke();
  });
}

/* 画布交互 */
function nearestBand(x) {
  const g = eqGeometry();
  let best = -1, bestD = 1e9;
  BANDS.forEach((b, i) => {
    const d = Math.abs(freqToX(b.f, g) - x);
    if (d < bestD) { bestD = d; best = i; }
  });
  return bestD < 60 ? best : -1;
}

function canvasPos(e) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

canvas.addEventListener('pointerdown', (e) => {
  const g = eqGeometry();
  const { x, y } = canvasPos(e);
  const bi = nearestBand(x);
  if (bi < 0) return;
  state.dragBand = bi;
  canvas.setPointerCapture?.(e.pointerId);
  applyDrag(y, g);
  e.preventDefault();
});

canvas.addEventListener('pointermove', (e) => {
  const g = eqGeometry();
  const { x, y } = canvasPos(e);
  if (state.dragBand >= 0) {
    applyDrag(y, g);
    return;
  }
  const bi = nearestBand(x);
  canvas.style.cursor = bi >= 0 ? 'grab' : 'crosshair';
  if (bi >= 0) {
    tip.textContent = `${BANDS[bi].label} Hz · ${fmtDb(state.gains[bi])} dB`;
    tip.style.left = freqToX(BANDS[bi].f, g) + 'px';
    tip.style.top = dbToY(state.gains[bi], g) + 'px';
    tip.classList.add('show');
  } else {
    tip.classList.remove('show');
  }
});

function applyDrag(y, g) {
  const v = clamp(yToDb(y, g), GAIN_MIN, GAIN_MAX);
  state.gains[state.dragBand] = Math.round(v * 2) / 2;
  state.preset = -1;
  syncPresets();
  drawEq();
  paintFaders();
  tip.textContent = `${BANDS[state.dragBand].label} Hz · ${fmtDb(state.gains[state.dragBand])} dB`;
  tip.style.left = freqToX(BANDS[state.dragBand].f, g) + 'px';
  tip.style.top = dbToY(state.gains[state.dragBand], g) + 'px';
  tip.classList.add('show');
}

const endDrag = () => {
  state.dragBand = -1;
  tip.classList.remove('show');
  drawEq();
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('pointerleave', () => { if (state.dragBand < 0) tip.classList.remove('show'); });

/* --------------------------------------------------------------- 预置 */
function buildPresets() {
  const wrap = $('#presets');
  wrap.innerHTML = '';
  PRESETS.forEach((p, i) => {
    const b = document.createElement('button');
    b.className = 'preset';
    b.textContent = p.name;
    b.dataset.i = i;
    b.addEventListener('click', () => {
      state.gains = p.gains.slice();
      state.preset = i;
      syncPresets();
      drawEq();
      paintFaders();
    });
    wrap.appendChild(b);
  });
  syncPresets();
}

function syncPresets() {
  $$('#presets .preset').forEach((b) => {
    b.classList.toggle('is-on', Number(b.dataset.i) === state.preset);
  });
}

/* --------------------------------------------------------------- 前级 */
const preampSlider = makeSlider($('#preampSlider'), {
  get: () => (state.preamp + 6) / 18,
  set: (p) => {
    state.preamp = Math.round((p * 18 - 6) * 2) / 2;
    $('#preampValue').textContent = fmtDb(state.preamp) + ' dB';
    preampSlider.sync();
  },
});

/* --------------------------------------------------------------- 应用均衡 */
$('#eqEnable').addEventListener('click', () => {
  state.enabled = !state.enabled;
  const b = $('#eqEnable');
  b.textContent = state.enabled ? '已启用' : '已旁通';
  b.classList.toggle('is-on', state.enabled);
  drawEq();
});

function eqPayload() {
  return {
    bands: BANDS.map((b, i) => ({ freq: b.f, gain: state.gains[i] })),
    preamp: state.preamp,
  };
}

$('#applyBtn').addEventListener('click', async () => {
  const p = eqPayload();
  const r = await api('/api/cmd', { cmd: 'applyEq', ...p });
  if (r.ok) {
    toast('均衡曲线已写入 Equalizer APO，立即生效');
  } else if (r.reason === 'apo_missing') {
    toast('未检测到 Equalizer APO —— 安装后即可作用于全系统声音', 4200);
  } else {
    toast(r.message || r.error || '写入失败');
  }
});

$('#exportBtn').addEventListener('click', async () => {
  const p = eqPayload();
  const text = buildApoText(p);
  if (window.vf && window.vf.saveConfig) {
    const r = await window.vf.saveConfig(text);
    if (r && r.ok) toast('已保存到 ' + r.path);
    else if (r && r.canceled) return;
    else toast((r && r.error) || '保存失败');
  } else {
    const blob = new Blob([text], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'VolumeForge-EQ.txt';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('已导出配置文本');
  }
});

function buildApoText(p) {
  const parts = p.bands.map((b) => `${b.freq} ${b.gain.toFixed(1)}`).join('; ');
  return [
    '# VolumeForge 均衡配置',
    '# 用法：内容粘贴到 Equalizer APO 的 config.txt，或直接在本应用点「应用到系统」',
    `Preamp: ${p.preamp.toFixed(1)} dB`,
    `GraphicEQ: ${parts}`,
    '',
  ].join('\n');
}

async function refreshApoStatus() {
  const r = await api('/api/cmd', { cmd: 'apoStatus' });
  state.apoInstalled = !!(r && r.installed);
  state.apoPath = r && r.configPath;
  const el = $('#apoStatus');
  el.className = 'status ' + (state.apoInstalled ? 'ok' : 'warn');
  $('span', el).textContent = state.apoInstalled ? 'Equalizer APO 就绪' : '未检测到 Equalizer APO';
  $('#apoHint').textContent = state.apoInstalled
    ? '点击“应用到系统”会把当前曲线写入 APO 配置，全系统声音立即按曲线播放。'
    : '系统级均衡需要 Equalizer APO 驱动。未安装时仍可保存/导出曲线，装机后一键应用。';
  $('#engineText').textContent = state.apoInstalled ? 'Equalizer APO（系统级）' : '仅本机界面（未接 APO）';
}

/* --------------------------------------------------------------- 电平条 */
const strip = $('#levelStrip');
const stripCtx = strip.getContext('2d');
const history = new Array(96).fill(0);

function drawStrip() {
  if (!strip.offsetParent) return;
  const dpr = window.devicePixelRatio || 1;
  const w = strip.clientWidth || 132, h = strip.clientHeight || 40;
  if (strip.width !== Math.round(w * dpr) || strip.height !== Math.round(h * dpr)) {
    strip.width = Math.round(w * dpr);
    strip.height = Math.round(h * dpr);
  }
  stripCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  stripCtx.clearRect(0, 0, w, h);
  const n = history.length;
  const bw = w / n;
  for (let i = 0; i < n; i++) {
    const v = history[i];
    const bh = Math.max(1.5, v * (h - 2));
    const x = i * bw;
    const grad = stripCtx.createLinearGradient(0, h, 0, h - bh);
    grad.addColorStop(0, 'rgba(77,208,255,0.55)');
    grad.addColorStop(1, 'rgba(91,140,255,0.95)');
    stripCtx.fillStyle = grad;
    stripCtx.beginPath();
    stripCtx.roundRect(x + 0.6, h - bh, Math.max(1, bw - 1.4), bh, 1.4);
    stripCtx.fill();
  }
}

/* --------------------------------------------------------------- 渲染状态 */
let masterSlider = null;
const rowRefs = new Map();

function paintMaster() {
  const m = state.master;
  $('#masterValue').textContent = Math.round(m.volume * 100) + '%';
  const btn = $('#masterMute');
  btn.classList.toggle('is-muted', !!m.mute);
  if (masterSlider) masterSlider.sync();
}

async function setMaster(v) {
  state.master.volume = clamp(v, 0, 1);
  paintMaster();
  await api('/api/cmd', { cmd: 'setMaster', value: state.master.volume });
}

$('#masterMute').addEventListener('click', async () => {
  state.master.mute = !state.master.mute;
  paintMaster();
  await api('/api/cmd', { cmd: 'setMasterMute', value: state.master.mute });
});

function iconEl(s) {
  const d = document.createElement('div');
  d.className = 'app-icon';
  if (s.icon) {
    const img = document.createElement('img');
    img.src = s.icon;
    img.alt = '';
    img.draggable = false;
    d.appendChild(img);
  } else {
    d.textContent = (s.system ? '系' : (s.name || '?')[0].toUpperCase());
  }
  return d;
}

const MUTE_SVG =
  '<svg class="i-vol" viewBox="0 0 24 24"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><path d="M15.4 9a4.2 4.2 0 0 1 0 6"/></svg>' +
  '<svg class="i-mute" viewBox="0 0 24 24"><path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z"/><line x1="15.5" y1="9.5" x2="20.5" y2="14.5"/><line x1="20.5" y1="9.5" x2="15.5" y2="14.5"/></svg>';

function createRow(s) {
  const row = document.createElement('div');
  row.className = 'app-row';
  row.appendChild(iconEl(s));

  const meta = document.createElement('div');
  meta.className = 'app-meta';
  meta.innerHTML = `
    <div class="app-name"><span class="nm"></span><span class="app-pid"></span></div>
    <div class="meter"><i></i></div>`;
  row.appendChild(meta);

  const sliderWrap = document.createElement('div');
  sliderWrap.className = 'app-slider';
  sliderWrap.innerHTML = '<div class="hslider"><div class="hs-track"><div class="hs-fill"></div><div class="hs-thumb"></div></div></div>';
  row.appendChild(sliderWrap);

  const pct = document.createElement('div');
  pct.className = 'app-pct';
  row.appendChild(pct);

  const mute = document.createElement('button');
  mute.className = 'mini-mute';
  mute.title = '静音此应用';
  mute.innerHTML = MUTE_SVG;
  row.appendChild(mute);

  const refs = {
    row, meta, sliderWrap, pct, mute,
    nm: $('.nm', meta), pid: $('.app-pid', meta), meter: $('.meter i', meta),
    slider: null,
  };

  refs.slider = makeSlider($('.hslider', sliderWrap), {
    get: () => refs._v ?? s.volume,
    set: (p) => {
      refs._v = p;
      pct.textContent = Math.round(p * 100) + '%';
      refs.slider.sync();
    },
    commit: (p) => { api('/api/cmd', { cmd: 'setSession', id: s.id, value: p }); },
  });

  mute.addEventListener('click', async () => {
    const next = !mute.classList.contains('is-muted');
    mute.classList.toggle('is-muted', next);
    await api('/api/cmd', { cmd: 'setSessionMute', id: s.id, value: next });
  });

  return refs;
}

function renderSessions(list) {
  const wrap = $('#appList');
  const seen = new Set();

  list.forEach((s) => {
    seen.add(s.id);
    let refs = rowRefs.get(s.id);
    if (!refs) {
      refs = createRow(s);
      rowRefs.set(s.id, refs);
      wrap.appendChild(refs.row);
    }
    const name = s.system ? '系统声音' : s.name + (s.instances > 1 ? ` ×${s.instances}` : '');
    if (refs.nm.textContent !== name) refs.nm.textContent = name;
    refs.pid.textContent = s.pid ? '#' + s.pid : '';
    if (!refs.slider.isDragging) {
      refs._v = s.volume;
      refs.pct.textContent = Math.round(s.volume * 100) + '%';
      refs.slider.paint(s.volume);
    }
    if (!refs.mute.classList.contains('is-muted') !== !s.mute) {
      // 仅在非交互时同步静音状态
    }
    refs.mute.classList.toggle('is-muted', !!s.mute);
    refs.meter.style.width = Math.round((s.peak || 0) * 100) + '%';
    refs._peak = s.peak || 0;
  });

  rowRefs.forEach((refs, id) => {
    if (!seen.has(id)) {
      refs.row.remove();
      rowRefs.delete(id);
    }
  });

  $('#appCount').textContent = list.length
    ? `共 ${list.length} 个音频会话 · 拖动滑块独立调节`
    : '暂无音频会话';
  $('#appEmpty').hidden = list.length > 0;
}

function renderDevices(list) {
  const wrap = $('#devList');
  wrap.innerHTML = '';
  (list || []).forEach((d) => {
    const row = document.createElement('div');
    row.className = 'dev-row' + (d.isDefault ? ' is-default' : '');
    row.innerHTML = `
      <div class="dev-ico"><svg viewBox="0 0 24 24"><path d="M4 13.5v-3A8 8 0 0 1 20 10.5v3"/><rect x="2.5" y="13" width="4.5" height="7" rx="2"/><rect x="17" y="13" width="4.5" height="7" rx="2"/></svg></div>
      <div class="dev-meta">
        <div class="dev-name"><span></span>${d.isDefault ? '<span class="badge">当前默认</span>' : ''}</div>
        <div class="dev-sub"></div>
      </div>
      <button class="chip">${d.isDefault ? '使用中' : '设为默认'}</button>`;
    $('.dev-name span', row).textContent = d.name;
    $('.dev-sub', row).textContent = d.id || '';
    const btn = $('.chip', row);
    btn.disabled = d.isDefault;
    btn.addEventListener('click', async () => {
      const r = await api('/api/cmd', { cmd: 'setDefault', deviceId: d.id });
      if (r.ok) {
        toast('已切换到 ' + d.name);
        setTimeout(pollState, 350);
      } else {
        toast('系统拒绝切换默认设备，请在系统声音设置中修改');
      }
    });
    wrap.appendChild(row);
  });
}

function applyState(s) {
  if (!s || !s.ok) {
    if (s && s.error) $('#masterDevice').textContent = s.error;
    return;
  }
  state.master = s.master || state.master;
  state.sessions = s.sessions || [];
  state.devices = s.devices || [];
  state.defaultDeviceId = s.defaultDeviceId;
  if (s.python) {
    const shell = window.vf && window.vf.isShell ? 'Electron 外壳' : 'WebView 外壳';
    $('#envText').textContent = `${shell} · Python ${s.python}`;
  }
  const dev = state.devices.find((d) => d.isDefault);
  $('#masterDevice').textContent = dev ? dev.name : '未找到输出设备';
  paintMaster();
  renderSessions(state.sessions);
  renderDevices(state.devices);
}

async function pollState() {
  const s = await api('/api/state');
  applyState(s);
}

/* --------------------------------------------------------------- 峰值轮询 */
let peakTimer = null;
function startPeaks() {
  if (peakTimer) return;
  const tick = async () => {
    if (document.hidden) { peakTimer = setTimeout(tick, 500); return; }
    const p = await api('/api/peaks');
    if (p && p.ok) {
      const m = clamp(p.master || 0, 0, 1);
      history.push(m);
      history.shift();
      drawStrip();
      $('#brandRing').style.setProperty('--lv', m.toFixed(3));
      if ($('#view-mix').classList.contains('is-active')) {
        rowRefs.forEach((refs, id) => {
          const v = p.sessions ? (p.sessions[id] || 0) : 0;
          refs.meter.style.width = Math.round(clamp(v, 0, 1) * 100) + '%';
        });
      }
    }
    peakTimer = setTimeout(tick, document.hidden ? 500 : 150);
  };
  tick();
}

/* --------------------------------------------------------------- 其他按钮 */
$('#muteAll').addEventListener('click', async () => {
  const allMuted = state.sessions.every((s) => s.mute);
  for (const s of state.sessions) {
    await api('/api/cmd', { cmd: 'setSessionMute', id: s.id, value: !allMuted });
  }
  toast(allMuted ? '已取消全部静音' : '已静音全部应用');
  pollState();
});

$('#refreshBtn').addEventListener('click', async () => {
  rowRefs.clear();
  $('#appList').innerHTML = '';
  await pollState();
  toast('已刷新音频会话');
});

$('#openSound').addEventListener('click', () => api('/api/cmd', { cmd: 'openSoundSettings' }));

$('#minBtn').addEventListener('click', () => window.vf && window.vf.minimize());
$('#closeBtn').addEventListener('click', () => window.vf && window.vf.close());

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.dragBand >= 0) endDrag();
});

/* --------------------------------------------------------------- 启动 */
function boot() {
  const qs = new URLSearchParams(location.search);
  applyTheme(qs.get('theme') || localStorage.getItem(THEME_KEY) || 'dark');
  if ((window.vf && window.vf.isShell) || qs.get('shell') === '1') {
    document.body.classList.add('is-shell');
  }
  if (window.vf && window.vf.env) $('#envText').textContent = window.vf.env;

  buildFaders();
  buildPresets();
  preampSlider.paint((state.preamp + 6) / 18);
  $('#preampValue').textContent = fmtDb(state.preamp) + ' dB';

  masterSlider = makeSlider($('#masterSlider'), {
    get: () => state.master.volume,
    set: (p) => {
      state.master.volume = p;
      $('#masterValue').textContent = Math.round(p * 100) + '%';
      masterSlider.sync();
    },
    commit: (p) => api('/api/cmd', { cmd: 'setMaster', value: p }),
  });

  const active = $('.tab.is-active');
  const hash = (location.hash || '').replace('#', '');
  if (hash) {
    const b = $(`.tab[data-tab="${hash}"]`);
    if (b && b !== active) b.click();
  }
  requestAnimationFrame(() => movePill(active));
  new ResizeObserver(() => {
    movePill($('.tab.is-active'));
    drawEq();
    layoutFaders();
  }).observe(document.body);

  drawEq();
  layoutFaders();
  refreshApoStatus();
  pollState().then(() => { drawEq(); drawStrip(); });
  startPeaks();
  setInterval(pollState, 1200);
  setTimeout(drawStrip, 200);
}

document.addEventListener('DOMContentLoaded', boot);
