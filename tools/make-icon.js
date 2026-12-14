'use strict';
/* ==========================================================================
   生成应用图标：纯 Node（zlib）绘制 PNG / ICO，不依赖任何图形库
   输出 assets/icon.png、assets/icon.ico
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'assets');

/* ---------------------------------------------------------------- 绘制 */
const STOPS = [
  [0.0, [77, 208, 255]],
  [0.55, [91, 140, 255]],
  [1.0, [140, 107, 255]],
];

function lerp(a, b, t) { return a + (b - a) * t; }

function gradientAt(t) {
  t = Math.min(1, Math.max(0, t));
  for (let i = 0; i < STOPS.length - 1; i++) {
    const [p0, c0] = STOPS[i];
    const [p1, c1] = STOPS[i + 1];
    if (t >= p0 && t <= p1) {
      const k = (t - p0) / (p1 - p0 || 1);
      return [lerp(c0[0], c1[0], k), lerp(c0[1], c1[1], k), lerp(c0[2], c1[2], k)];
    }
  }
  return STOPS[STOPS.length - 1][1];
}

/** 圆角矩形内部判定（坐标归一化 0..1） */
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

// 五根柱子：[中心x, 高度比例]
const BARS = [
  [0.262, 0.24], [0.372, 0.44], [0.500, 0.62], [0.628, 0.42], [0.738, 0.28],
];

function renderRGBA(size) {
  const buf = Buffer.alloc(size * size * 4);
  const SS = 3; // 超采样
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;

          const inside = inRoundRect(x, y, 0.04, 0.04, 0.96, 0.96, 0.235);
          if (!inside) continue;

          // 底色：对角渐变 + 轻微径向提亮
          let [cr, cg, cb] = gradientAt((x * 0.55 + y * 0.75));
          const dx = x - 0.34, dy = y - 0.26;
          const glow = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 2.1) * 0.22;
          cr = Math.min(255, cr + 255 * glow);
          cg = Math.min(255, cg + 255 * glow);
          cb = Math.min(255, cb + 255 * glow);

          // 柱子
          let onBar = false;
          for (const [cx, h] of BARS) {
            const w = 0.052;
            const top = 0.5 - h / 2, bot = 0.5 + h / 2;
            if (inRoundRect(x, y, cx - w / 2, top, cx + w / 2, bot, w / 2)) { onBar = true; break; }
          }
          if (onBar) {
            // 白色柱体，带一点暖白
            cr = lerp(cr, 255, 0.94);
            cg = lerp(cg, 255, 0.94);
            cb = lerp(cb, 255, 0.96);
          }

          r += cr; g += cg; b += cb; a += 1;
        }
      }
      const n = SS * SS;
      const i = (py * size + px) * 4;
      if (a === 0) {
        buf[i] = buf[i + 1] = buf[i + 2] = buf[i + 3] = 0;
      } else {
        buf[i] = Math.round(r / a);
        buf[i + 1] = Math.round(g / a);
        buf[i + 2] = Math.round(b / a);
        buf[i + 3] = Math.round((a / n) * 255);
      }
    }
  }
  return buf;
}

/* ---------------------------------------------------------------- PNG */
function crc32(buf) {
  if (!crc32.table) {
    crc32.table = new Int32Array(256).map((_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      return c;
    });
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crc32.table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------------------------------------------------------- ICO */
function encodeICO(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);          // type: icon
  header.writeUInt16LE(entries.length, 4);

  const dirs = [];
  let offset = 6 + entries.length * 16;
  for (const e of entries) {
    const d = Buffer.alloc(16);
    d[0] = e.size >= 256 ? 0 : e.size;
    d[1] = e.size >= 256 ? 0 : e.size;
    d[2] = 0; d[3] = 0;
    d.writeUInt16LE(1, 4);             // planes
    d.writeUInt16LE(32, 6);            // bit count
    d.writeUInt32LE(e.png.length, 8);
    d.writeUInt32LE(offset, 12);
    offset += e.png.length;
    dirs.push(d);
  }
  return Buffer.concat([header, ...dirs, ...entries.map((e) => e.png)]);
}

/* ---------------------------------------------------------------- main */
function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const entries = sizes.map((size) => ({ size, png: encodePNG(size, renderRGBA(size)) }));

  fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), entries[entries.length - 1].png);
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), encodeICO(entries));
  console.log('icon.png / icon.ico 已生成于 ' + OUT_DIR);
}

main();
