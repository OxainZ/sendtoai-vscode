// Assembles tools/demo/frames/*.png into images/demo.gif (max ~960 px wide,
// duplicate frames merged, GIF delays from the real timestamps).
const path = require('node:path');
const fs = require('node:fs');
const { PNG } = require('pngjs');
const { GIFEncoder, quantize, applyPalette } = require('gifenc');

const frames = path.join(__dirname, 'frames');
const out = path.resolve(__dirname, '..', '..', 'images', 'demo.gif');
const TARGET_W = Number(process.env.DEMO_W) || 960;
const MAX_FPS = Number(process.env.DEMO_FPS) || 5;
const INSET = 12;          // px trimmed on every side: Windows window rects include an invisible border
const SKIP_BEFORE_MS = 3000; // startup notifications before the panel has rendered

const { execFileSync } = require('node:child_process');
const files = fs.readdirSync(frames).filter(f => /^\d{5}_\d+\.png$/.test(f)).sort();

// captions.json comes from the demo suite (absolute ms); render pills with GDI+
let captions = [];
const capJson = path.join(frames, 'captions.json');
if (fs.existsSync(capJson)) {
  captions = JSON.parse(fs.readFileSync(capJson, 'utf8'));
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'captions.ps1'), capJson, frames], { stdio: 'inherit' });
  captions.forEach((c, i) => { c.png = PNG.sync.read(fs.readFileSync(path.join(frames, 'caption_' + i + '.png'))); });
}
function composite(dst, src, x, y) {
  for (let sy = 0; sy < src.height; sy++) {
    const dy = y + sy; if (dy < 0 || dy >= dst.height) continue;
    for (let sx = 0; sx < src.width; sx++) {
      const dx = x + sx; if (dx < 0 || dx >= dst.width) continue;
      const si = (sy * src.width + sx) * 4, di = (dy * dst.width + dx) * 4;
      const a = src.data[si + 3] / 255; if (a === 0) continue;
      dst.data[di] = src.data[si] * a + dst.data[di] * (1 - a);
      dst.data[di + 1] = src.data[si + 1] * a + dst.data[di + 1] * (1 - a);
      dst.data[di + 2] = src.data[si + 2] * a + dst.data[di + 2] * (1 - a);
    }
  }
}
if (files.length === 0) { console.error('no frames'); process.exit(1); }
const ts = (f) => parseInt(f.split('_')[1], 10);

function crop(png, inset) {
  const w = png.width - 2 * inset, h = png.height - 2 * inset;
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) { png.data.copy(data, y * w * 4, ((y + inset) * png.width + inset) * 4, ((y + inset) * png.width + inset + w) * 4); }
  return { width: w, height: h, data };
}

function downscale(png, w) {
  const scale = png.width / w;
  const h = Math.round(png.height / scale);
  const outBuf = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor(y * scale), sy1 = Math.min(png.height, Math.floor((y + 1) * scale) || sy0 + 1);
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor(x * scale), sx1 = Math.min(png.width, Math.floor((x + 1) * scale) || sx0 + 1);
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) for (let sx = sx0; sx < sx1; sx++) {
        const i = (sy * png.width + sx) * 4; r += png.data[i]; g += png.data[i + 1]; b += png.data[i + 2]; n++;
      }
      const o = (y * w + x) * 4;
      outBuf[o] = r / n; outBuf[o + 1] = g / n; outBuf[o + 2] = b / n; outBuf[o + 3] = 255;
    }
  }
  return { data: outBuf, width: w, height: h };
}

// Captions sit in their own strip above the window, so they never cover the code.
const BAND = 128;          // px at capture scale
const BAND_RGB = [24, 24, 24];   // Dark Modern title bar
function withBand(png, cap) {
  const w = png.width, h = png.height + BAND;
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * BAND; i++) { data[i * 4] = BAND_RGB[0]; data[i * 4 + 1] = BAND_RGB[1]; data[i * 4 + 2] = BAND_RGB[2]; data[i * 4 + 3] = 255; }
  Buffer.from(png.data.buffer, png.data.byteOffset, png.data.length).copy(data, w * BAND * 4);
  const out = { width: w, height: h, data };
  if (cap) { composite(out, cap.png, Math.round((w - cap.png.width) / 2), Math.round((BAND - cap.png.height) / 2)); }
  return out;
}

// Pass 1: pick the frames and their delays.
const picked = [];
let last = null, lastTs = null;
const minGap = 1000 / MAX_FPS;
for (let i = 0; i < files.length; i++) {
  const t = ts(files[i]);
  if (t - ts(files[0]) < SKIP_BEFORE_MS) { continue; }
  if (captions.length && (t < captions[0].from)) { continue; }           // nothing to show before the first caption
  if (captions.length && t > captions[captions.length - 1].to) { break; }
  if (lastTs !== null && t - lastTs < minGap) { continue; }
  const png = crop(PNG.sync.read(fs.readFileSync(path.join(frames, files[i]))), INSET);
  const cap = captions.find(c => t >= c.from && t <= c.to);
  const framed = withBand(png, cap);
  const img = downscale(framed, Math.min(TARGET_W, framed.width));
  const same = last && Buffer.compare(Buffer.from(img.data), Buffer.from(last.data)) === 0;
  if (same) { picked[picked.length - 1].delay += t - lastTs; lastTs = t; continue; }
  const next = files.slice(i + 1).find(f => ts(f) - t >= minGap);
  picked.push({ img, delay: next ? ts(next) - t : 1500 });
  last = img; lastTs = t;
}
if (picked.length === 0) { console.error('no frames inside the captions'); process.exit(1); }
picked[picked.length - 1].delay = Math.max(picked[picked.length - 1].delay, 2500);   // hold the end card before looping

// One palette for the whole GIF (255 colours + a transparent slot), so a pixel that
// did not change maps to the same colour in every frame and can be left transparent.
// Per-frame palettes drift by a shade and leave ghosts of whatever was there before.
const px = picked[0].img.width * picked[0].img.height;
const STEP = Math.max(1, Math.floor(picked.length * px / 3e6));
const sample = new Uint8Array(Math.ceil(picked.length * px / STEP) * 4);
let so = 0;
for (let f = 0; f < picked.length; f++) {
  const d = picked[f].img.data;
  for (let p = (f * 7) % STEP; p < px; p += STEP) { sample[so++] = d[p * 4]; sample[so++] = d[p * 4 + 1]; sample[so++] = d[p * 4 + 2]; sample[so++] = 255; }
}
const palette = quantize(sample.subarray(0, so), 255);
while (palette.length < 256) { palette.push([0, 0, 0]); }
const colours = palette.slice(0, 255);

const gif = GIFEncoder();
let prev = null;
for (const f of picked) {
  const index = applyPalette(f.img.data, colours);
  const out = Uint8Array.from(index);
  if (prev) { for (let p = 0; p < out.length; p++) { if (index[p] === prev[p]) { out[p] = 255; } } }
  gif.writeFrame(out, f.img.width, f.img.height, { palette, delay: Math.max(60, f.delay), transparent: !!prev, transparentIndex: 255, dispose: 1 });
  prev = index;
}
gif.finish();
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, gif.bytes());
console.log(`wrote ${out}: ${picked.length} frames, ${(fs.statSync(out).size / 1024 / 1024).toFixed(2)} MB`);
