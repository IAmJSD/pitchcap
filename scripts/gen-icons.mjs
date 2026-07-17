// Generates src-tauri/icons/icon.png (1024) and tray.png (44, template) without deps.
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // filter byte 0 per scanline
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function draw(size, fn) {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = fn(x + 0.5, y + 0.5, size);
      const i = (y * size + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    }
  return buf;
}

const smooth = (edge, d) => Math.max(0, Math.min(1, (edge - d) + 0.5)); // 1px antialias
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (rgb, to, t) => [lerp(rgb[0], to[0], t), lerp(rgb[1], to[1], t), lerp(rgb[2], to[2], t)];

function roundRectDist(x, y, cx, cy, hw, hh, rad) {
  const qx = Math.abs(x - cx) - (hw - rad);
  const qy = Math.abs(y - cy) - (hh - rad);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
}

// App icon: gradient rounded square, glowing record dot with ring, timeline bars
const appIcon = draw(1024, (x, y, s) => {
  const c = s / 2;
  const dBg = roundRectDist(x, y, c, c, s * 0.47, s * 0.47, s * 0.225);
  const aBg = smooth(0, dBg); // dBg < 0 inside the rounded rect → alpha 1
  const ty = y / s;

  // background: vertical gradient with a soft top-center glow
  let col = mix([42, 48, 66], [17, 19, 28], Math.min(Math.max((ty - 0.05) / 0.9, 0), 1));
  const glow = Math.exp(-((Math.hypot(x - c, y - s * 0.28) / (s * 0.55)) ** 2)) * 0.5;
  col = mix(col, [88, 108, 160], glow * 0.35);

  // timeline bars along the bottom (clip colors)
  const bars = [
    { x0: 0.17, x1: 0.44, col: [91, 140, 255] },
    { x0: 0.48, x1: 0.63, col: [52, 211, 153] },
    { x0: 0.67, x1: 0.83, col: [251, 191, 96] },
  ];
  for (const b of bars) {
    const bcx = ((b.x0 + b.x1) / 2) * s;
    const bhw = ((b.x1 - b.x0) / 2) * s;
    const d = roundRectDist(x, y, bcx, s * 0.785, bhw, s * 0.042, s * 0.036);
    const a = smooth(0, d) * 0.95; // d < 0 inside the bar
    col = mix(col, b.col, a);
  }

  // record dot: soft glow, white ring, radial-gradient red dot
  const dcx = c, dcy = s * 0.43;
  const dd = Math.hypot(x - dcx, y - dcy);
  const halo = Math.exp(-(((dd - s * 0.17) / (s * 0.13)) ** 2)) * (dd > s * 0.17 ? 0.35 : 0);
  col = mix(col, [239, 68, 68], halo);
  const ring = smooth(s * 0.016, Math.abs(dd - s * 0.255));
  col = mix(col, [236, 239, 246], ring);
  const dot = smooth(s * 0.175, dd);
  if (dot > 0) {
    const t = Math.min(dd / (s * 0.175), 1);
    const dotCol = mix([255, 118, 106], [216, 55, 48], t * t);
    // small specular highlight upper-left
    const spec = Math.exp(-((Math.hypot(x - (dcx - s * 0.055), y - (dcy - s * 0.06)) / (s * 0.07)) ** 2)) * 0.55;
    col = mix(col, mix(dotCol, [255, 235, 232], spec), dot);
  }

  return [col[0] | 0, col[1] | 0, col[2] | 0, Math.round(255 * aBg)];
});

// Tray icon: black ring + dot on transparency (macOS template image)
const tray = draw(44, (x, y, s) => {
  const c = s / 2;
  const d = Math.hypot(x - c, y - c);
  const ring = smooth(1.6, Math.abs(d - s * 0.34));
  const dot = smooth(s * 0.16, d);
  const a = Math.min(1, ring + dot);
  return [0, 0, 0, Math.round(255 * a)];
});

// Recording tray icon: ring + filled stop square (click = stop)
const trayRec = draw(44, (x, y, s) => {
  const c = s / 2;
  const d = Math.hypot(x - c, y - c);
  const ring = smooth(1.6, Math.abs(d - s * 0.34));
  const half = s * 0.15;
  const sq = smooth(0.8, Math.max(Math.abs(x - c) - half, Math.abs(y - c) - half));
  const a = Math.min(1, ring + sq);
  return [0, 0, 0, Math.round(255 * a)];
});

const root = path.join(import.meta.dirname, "..");
const dir = path.join(root, "src-tauri", "icons");
fs.mkdirSync(dir, { recursive: true });
// master art lives at the repo root; `npx tauri icon` derives the full set from it
fs.writeFileSync(path.join(root, "app-icon.png"), png(1024, 1024, appIcon));
fs.writeFileSync(path.join(dir, "tray.png"), png(44, 44, tray));
fs.writeFileSync(path.join(dir, "tray-rec.png"), png(44, 44, trayRec));
console.log("icons written to", root, "and", dir);
