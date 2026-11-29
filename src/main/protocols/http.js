'use strict';

/**
 * Motor de download HTTP/HTTPS do Downloads Heaven.
 *
 * - HTTP/1.1 e HTTPS (módulos nativos http/https)
 * - HTTP/2 com negociação automática via ALPN (módulo nativo http2)
 * - HTTP/3 (QUIC) delegado ao curl quando disponível (curl --http3)
 * - Download segmentado multi-conexão (Range requests)
 * - Retomada de downloads via arquivo de metadados .dh.json
 * - Lista de espelhos (mirrors) com failover — usado pelo Metalink
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const http2 = require('http2');
const tls = require('tls');
const { spawn, execFile } = require('child_process');

const { safeName, safeDecode } = require('../safe-path');

const MAX_REDIRECTS = 10;
const USER_AGENT = 'DownloadsHeaven/1.0';

function mirrorsFirst(t) { return (t.mirrors && t.mirrors[0]) || t.url || ''; }

/**
 * Monta os cabeçalhos customizados da transferência a partir de:
 *  t.headers  -> objeto { Nome: valor } (ou string "Nome: valor" por linha)
 *  t.cookie, t.referer, t.userAgent
 *  t.auth     -> { type:'basic', user, pass } | { type:'bearer', token }
 */
function buildHeaders(t) {
  const h = {};
  if (t.headers && typeof t.headers === 'object') {
    for (const [k, v] of Object.entries(t.headers)) if (v != null && v !== '') h[k.toLowerCase()] = String(v);
  } else if (typeof t.headers === 'string') {
    for (const line of t.headers.split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  if (t.cookie) h.cookie = t.cookie;
  if (t.referer) h.referer = t.referer;
  if (t.userAgent) h['user-agent'] = t.userAgent;
  if (t.auth && t.auth.type === 'basic') {
    h.authorization = 'Basic ' + Buffer.from(`${t.auth.user || ''}:${t.auth.pass || ''}`).toString('base64');
  } else if (t.auth && t.auth.type === 'bearer' && t.auth.token) {
    h.authorization = 'Bearer ' + t.auth.token;
  }
  return h;
}

// ---------------------------------------------------------------- utilitários

function metaPath(destPath) { return destPath + '.dh.json'; }

function filenameFromResponse(u, headers) {
  const cd = headers['content-disposition'];
  if (cd) {
    const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
    if (m) return safeName(m[1].replace(/"/g, '').trim());
  }
  const base = path.basename(safeDecode(u.pathname)) || 'download';
  return safeName(base === '/' ? 'download' : base);
}

function detectAlpn(u) {
  return new Promise((resolve) => {
    if (u.protocol !== 'https:') return resolve('http/1.1');
    const socket = tls.connect({
      host: u.hostname,
      port: Number(u.port) || 443,
      servername: u.hostname,
      ALPNProtocols: ['h2', 'http/1.1']
    }, () => {
      const proto = socket.alpnProtocol;
      socket.destroy();
      resolve(proto === 'h2' ? 'h2' : 'http/1.1');
    });
    socket.setTimeout(8000, () => { socket.destroy(); resolve('http/1.1'); });
    socket.on('error', () => resolve('http/1.1'));
  });
}

let _curlHttp3 = null;
function curlSupportsHttp3() {
  if (_curlHttp3 !== null) return Promise.resolve(_curlHttp3);
  return new Promise((resolve) => {
    execFile('curl', ['--version'], (err, stdout) => {
      _curlHttp3 = !err && /\bHTTP3\b/.test(stdout || '');
      resolve(_curlHttp3);
    });
  });
}

// -------------------------------------------------------------- requisições

/** Pool de sessões HTTP/2 (uma sessão por origem, múltiplos streams). */
class H2Pool {
  constructor() { this.sessions = new Map(); }

  _session(origin) {
    let s = this.sessions.get(origin);
    if (!s || s.closed || s.destroyed) {
      s = http2.connect(origin);
      s.on('error', () => {});
      this.sessions.set(origin, s);
    }
    return s;
  }

  request(u, headers) {
    return new Promise((resolve, reject) => {
      const session = this._session(u.origin);
      const req = session.request({
        ':method': 'GET',
        ':path': u.pathname + u.search,
        'user-agent': USER_AGENT,
        ...headers
      });
      req.on('response', (h) => {
        resolve({ status: h[':status'], headers: h, stream: req, abort: () => req.close(http2.constants.NGHTTP2_CANCEL) });
      });
      req.on('error', reject);
    });
  }

  destroy() {
    for (const s of this.sessions.values()) s.destroy();
    this.sessions.clear();
  }
}

function h1Request(u, headers, agent) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http;
    const options = { method: 'GET', headers: { 'user-agent': USER_AGENT, ...headers } };
    if (agent) options.agent = agent;
    const req = mod.request(u, options, (res) => {
      resolve({ status: res.statusCode, headers: res.headers, stream: res, abort: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Faz uma requisição GET seguindo redirects. Retorna { u, status, headers, stream, abort }.
 * opts: { agent, extraHeaders } — proxy e cabeçalhos customizados (cookies, referer, auth…).
 * Quando há proxy, força HTTP/1.1 (o pool h2 não passa pelo agente).
 */
async function request(urlStr, headers, h2pool, opts = {}) {
  let u = new URL(urlStr);
  const merged = { ...(opts.extraHeaders || {}), ...headers };
  const agent = opts.agent || null;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const useH2 = (u.protocol === 'https:' && h2pool && !agent) ? (await detectAlpn(u)) === 'h2' : false;
    const res = useH2 ? await h2pool.request(u, merged) : await h1Request(u, merged, agent);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      res.abort();
      u = new URL(res.headers.location, u);
      continue;
    }
    return { u, ...res, alpn: useH2 ? 'h2' : 'http/1.1' };
  }
  throw new Error('Excesso de redirecionamentos');
}

/**
 * Sonda a URL: tamanho, suporte a Range, nome do arquivo e URL final.
 */
async function probe(urlStr, h2pool, opts = {}) {
  const res = await request(urlStr, { range: 'bytes=0-0' }, h2pool, opts);
  const { status, headers, abort, u } = res;
  abort();
  if (status >= 400) throw new Error('HTTP ' + status);

  let size = 0;
  let ranges = false;
  if (status === 206) {
    ranges = true;
    const m = /bytes \d+-\d+\/(\d+)/.exec(headers['content-range'] || '');
    if (m) size = Number(m[1]);
  } else {
    size = Number(headers['content-length'] || 0);
    ranges = (headers['accept-ranges'] === 'bytes');
  }
  return {
    finalUrl: u.href,
    size,
    ranges,
    etag: headers.etag || null,
    filename: filenameFromResponse(u, headers),
    alpn: res.alpn
  };
}

// ------------------------------------------------------------------- engine

async function loadOrInitMeta(destPath, info, segCount) {
  try {
    const meta = JSON.parse(await fsp.readFile(metaPath(destPath), 'utf8'));
    if (meta.size === info.size && (!info.etag || meta.etag === info.etag)) return meta;
  } catch (_) { /* sem meta anterior */ }

  const segments = [];
  const n = Math.max(1, Math.min(segCount, Math.ceil(info.size / (256 * 1024)) || 1));
  const chunk = Math.ceil(info.size / n);
  for (let i = 0; i < n; i++) {
    const start = i * chunk;
    const end = Math.min(info.size - 1, start + chunk - 1);
    if (start > end) break;
    segments.push({ start, end, written: 0 });
  }
  return { size: info.size, etag: info.etag, segments };
}

async function startDownload(t, ctx) {
  const settings = ctx.settings || {};

  // Real-Debrid: desbloqueia hosters antes do download segmentado
  const rd = require('./realdebrid');
  if (rd.shouldUse(settings, t) && settings.realDebridToken) {
    try {
      ctx.onProgress({ status: 'downloading', note: 'Real-Debrid…' });
      const unlocked = await rd.maybeUnrestrict(settings.realDebridToken, t.url, {
        smart: settings.realDebridSmart !== false,
        password: t.rdPassword || settings.realDebridPassword || undefined
      });
      if (unlocked && unlocked.download) {
        t.url = unlocked.download;
        if (unlocked.filename && !t.filename) t.filename = unlocked.filename;
        if (unlocked.filesize) t.size = unlocked.filesize;
        t._viaRealDebrid = true;
        ctx.onProgress({
          filename: t.filename || unlocked.filename,
          size: unlocked.filesize || t.size,
          note: 'Real-Debrid · ' + (unlocked.host || 'ok')
        });
      }
    } catch (err) {
      // Auth/premium: falha explícita; hoster unsupported já devolve null
      if (err && (err.code === 'rd.auth' || err.code === 'rd.premium')) throw err;
      if (err && err.status === 401) throw err;
      // demais: tenta download direto
    }
  }

  // HTTP/3 via curl, quando habilitado e disponível
  if (settings.preferHttp3 && await curlSupportsHttp3()) {
    try {
      return await startCurlHttp3(t, ctx);
    } catch (_) { /* fallback para o motor nativo */ }
  }

  // proxy + cabeçalhos customizados (cookies, referer, auth, user-agent…)
  const { agentFor, proxyFromSettings } = require('../proxy');
  const proxyUrl = proxyFromSettings(settings);
  const isTls = /^https:/i.test(mirrorsFirst(t));
  const reqOpts = {
    agent: proxyUrl ? agentFor(proxyUrl, isTls) : null,
    extraHeaders: buildHeaders(t)
  };

  const h2pool = new H2Pool();
  const mirrors = (t.mirrors && t.mirrors.length) ? t.mirrors.slice() : [t.url];
  let aborted = false;
  const activeStreams = new Set();

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    const info = await probe(mirrors[0], h2pool, reqOpts);
    const filename = safeName(t.filename || info.filename);
    const destPath = path.join(t.destDir, filename);
    await fsp.mkdir(t.destDir, { recursive: true });
    ctx.onProgress({ filename, destPath, size: info.size });

    // ---- caso sem suporte a Range ou tamanho desconhecido: stream único ----
    if (!info.ranges || !info.size) {
      const res = await request(info.finalUrl, {}, h2pool, reqOpts);
      if (res.status >= 400) throw new Error('HTTP ' + res.status);
      activeStreams.add(res);
      const out = fs.createWriteStream(destPath);
      let got = 0;
      for await (const chunkData of res.stream) {
        if (aborted) { res.abort(); break; }
        if (ctx.bucket) await ctx.bucket.take(chunkData.length);
        if (!out.write(chunkData)) await new Promise(r => out.once('drain', r));
        got += chunkData.length;
        ctx.onProgress({ transferred: got });
      }
      await new Promise(r => out.end(r));
      if (aborted) throw new Error('interrompido');
      return;
    }

    // ---- download segmentado ----
    const meta = await loadOrInitMeta(destPath, info, t.segments || 8);
    const fh = await fsp.open(destPath, fs.existsSync(destPath) ? 'r+' : 'w');
    try {
      await fh.truncate(info.size);

      const report = () => {
        const transferred = meta.segments.reduce((a, s) => a + s.written, 0);
        const segmentMap = meta.segments.map(s => {
          const total = s.end - s.start + 1;
          return total > 0 ? Math.min(1, s.written / total) : 1;
        });
        ctx.onProgress({ transferred, size: info.size, segmentMap });
      };
      report();

      const saveMeta = () => fsp.writeFile(metaPath(destPath), JSON.stringify(meta)).catch(() => {});
      const metaTimer = setInterval(saveMeta, 1000);

      const runSegment = async (seg, idx) => {
        let attempts = 0;
        while (seg.written < seg.end - seg.start + 1) {
          if (aborted) throw new Error('interrompido');
          const url = mirrors[(idx + attempts) % mirrors.length];
          try {
            const from = seg.start + seg.written;
            const res = await request(url, { range: `bytes=${from}-${seg.end}` }, h2pool, reqOpts);
            if (res.status !== 206) { res.abort(); throw new Error('servidor sem suporte a Range (HTTP ' + res.status + ')'); }
            activeStreams.add(res);
            let pos = from;
            for await (const chunkData of res.stream) {
              if (aborted) { res.abort(); throw new Error('interrompido'); }
              if (ctx.bucket) await ctx.bucket.take(chunkData.length);
              await fh.write(chunkData, 0, chunkData.length, pos);
              pos += chunkData.length;
              seg.written += chunkData.length;
              report();
            }
            activeStreams.delete(res);
          } catch (err) {
            if (aborted) throw err;
            attempts++;
            if (attempts > 5 * mirrors.length) throw err;
            await new Promise(r => setTimeout(r, Math.min(15000, 500 * 2 ** Math.min(attempts, 5))));
          }
        }
      };

      try {
        await Promise.all(meta.segments.map((s, i) => runSegment(s, i)));
      } finally {
        clearInterval(metaTimer);
        await saveMeta();
      }

      // concluído: remove metadados
      await fsp.unlink(metaPath(destPath)).catch(() => {});
      ctx.onProgress({ transferred: info.size, size: info.size });
    } finally {
      await fh.close().catch(() => {});
    }
  })().then(resolveDone, rejectDone).finally(() => h2pool.destroy());

  const stop = () => {
    aborted = true;
    for (const r of activeStreams) { try { r.abort(); } catch (_) {} }
    activeStreams.clear();
  };

  return { done, pause: stop, cancel: stop };
}

// ------------------------------------------------- HTTP/3 (QUIC) via curl

async function startCurlHttp3(t, ctx) {
  const u = new URL(t.url);
  const filename = safeName(t.filename || path.basename(safeDecode(u.pathname)) || 'download');
  const destPath = path.join(t.destDir, filename);
  await fsp.mkdir(t.destDir, { recursive: true });
  ctx.onProgress({ filename, destPath });

  const args = ['--http3', '-L', '--fail', '-C', '-', '-sS', '-o', destPath, t.url];
  const child = spawn('curl', args, { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });

  const poll = setInterval(() => {
    try {
      const st = fs.statSync(destPath);
      ctx.onProgress({ transferred: st.size, destPath });
    } catch (_) { /* ainda não criado */ }
  }, 500);

  const done = new Promise((resolve, reject) => {
    child.on('close', (code) => {
      clearInterval(poll);
      if (code === 0) {
        try { ctx.onProgress({ transferred: fs.statSync(destPath).size }); } catch (_) {}
        resolve();
      } else {
        reject(new Error('curl --http3 falhou (código ' + code + '): ' + stderr.slice(0, 300)));
      }
    });
    child.on('error', reject);
  });

  const stop = () => { try { child.kill('SIGTERM'); } catch (_) {} };
  return { done, pause: stop, cancel: stop };
}

module.exports = { start: startDownload, probe, request, H2Pool, buildHeaders };
