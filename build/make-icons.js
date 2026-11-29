'use strict';

/**
 * Gera build/icon.png (512x512) e build/icon.ico (256x256 PNG embutido)
 * com a identidade do Downloads Heaven: quadrado arredondado com gradiente
 * azul e uma seta de download branca sobre uma bandeja. Sem dependências
 * externas — rasteriza com supersampling e codifica PNG via zlib.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = __dirname;
const SIZE = 1024;            // 1024 cobre os slots Retina do macOS (.icns)
const SS = 2;                 // supersampling
const W = SIZE * SS;

// ---------- rasterização ----------
const buf = new Float32Array(W * W * 4); // RGBA acumulado

function px(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= W || y >= W) return;
  const i = (y * W + x) * 4;
  const na = a + buf[i + 3] * (1 - a);
  if (na <= 0) return;
  buf[i] = (r * a + buf[i] * buf[i + 3] * (1 - a)) / na;
  buf[i + 1] = (g * a + buf[i + 1] * buf[i + 3] * (1 - a)) / na;
  buf[i + 2] = (b * a + buf[i + 2] * buf[i + 3] * (1 - a)) / na;
  buf[i + 3] = na;
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));

// distância de ponto a segmento (para cápsulas com pontas arredondadas)
function segDist(px_, py_, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy || 1;
  let t = ((px_ - ax) * dx + (py_ - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px_ - cx, py_ - cy);
}

function roundRectSDF(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  const ax = Math.max(qx, 0), ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function render() {
  const S = W;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      // fundo: quadrado arredondado com gradiente vertical (#2ea3ff -> #0d6efd)
      const d = roundRectSDF(x, y, S / 2, S / 2, S / 2, S / 2, S * 0.215);
      const cov = clamp01(0.5 - d); // borda suave ~1px
      if (cov > 0) {
        const tg = y / S;
        const r = 46 + (13 - 46) * tg;
        const g = 163 + (110 - 163) * tg;
        const b = 255 + (253 - 255) * tg;
        px(x, y, r, g, b, cov);
      }
    }
  }

  // seta de download branca + bandeja (coordenadas no espaço 512, escaladas por SS)
  const u = SS * (SIZE / 512);
  const cx = 256 * u;
  const shaftTop = 150 * u, shaftBot = 300 * u, shaftW = 30 * u;
  const headTipY = 340 * u, headHalf = 66 * u, headBackY = 274 * u;
  const trayY = 384 * u, trayHalf = 120 * u, trayW = 30 * u;
  const trayLeftX = cx - trayHalf, trayRightX = cx + trayHalf;
  const trayColTop = 330 * u;

  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let inside = false;
      // haste da seta (cápsula vertical)
      if (segDist(x, y, cx, shaftTop, cx, shaftBot) <= shaftW) inside = true;
      // cabeça da seta (triângulo apontando para baixo)
      if (!inside && y <= headTipY && y >= headBackY) {
        const frac = (headTipY - y) / (headTipY - headBackY); // 0 na ponta, 1 na base
        const halfAt = headHalf * frac;
        if (Math.abs(x - cx) <= halfAt) inside = true;
      }
      // bandeja em U (linha inferior + duas colunas curtas)
      if (!inside && segDist(x, y, trayLeftX, trayY, trayRightX, trayY) <= trayW) inside = true;
      if (!inside && segDist(x, y, trayLeftX, trayColTop, trayLeftX, trayY) <= trayW) inside = true;
      if (!inside && segDist(x, y, trayRightX, trayColTop, trayRightX, trayY) <= trayW) inside = true;

      if (inside) {
        // só desenha sobre o fundo (dentro do quadrado arredondado)
        const d = roundRectSDF(x, y, W / 2, W / 2, W / 2, W / 2, W * 0.215);
        if (d < 0) px(x, y, 255, 255, 255, 1);
      }
    }
  }
}

// downscale SSxSS -> 1x (média de caixa)
function downscale() {
  const out = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * W + (x * SS + dx)) * 4;
          r += buf[i]; g += buf[i + 1]; b += buf[i + 2]; a += buf[i + 3];
        }
      }
      const n = SS * SS;
      const o = (y * SIZE + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round((a / n) * 255);
    }
  }
  return out;
}

// ---------- codificação PNG ----------
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return (~c) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
function encodePNG(rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filtro none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit, RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// downscale RGBA para um tamanho menor (média de caixa) — para o .ico 256
function resizeRGBA(rgba, from, to) {
  const out = Buffer.alloc(to * to * 4);
  const r = from / to;
  for (let y = 0; y < to; y++) for (let x = 0; x < to; x++) {
    let R = 0, G = 0, B = 0, A = 0, n = 0;
    for (let sy = Math.floor(y * r); sy < Math.floor((y + 1) * r); sy++)
      for (let sx = Math.floor(x * r); sx < Math.floor((x + 1) * r); sx++) {
        const i = (sy * from + sx) * 4; R += rgba[i]; G += rgba[i + 1]; B += rgba[i + 2]; A += rgba[i + 3]; n++;
      }
    const o = (y * to + x) * 4;
    out[o] = Math.round(R / n); out[o + 1] = Math.round(G / n); out[o + 2] = Math.round(B / n); out[o + 3] = Math.round(A / n);
  }
  return out;
}

// ICO com uma entrada PNG 256x256 (formato Vista+)
function encodeICO(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0; entry[1] = 0;       // 0 = 256px
  entry[2] = 0; entry[3] = 0;
  entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(6 + 16, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

// ---------- executa ----------
render();
const rgba512 = downscale();
const png512 = encodePNG(rgba512, SIZE);
fs.writeFileSync(path.join(OUT, 'icon.png'), png512);

const rgba256 = resizeRGBA(rgba512, SIZE, 256);
const png256 = encodePNG(rgba256, 256);
fs.writeFileSync(path.join(OUT, 'icon.ico'), encodeICO(png256));

// ícone 128 para as extensões de navegador
const png128 = encodePNG(resizeRGBA(rgba512, SIZE, 128), 128);
for (const dir of ['chrome', 'firefox']) {
  const d = path.join(OUT, '..', 'integrations', dir);
  try { if (fs.existsSync(d)) fs.writeFileSync(path.join(d, 'icon128.png'), png128); } catch (_) {}
}

// ---------- ícones dos thumbar buttons (Windows) ----------
// Glifos brancos em fundo transparente, 32x32.
function drawGlyph(size, fn) {
  const rgba = Buffer.alloc(size * size * 4); // transparente
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (fn(x, y, size)) { const o = (y * size + x) * 4; rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255; rgba[o + 3] = 255; }
  }
  return rgba;
}
const S = 32;
const pausePng = encodePNG(drawGlyph(S, (x, y) => (y >= 7 && y <= 24) && ((x >= 9 && x <= 13) || (x >= 18 && x <= 22))), S);
const playPng = encodePNG(drawGlyph(S, (x, y) => {
  // triângulo apontando para a direita
  if (y < 7 || y > 24) return false;
  const frac = Math.min(y - 7, 24 - y) / ((24 - 7) / 2); // 0 nas pontas, 1 no meio
  const xEnd = 10 + frac * 13;
  return x >= 10 && x <= xEnd;
}), S);
fs.writeFileSync(path.join(OUT, 'thumb-pause.png'), pausePng);
fs.writeFileSync(path.join(OUT, 'thumb-play.png'), playPng);

console.log(`Ícones gerados: build/icon.png (${SIZE}), build/icon.ico (256), thumb-*.png, integrations/*/icon128.png`);
