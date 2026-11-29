'use strict';

const { safeName } = require('../safe-path');

/**
 * Captura de mídia HLS (.m3u8) — streams do tipo usado por players web.
 *
 * - Lê o playlist mestre, escolhe a maior resolução (maior BANDWIDTH)
 * - Baixa todos os segmentos .ts/.m4s (com proxy e cabeçalhos customizados)
 * - Concatena num único arquivo e, se o ffmpeg estiver disponível, remuxa
 *   para .mp4 (container limpo); caso contrário entrega o .ts concatenado
 * - Descriptografa AES-128 quando o playlist declara #EXT-X-KEY
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { execFile, spawnSync } = require('child_process');
const httpProto = require('./http');
const { agentFor, proxyFromSettings } = require('../proxy');

function absUrl(ref, base) {
  const u = new URL(ref, base);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Esquema não permitido em playlist HLS: ' + u.protocol);
  }
  return u.href;
}

async function fetchText(url, reqOpts) {
  const res = await httpProto.request(url, {}, null, reqOpts);
  if (res.status >= 400) throw new Error('HTTP ' + res.status + ' ao ler playlist');
  let data = '';
  for await (const chunk of res.stream) data += chunk;
  return data;
}

async function fetchBuffer(url, reqOpts) {
  const res = await httpProto.request(url, {}, null, reqOpts);
  if (res.status >= 400) throw new Error('HTTP ' + res.status + ' no segmento');
  const chunks = [];
  for await (const c of res.stream) chunks.push(c);
  return Buffer.concat(chunks);
}

/** Escolhe a melhor variante de um playlist mestre; devolve a URL da media playlist. */
function pickVariant(masterText, baseUrl) {
  const lines = masterText.split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
      const bw = Number((/BANDWIDTH=(\d+)/.exec(lines[i]) || [])[1] || 0);
      const uri = (lines[i + 1] || '').trim();
      if (uri && !uri.startsWith('#') && (!best || bw > best.bw)) best = { bw, uri };
    }
  }
  return best ? absUrl(best.uri, baseUrl) : null;
}

/** Extrai segmentos e chave AES-128 (se houver) de uma media playlist. */
function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let key = null; // { uri, iv }
  let seq = 0;
  const seqMatch = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text);
  if (seqMatch) seq = Number(seqMatch[1]);
  let idx = seq;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-KEY')) {
      const method = (/METHOD=([^,]+)/.exec(line) || [])[1];
      if (method && method !== 'NONE') {
        const uri = (/URI="([^"]+)"/.exec(line) || [])[1];
        const ivHex = (/IV=0x([0-9a-fA-F]+)/.exec(line) || [])[1];
        key = { uri: uri ? absUrl(uri, baseUrl) : null, iv: ivHex ? Buffer.from(ivHex, 'hex') : null };
      } else {
        key = null;
      }
    } else if (line && !line.startsWith('#')) {
      segments.push({ url: absUrl(line, baseUrl), key, seq: idx++ });
    }
  }
  return { segments };
}

let _ffmpeg = null;
function hasFfmpeg() {
  if (_ffmpeg === null) {
    try { _ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0; } catch (_) { _ffmpeg = false; }
  }
  return _ffmpeg;
}

function remux(tsPath, mp4Path) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-i', tsPath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', mp4Path],
      (err) => err ? reject(err) : resolve());
  });
}

async function start(t, ctx) {
  const settings = ctx.settings || {};
  const proxyUrl = proxyFromSettings(settings);
  const reqOpts = {
    agent: proxyUrl ? agentFor(proxyUrl, /^https:/i.test(t.url)) : null,
    extraHeaders: httpProto.buildHeaders(t)
  };

  let aborted = false;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    let mediaUrl = t.url;
    let text = await fetchText(mediaUrl, reqOpts);
    if (/#EXT-X-STREAM-INF/.test(text)) {
      const variant = pickVariant(text, mediaUrl);
      if (!variant) throw new Error('Playlist mestre sem variantes utilizáveis');
      mediaUrl = variant;
      text = await fetchText(mediaUrl, reqOpts);
    }
    const { segments } = parseMedia(text, mediaUrl);
    if (!segments.length) throw new Error('Nenhum segmento no playlist HLS');

    const rawBase = (t.filename || (path.basename(new URL(t.url).pathname).replace(/\.m3u8$/i, '')) || 'video');
    const baseName = safeName(rawBase, 'video').replace(/\.(ts|mp4)$/i, '');
    await fsp.mkdir(t.destDir, { recursive: true });
    const tsPath = path.join(t.destDir, baseName + '.ts');
    const out = fs.createWriteStream(tsPath);

    // total é desconhecido a priori; estimamos pelo progresso de segmentos
    ctx.onProgress({ filename: baseName + (hasFfmpeg() ? '.mp4' : '.ts'), destPath: tsPath, size: 0 });

    const keyCache = new Map();
    let written = 0;
    for (let i = 0; i < segments.length; i++) {
      if (aborted) throw new Error('interrompido');
      const seg = segments[i];
      let buf = await fetchBuffer(seg.url, reqOpts);
      if (ctx.bucket) await ctx.bucket.take(buf.length);

      if (seg.key && seg.key.uri) {
        let keyBuf = keyCache.get(seg.key.uri);
        if (!keyBuf) { keyBuf = await fetchBuffer(seg.key.uri, reqOpts); keyCache.set(seg.key.uri, keyBuf); }
        const iv = seg.key.iv || Buffer.concat([Buffer.alloc(12), Buffer.from([0, 0, 0, seg.seq >>> 0])]).subarray(0, 16);
        const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
        buf = Buffer.concat([decipher.update(buf), decipher.final()]);
      }

      if (!out.write(buf)) await new Promise(r => out.once('drain', r));
      written += buf.length;
      // progresso por fração de segmentos + bytes acumulados como "tamanho vivo"
      ctx.onProgress({
        transferred: written,
        size: Math.round(written / ((i + 1) / segments.length)),
        segmentMap: segments.map((_, k) => (k <= i ? 1 : 0))
      });
    }
    await new Promise(r => out.end(r));
    if (aborted) throw new Error('interrompido');

    // remux para .mp4 quando possível
    if (hasFfmpeg()) {
      const mp4Path = path.join(t.destDir, baseName + '.mp4');
      try {
        await remux(tsPath, mp4Path);
        await fsp.unlink(tsPath).catch(() => {});
        ctx.onProgress({ destPath: mp4Path, filename: baseName + '.mp4', transferred: written, size: written });
      } catch (_) {
        ctx.onProgress({ destPath: tsPath, filename: baseName + '.ts' }); // mantém o .ts se o remux falhar
      }
    } else {
      ctx.onProgress({ destPath: tsPath, transferred: written, size: written });
    }
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; };
  return { done, pause: stop, cancel: stop };
}

module.exports = { start, pickVariant, parseMedia };
