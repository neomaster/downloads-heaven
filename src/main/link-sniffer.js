'use strict';

/**
 * Identificação de links.
 *
 * Três responsabilidades, todas sem dependência de Electron (rodam também no
 * sidecar do Tauri):
 *
 *   1. classify(url)          — reconhece protocolo, nome de arquivo, extensão
 *                               e categoria (vídeo, áudio, imagem, arquivo
 *                               compactado, documento, programa, legenda,
 *                               stream HLS/DASH, torrent, magnet, metalink).
 *   2. extractLinks(html, base) — varre um HTML e devolve todos os links
 *                               (âncoras, mídias, srcset, meta og:, e URLs
 *                               absolutas embutidas em JavaScript).
 *   3. sniff(pageUrl, opts)   — baixa a página (ou recebe o HTML já pronto,
 *                               vindo da extensão do navegador, o que preserva
 *                               sessão/JS) e devolve a lista classificada,
 *                               opcionalmente sondando tamanho e tipo real.
 *
 * Também expõe parseLinks(texto) para colagens em lote e área de transferência.
 */

const { request, probe, H2Pool } = require('./protocols/http');
const { agentFor, proxyFromSettings } = require('./proxy');

// ---------------------------------------------------------------- categorias

const KINDS = {
  // Vídeo: contêineres e formatos comuns (alinhado à extensão media-filter.js)
  video: [
    'mp4', 'm4v', 'm4s', 'mkv', 'webm', 'mov', 'qt', 'avi', 'flv', 'f4v', 'f4p',
    'wmv', 'asf', 'mpg', 'mpeg', 'mpe', 'mp2', 'mpv', 'm2v', 'm2t', 'm2ts', 'mts',
    'ts', 'vob', 'ogv', '3gp', '3g2', 'rm', 'rmvb', 'divx', 'xvid', 'hevc',
    'h264', 'h265', 'y4m', 'amv', 'mxf', 'nut', 'nsv', 'dv', 'tod', 'mod',
    'mjpeg', 'mjp', 'ifo', 'bdmv'
  ],
  audio: ['mp3', 'flac', 'wav', 'aac', 'ogg', 'oga', 'opus', 'm4a', 'wma', 'aiff', 'ape', 'mid', 'midi', 'weba', 'ac3', 'eac3', 'dts'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'tiff', 'tif', 'ico', 'avif', 'heic', 'jfif'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'tgz', 'zst', 'lz', 'lzma', 'cab', 'arj', 'iso', 'img'],
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'txt', 'csv', 'epub', 'mobi', 'djvu', 'json', 'xml'],
  program: ['exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'appimage', 'apk', 'bat', 'sh', 'jar', 'snap', 'flatpak'],
  subtitle: ['srt', 'vtt', 'ass', 'ssa', 'sub', 'idx'],
  // Playlists M3U/M3U8 e manifests
  stream: ['m3u8', 'm3u', 'mpd', 'f4m', 'ism', 'isml', 'ismc'],
  torrent: ['torrent'],
  metalink: ['metalink', 'meta4'],
  page: ['html', 'htm', 'xhtml', 'php', 'asp', 'aspx', 'jsp', 'cgi']
};

// extensão -> categoria (índice invertido)
const EXT_KIND = (() => {
  const m = new Map();
  for (const [kind, exts] of Object.entries(KINDS)) for (const e of exts) m.set(e, kind);
  return m;
})();

// tipos MIME -> categoria (usado quando a URL não tem extensão)
function kindFromMime(mime) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!m) return null;
  if (m === 'application/vnd.apple.mpegurl' || m === 'application/x-mpegurl' || m === 'audio/mpegurl' ||
      m === 'audio/x-mpegurl' || m === 'application/mpegurl') return 'stream';
  if (m === 'application/dash+xml' || m === 'application/vnd.ms-sstr+xml') return 'stream';
  if (m === 'application/x-bittorrent') return 'torrent';
  if (m === 'application/metalink+xml' || m === 'application/metalink4+xml') return 'metalink';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('image/')) return 'image';
  if (m === 'text/html' || m === 'application/xhtml+xml') return 'page';
  if (m === 'application/zip' || m === 'application/x-rar-compressed' || m === 'application/x-7z-compressed' ||
      m === 'application/gzip' || m === 'application/x-tar') return 'archive';
  if (m === 'application/pdf' || m.startsWith('text/')) return 'document';
  if (m === 'application/octet-stream') return 'other';
  return null;
}

const SUPPORTED_SCHEME = /^(https?|ftps?|sftp|magnet):/i;
const SKIP_SCHEME = /^(javascript|mailto|tel|data|blob|about|chrome|chrome-extension|moz-extension|file|ws|wss|sms|intent):/i;

/** Extensão (minúscula, sem ponto) do caminho de uma URL. */
function extOf(pathname) {
  const base = String(pathname || '').split('/').pop() || '';
  const i = base.lastIndexOf('.');
  if (i <= 0 || i === base.length - 1) return '';
  const ext = base.slice(i + 1).toLowerCase();
  return /^[a-z0-9]{1,9}$/.test(ext) ? ext : '';
}

/** Domínio-base ("cdn.site.com" -> "site.com"), para comparar mesmo site. */
function baseDomain(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  return parts.length <= 2 ? parts.join('.') : parts.slice(-2).join('.');
}

/**
 * Mesmo site? Considera subdomínios equivalentes — os arquivos quase sempre
 * moram num CDN (cdn.site.com) enquanto a página está em www.site.com.
 */
function sameSite(a, b) {
  if (!a || !b) return true;
  return a === b || baseDomain(a) === baseDomain(b);
}

/** Decodifica %XX sem lançar em sequências inválidas. */
function softDecode(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

/**
 * Classifica uma URL. Nunca lança: URLs inválidas voltam com kind 'invalid'.
 * @param {string} urlStr
 * @param {{mime?:string, filename?:string, size?:number}} [hint]
 */
function classify(urlStr, hint = {}) {
  const raw = String(urlStr || '').trim();
  const out = {
    url: raw, protocol: '', host: '', filename: '', ext: '',
    kind: 'invalid', size: Number(hint.size) || 0, mime: hint.mime || ''
  };
  if (!raw) return out;

  // magnet: não tem caminho — o nome sai do parâmetro dn
  if (/^magnet:/i.test(raw)) {
    out.protocol = 'magnet';
    out.kind = 'magnet';
    const dn = /[?&]dn=([^&]*)/i.exec(raw);
    out.filename = dn ? softDecode(dn[1].replace(/\+/g, ' ')) : 'magnet';
    const xt = /[?&]xt=urn:btih:([a-z0-9]+)/i.exec(raw);
    out.host = xt ? xt[1].toLowerCase() : '';
    return out;
  }

  let u;
  try { u = new URL(raw); } catch (_) { return out; }
  out.protocol = u.protocol.replace(':', '').toLowerCase();
  out.host = u.hostname;
  if (!SUPPORTED_SCHEME.test(u.protocol)) { out.kind = 'unsupported'; return out; }

  out.ext = extOf(u.pathname);
  // Playlists m3u/m3u8 em query ou path sem extensão “limpa”
  if (!out.ext || out.ext === 'php' || out.ext === 'asp' || out.ext === 'aspx' || out.ext === 'jsp') {
    if (/\.m3u8\b|playlist\.m3u8|master\.m3u8|[?&](format|type|ext)=m3u8\b/i.test(raw)) out.ext = 'm3u8';
    else if (/\.m3u\b|[?&](format|type|ext)=m3u\b/i.test(raw)) out.ext = 'm3u';
    else if (/\.mpd\b|\/manifest(\.mpd)?(\?|$)/i.test(raw)) out.ext = 'mpd';
  }
  out.filename = hint.filename ||
    softDecode((u.pathname.split('/').filter(Boolean).pop() || '')) ||
    (u.hostname + '.html');

  out.kind = EXT_KIND.get(out.ext) || kindFromMime(hint.mime) || (out.ext ? 'other' : 'page');
  // Fallback: MIME video/* ou padrões de CDN de vídeo
  if (out.kind === 'page' || out.kind === 'other') {
    if (kindFromMime(hint.mime) === 'video') out.kind = 'video';
    else if (/\/videoplayback\b|googlevideo\.com|[?&]mime=video(%2F|\/)/i.test(raw)) out.kind = 'video';
  }
  return out;
}

// ------------------------------------------------------------- extração HTML

const MAX_HTML = 8 * 1024 * 1024;   // não varre páginas absurdas
const MAX_LINKS = 5000;

const RE_BASE = /<base\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)/i;
const RE_TITLE = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i;
const RE_ANCHOR = /<a\b([^>]{0,2000})>([\s\S]{0,500}?)<\/a>/gi;
const RE_ATTR_URL = /\b(?:href|src|data-src|data-href|data-url|data-file|data-video|poster|content|action)\s*=\s*(?:"([^"]{1,4000})"|'([^']{1,4000})'|([^\s"'<>]{1,4000}))/gi;
const RE_SRCSET = /\bsrcset\s*=\s*(?:"([^"]{1,8000})"|'([^']{1,8000})')/gi;
const RE_ABS_JS = /(?:https?:)?\/\/[^\s"'<>\\)\]}]{4,2000}/g;
const RE_MAGNET = /magnet:\?[^\s"'<>\\)\]}]{1,2000}/gi;
const RE_TAG = /<[^>]{0,2000}>/g;

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d{1,6});/g, (_m, d) => { const n = +d; return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : _m; });
}

/**
 * Extrai todos os links de um HTML, resolvendo relativos contra `baseUrl`
 * (respeitando <base href>). Devolve [{url, text}] sem duplicatas, na ordem
 * em que aparecem.
 */
function extractLinks(html, baseUrl) {
  const src = String(html || '').slice(0, MAX_HTML);
  const seen = new Map();

  let base = baseUrl || '';
  const bm = RE_BASE.exec(src);
  if (bm) { try { base = new URL(decodeEntities(bm[1]), baseUrl || undefined).href; } catch (_) {} }

  const push = (value, text) => {
    if (seen.size >= MAX_LINKS) return;
    let v = decodeEntities(String(value || '')).trim().replace(/^\s+|\s+$/g, '');
    if (!v || v.startsWith('#') || SKIP_SCHEME.test(v)) return;
    let abs;
    if (/^magnet:/i.test(v)) abs = v;
    else {
      try { abs = new URL(v, base || undefined).href; } catch (_) { return; }
      if (!SUPPORTED_SCHEME.test(abs)) return;
    }
    const key = abs.replace(/#.*$/, '');
    if (seen.has(key)) {
      if (text && !seen.get(key).text) seen.get(key).text = text;
      return;
    }
    seen.set(key, { url: key, text: text || '' });
  };

  // 1) âncoras (guardam também o texto visível, útil na UI)
  let m;
  RE_ANCHOR.lastIndex = 0;
  while ((m = RE_ANCHOR.exec(src))) {
    const attrs = m[1];
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/i.exec(attrs);
    if (!href) continue;
    const text = decodeEntities(m[2].replace(RE_TAG, ' ')).replace(/\s+/g, ' ').trim().slice(0, 120);
    push(href[1] ?? href[2] ?? href[3], text);
  }

  // 2) demais atributos com URL (img/video/source/iframe/meta og:/embed…)
  RE_ATTR_URL.lastIndex = 0;
  while ((m = RE_ATTR_URL.exec(src))) push(m[1] ?? m[2] ?? m[3], '');

  // 3) srcset: "url 1x, url 2x"
  RE_SRCSET.lastIndex = 0;
  while ((m = RE_SRCSET.exec(src))) {
    for (const part of String(m[1] ?? m[2] ?? '').split(',')) {
      const first = part.trim().split(/\s+/)[0];
      if (first) push(first, '');
    }
  }

  // 4) URLs absolutas embutidas em JavaScript/JSON (players costumam esconder
  //    aí o .m3u8/.mp4 real)
  RE_ABS_JS.lastIndex = 0;
  while ((m = RE_ABS_JS.exec(src))) {
    let v = m[0].replace(/\\+$/, '').replace(/[.,;:]+$/, '');
    if (v.startsWith('//')) {
      // "//host/x" só é protocol-relative se não for o resto de outro esquema:
      // em "file:///etc/passwd" ou "chrome://settings" o "//" vem depois de ":".
      if (src[m.index - 1] === ':') continue;
      v = (base.startsWith('http:') ? 'http:' : 'https:') + v;
    }
    push(v, '');
  }

  // 5) magnet links em texto
  RE_MAGNET.lastIndex = 0;
  while ((m = RE_MAGNET.exec(src))) push(m[0], '');

  return Array.from(seen.values());
}

/** Título da página, se houver. */
function extractTitle(html) {
  const m = RE_TITLE.exec(String(html || '').slice(0, 65536));
  return m ? decodeEntities(m[1].replace(RE_TAG, ' ')).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

/** Extrai links de texto solto (colagem em lote, área de transferência). */
function parseLinks(text) {
  const out = new Map();
  const src = String(text || '').slice(0, MAX_HTML);
  const push = (v) => {
    const c = classify(v);
    if (c.kind !== 'invalid' && c.kind !== 'unsupported' && !out.has(c.url)) out.set(c.url, c.url);
  };
  for (const line of src.split(/[\r\n\t ,;]+/)) {
    const v = line.trim().replace(/^[('"[<{]+/, '').replace(/[.,;:'")\]>}]+$/, '');
    if (SUPPORTED_SCHEME.test(v)) push(v);
  }
  let m;
  RE_MAGNET.lastIndex = 0;
  while ((m = RE_MAGNET.exec(src))) push(m[0]);
  return Array.from(out.values());
}

// -------------------------------------------------------------- filtros

/**
 * Filtra links classificados.
 * @param {Array} links  saída de sniff()/classify()
 * @param {{kinds?:string[], exts?:string[], include?:string, exclude?:string,
 *          minSize?:number, maxSize?:number, sameHost?:boolean, host?:string}} f
 */
function filterLinks(links, f = {}) {
  let re = null, reX = null;
  try { if (f.include) re = new RegExp(f.include, 'i'); } catch (_) {}
  try { if (f.exclude) reX = new RegExp(f.exclude, 'i'); } catch (_) {}
  const kinds = f.kinds && f.kinds.length ? new Set(f.kinds) : null;
  const exts = f.exts && f.exts.length
    ? new Set(f.exts.map(e => String(e).replace(/^\./, '').toLowerCase()))
    : null;

  return (links || []).filter(l => {
    if (kinds && !kinds.has(l.kind)) return false;
    if (exts && !exts.has(l.ext)) return false;
    if (f.sameHost && f.host && l.host && !sameSite(l.host, f.host)) return false;
    if (f.minSize && l.size && l.size < f.minSize) return false;
    if (f.maxSize && l.size && l.size > f.maxSize) return false;
    const hay = l.url + ' ' + (l.text || '') + ' ' + (l.filename || '');
    if (re && !re.test(hay)) return false;
    if (reX && reX.test(hay)) return false;
    return true;
  });
}

// -------------------------------------------------------------- varredura

function agentFrom(settings, urlStr) {
  const px = proxyFromSettings(settings);
  if (!px) return null;
  try { return agentFor(px, /^https:/i.test(urlStr)); } catch (_) { return null; }
}

/** Lê o corpo de uma resposta com teto de bytes. */
function readBody(stream, limit, abort) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    stream.on('data', (c) => {
      chunks.push(c); len += c.length;
      if (len >= limit) { try { abort(); } catch (_) {} stream.destroy(); }
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('close', () => resolve(Buffer.concat(chunks)));
    stream.on('error', (e) => (len ? resolve(Buffer.concat(chunks)) : reject(e)));
  });
}

/** Sonda tamanho/tipo/nome real de um link (concorrência limitada). */
async function probeLinks(links, opts = {}) {
  const limit = Math.max(1, Math.min(16, opts.concurrency || 6));
  const settings = opts.settings || {};
  const pool = new H2Pool();
  let i = 0;
  const worker = async () => {
    while (i < links.length) {
      const l = links[i++];
      if (l.kind === 'magnet' || !/^https?:/i.test(l.url)) continue;
      try {
        const r = await Promise.race([
          probe(l.url, pool, { agent: agentFrom(settings, l.url), extraHeaders: opts.headers || {} }),
          new Promise((_r, rej) => setTimeout(() => rej(new Error('timeout')), opts.timeoutMs || 8000))
        ]);
        if (r.size) l.size = r.size;
        if (r.filename) l.filename = r.filename;
        l.ranges = Boolean(r.ranges);
        l.finalUrl = r.finalUrl;
        if (l.kind === 'other' || l.kind === 'page') {
          const k = EXT_KIND.get(extOf(new URL(r.finalUrl).pathname));
          if (k) l.kind = k;
        }
      } catch (_) { l.probeError = true; }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  try { pool.destroy(); } catch (_) {}
  return links;
}

/**
 * Varre uma página (ou um HTML já fornecido) e devolve os links classificados.
 *
 * @param {string} pageUrl
 * @param {{html?:string, headers?:object, cookie?:string, userAgent?:string,
 *          referer?:string, settings?:object, probe?:boolean, filter?:object,
 *          maxBytes?:number}} opts
 * @returns {Promise<{page:string,title:string,total:number,links:Array}>}
 */
async function sniff(pageUrl, opts = {}) {
  const url = String(pageUrl || '').trim();
  if (!url) throw new Error('URL da página ausente');

  let html = opts.html;
  let finalUrl = url;
  let title = '';

  if (html == null) {
    if (!/^https?:/i.test(url)) throw new Error('Só é possível varrer páginas HTTP/HTTPS');
    const headers = { ...(opts.headers || {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.userAgent) headers['user-agent'] = opts.userAgent;
    if (opts.referer) headers.referer = opts.referer;
    headers.accept = headers.accept || 'text/html,application/xhtml+xml,*/*;q=0.8';

    const res = await request(url, headers, null, { agent: agentFrom(opts.settings, url) });
    finalUrl = res.u.href;
    if (res.status >= 400) { try { res.abort(); } catch (_) {} throw new Error('HTTP ' + res.status); }

    const ctype = String(res.headers['content-type'] || '');
    if (!/text\/html|xhtml|text\/plain|application\/xml|text\/xml/i.test(ctype)) {
      // não é uma página: o próprio endereço é o arquivo
      try { res.abort(); } catch (_) {}
      const one = classify(finalUrl, { mime: ctype, size: Number(res.headers['content-length']) || 0 });
      return { page: finalUrl, title: '', total: 1, links: [one] };
    }
    const buf = await readBody(res.stream, Math.min(opts.maxBytes || MAX_HTML, MAX_HTML), res.abort);
    html = buf.toString('utf8');
  }

  title = extractTitle(html);
  const raw = extractLinks(html, finalUrl);
  let links = raw.map(l => {
    const c = classify(l.url);
    c.text = l.text;
    return c;
  }).filter(l => l.kind !== 'invalid' && l.kind !== 'unsupported');

  const total = links.length;
  if (opts.filter) {
    let host = '';
    try { host = new URL(finalUrl).hostname; } catch (_) {}
    links = filterLinks(links, { ...opts.filter, host });
  }
  if (opts.probe) await probeLinks(links, opts);

  return { page: finalUrl, title, total, links };
}

module.exports = {
  classify, extractLinks, extractTitle, parseLinks, filterLinks, probeLinks, sniff,
  KINDS, EXT_KIND, extOf, kindFromMime, baseDomain, sameSite
};
