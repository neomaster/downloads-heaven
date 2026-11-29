'use strict';

/* Downloads Heaven — script de fundo da extensão.
 *
 * O mesmo arquivo serve ao Chrome/Edge/Opera (Manifest V3, service worker) e ao
 * Firefox (Manifest V2, página de fundo). As diferenças de API são resolvidas
 * pelo shim abaixo.
 *
 * O que ele faz:
 *   1. Menus de contexto: enviar link, mídia, seleção ou a página inteira.
 *   2. Captura de downloads: intercepta o download do navegador e o entrega ao
 *      app, com cookies, referenciador e User-Agent (mantém a sessão).
 *   3. Farejador de mídia: observa as respostas e anota HLS/DASH/vídeo/áudio
 *      por aba, mostrando a contagem no emblema do ícone.
 *   4. Coletor de links: extrai o HTML já renderizado da aba e manda o app
 *      varrer — o que funciona mesmo em páginas montadas por JavaScript ou
 *      atrás de login.
 */

// O Firefox também expõe `chrome.*` no estilo de callbacks; preferi-lo mantém
// um único código para MV3 (Chrome) e MV2 (Firefox), sem misturar promessas.
// media-filter.js: Chrome MV3 via importScripts; Firefox MV2 via scripts[] no manifest.
try {
  if (typeof importScripts === 'function' && typeof self !== 'undefined' && !self.DHMediaFilter) {
    importScripts('media-filter.js');
  }
} catch (_) { /* já carregado ou ambiente sem importScripts */ }

const B = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : browser;
const MV3 = !!(B.runtime.getManifest && B.runtime.getManifest().manifest_version === 3);
const MF = (typeof self !== 'undefined' && self.DHMediaFilter) ? self.DHMediaFilter : null;

const DEFAULTS = {
  port: 47921,
  token: '',
  takeover: false,          // capturar os downloads do navegador
  takeoverMinMB: 1,         // só assume arquivos a partir deste tamanho
  takeoverExts: '',         // vazio = todas; ex.: "zip,rar,mp4,iso"
  sniffMedia: true,         // farejar mídias (HLS/DASH/vídeo)
  notify: true
};

let cfg = { ...DEFAULTS };
const mediaByTab = new Map();   // tabId -> Map(url -> {url,type,size})

// ------------------------------------------------------------------ ajudantes

function storageGet(defaults) {
  return new Promise((resolve) => {
    try { B.storage.sync.get(defaults, (v) => resolve(v || defaults)); }
    catch (_) { resolve(defaults); }
  });
}

async function loadCfg() { cfg = { ...DEFAULTS, ...(await storageGet(DEFAULTS)) }; return cfg; }

function endpoint(path) { return `http://127.0.0.1:${cfg.port || 47921}${path}`; }

async function api(path, body, method) {
  const opts = {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json' }
  };
  if (cfg.token) opts.headers['X-DH-Token'] = cfg.token;
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(endpoint(path), opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function notify(title, message) {
  if (!cfg.notify) return;
  try { B.notifications.create({ type: 'basic', iconUrl: 'icon128.png', title, message }); } catch (_) {}
}

function appOffline() { notify('Downloads Heaven', 'O app não está aberto — inicie o Downloads Heaven.'); }

/** Cookies da URL, no formato de cabeçalho ("a=1; b=2"). */
function cookiesFor(url) {
  return new Promise((resolve) => {
    try {
      B.cookies.getAll({ url }, (list) => {
        if (B.runtime.lastError || !list) return resolve('');
        resolve(list.map(c => `${c.name}=${c.value}`).join('; '));
      });
    } catch (_) { resolve(''); }
  });
}

// Injetada na aba: devolve o HTML já renderizado (inclui o que o JavaScript
// montou depois do carregamento).
function grabHtmlInPage() {
  try { return document.documentElement.outerHTML; } catch (_) { return ''; }
}

/**
 * Executa `fn` no contexto da aba e devolve o resultado.
 * MV3 usa chrome.scripting (a função é serializada); MV2 usa tabs.executeScript
 * com o código-fonte da mesma função — sem eval/new Function, que a CSP das
 * extensões proíbe.
 */
function runInTab(tabId, fn) {
  return new Promise((resolve) => {
    try {
      if (MV3 && B.scripting) {
        B.scripting.executeScript({ target: { tabId }, func: fn }, (r) => {
          resolve(r && r[0] ? r[0].result : null);
        });
      } else {
        B.tabs.executeScript(tabId, { code: '(' + fn.toString() + ')()' }, (r) => resolve(r ? r[0] : null));
      }
    } catch (_) { resolve(null); }
  });
}

// ------------------------------------------------------------ envio ao app

async function sendOne({ url, tab, filename }) {
  if (!url) return;
  try {
    const cookie = await cookiesFor(url).catch(() => '');
    const data = await api('/add', {
      url,
      filename: filename || undefined,
      referer: tab && tab.url ? tab.url : undefined,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent
    });
    notify('Downloads Heaven', data.ok ? 'Download enviado para o app.' : ('Falha: ' + (data.error || 'erro')));
  } catch (_) { appOffline(); }
}

async function sendBatch(links, tab) {
  if (!links || !links.length) { notify('Downloads Heaven', 'Nenhum link encontrado.'); return; }
  try {
    const cookie = tab && tab.url ? await cookiesFor(tab.url).catch(() => '') : '';
    const data = await api('/add-batch', {
      links: links.map(l => (typeof l === 'string' ? { url: l } : l)),
      referer: tab && tab.url ? tab.url : undefined,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent
    });
    // o app responde quantos entraram e quais foram recusados (e por quê)
    const msg = data.failed
      ? `${data.added || 0} enviado(s) · ${data.failed} recusado(s): ${(data.errors || []).map(e => e.message).slice(0, 2).join('; ')}`
      : `${data.added || 0} link(s) enviados ao app.`;
    notify('Downloads Heaven', msg);
  } catch (err) {
    if (/HTTP|token|origem/i.test(String(err && err.message))) notify('Downloads Heaven', String(err.message));
    else appOffline();
  }
}

/** Manda o app varrer a página (usando o HTML já renderizado da aba). */
async function grabPage(tab, filter) {
  if (!tab || !tab.id) return;
  try {
    const html = await runInTab(tab.id, grabHtmlInPage);
    const cookie = await cookiesFor(tab.url).catch(() => '');
    const data = await api('/grab', {
      url: tab.url,
      html: html || undefined,
      filter: filter || null,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent
    });
    notify('Downloads Heaven', `${(data.links || []).length} link(s) encontrados — escolha no app.`);
    return data;
  } catch (_) { appOffline(); }
}

// -------------------------------------------------------- menus de contexto

const MENUS = [
  { id: 'dh-link', title: 'Baixar link com Downloads Heaven', contexts: ['link'] },
  { id: 'dh-media', title: 'Baixar mídia com Downloads Heaven', contexts: ['image', 'video', 'audio'] },
  { id: 'dh-sel', title: 'Baixar links da seleção', contexts: ['selection'] },
  { id: 'dh-grab', title: 'Coletar todos os links da página', contexts: ['page', 'frame'] },
  { id: 'dh-grab-media', title: 'Coletar vídeos e M3U da página', contexts: ['page', 'frame'] },
  { id: 'dh-grab-video', title: 'Coletar só vídeos e streams (m3u/m3u8)', contexts: ['page', 'frame'] },
  { id: 'dh-grab-img', title: 'Coletar imagens da página', contexts: ['page', 'frame'] },
  { id: 'dh-page', title: 'Baixar esta página (HTML)', contexts: ['page'] }
];

function buildMenus() {
  try {
    B.contextMenus.removeAll(() => { for (const m of MENUS) B.contextMenus.create(m); });
  } catch (_) {}
}

B.runtime.onInstalled.addListener(async () => { await loadCfg(); buildMenus(); });
B.runtime.onStartup && B.runtime.onStartup.addListener(async () => { await loadCfg(); buildMenus(); });

B.contextMenus.onClicked.addListener(async (info, tab) => {
  await loadCfg();
  switch (info.menuItemId) {
    case 'dh-link': return sendOne({ url: info.linkUrl, tab });
    case 'dh-media': return sendOne({ url: info.srcUrl || info.linkUrl, tab });
    case 'dh-page': return sendOne({ url: info.pageUrl, tab });
    case 'dh-sel': {
      const urls = String(info.selectionText || '').match(/(?:https?:\/\/|magnet:\?)[^\s"'<>]+/gi) || [];
      return sendBatch(urls.map(u => ({ url: u })), tab);
    }
    case 'dh-grab': return grabPage(tab, null);
    case 'dh-grab-media': return grabPage(tab, { kinds: ['video', 'audio', 'stream'] });
    case 'dh-grab-video': return grabPage(tab, { kinds: ['video', 'stream'] });
    case 'dh-grab-img': return grabPage(tab, { kinds: ['image'] });
  }
});

// ------------------------------------------------ captura dos downloads

function extOf(name) {
  const m = /\.([a-z0-9]{1,9})(?:$|\?)/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function shouldTakeOver(item) {
  if (!cfg.takeover) return false;
  const url = item.finalUrl || item.url || '';
  if (!/^https?:/i.test(url)) return false;                  // blob:/data: não dá para repassar
  if (url.startsWith('http://127.0.0.1')) return false;      // evita laço com o próprio app
  const list = String(cfg.takeoverExts || '').split(/[,\s]+/).map(s => s.replace(/^\./, '').toLowerCase()).filter(Boolean);
  if (list.length) {
    const e = extOf(item.filename) || extOf(url);
    if (!list.includes(e)) return false;
  }
  const min = Number(cfg.takeoverMinMB || 0) * 1024 * 1024;
  // fileSize/totalBytes só é conhecido às vezes; 0 = desconhecido, deixamos passar
  const size = Number(item.fileSize || item.totalBytes || 0);
  if (min && size && size < min) return false;
  return true;
}

B.downloads && B.downloads.onCreated.addListener(async (item) => {
  await loadCfg();
  if (!shouldTakeOver(item)) return;
  const url = item.finalUrl || item.url;
  try {
    // cancela no navegador antes de tudo, para não baixar duas vezes
    B.downloads.cancel(item.id, () => { try { B.downloads.erase({ id: item.id }); } catch (_) {} });
    const cookie = await cookiesFor(url).catch(() => '');
    await api('/add', {
      url,
      filename: item.filename ? String(item.filename).split(/[\\/]/).pop() : undefined,
      referer: item.referrer || undefined,
      cookie: cookie || undefined,
      userAgent: navigator.userAgent
    });
    notify('Downloads Heaven', 'Download capturado do navegador.');
  } catch (_) {
    appOffline(); // o app não respondeu: o usuário refaz pelo navegador
  }
});

// ------------------------------------------------------ farejador de mídia
// Filtro em media-filter.js: qualquer vídeo + playlists m3u/m3u8/HLS/DASH.

const FALLBACK_MEDIA_EXT = /\.(m3u8?|mpd|mp4|m4v|m4s|webm|mkv|mov|avi|flv|f4v|wmv|mpg|mpeg|m2ts|mts|ts|3gp|ogv|rmvb|vob|mp3|m4a|aac|flac|ogg|wav|opus)(\?|#|$)/i;
const FALLBACK_MEDIA_MIME = /^(video\/|audio\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml|vnd\.ms-sstr\+xml))/i;

function classifyMedia(url, mime, size) {
  if (MF && typeof MF.classify === 'function') return MF.classify(url, mime, size);
  const byMime = FALLBACK_MEDIA_MIME.test(mime || '');
  const byExt = FALLBACK_MEDIA_EXT.test(url || '');
  const isM3u = /\.m3u8?(\?|#|$)/i.test(url || '') || /mpegurl/i.test(mime || '');
  const isTsSeg = /\.ts(\?|#|$)/i.test(url || '') && !/\.m3u8/i.test(url || '') && (Number(size) || 0) < 5 * 1024 * 1024;
  if (isTsSeg) return { match: false, skipSegment: true };
  if (!byMime && !byExt && !isM3u) return { match: false };
  const kind = isM3u || /mpegurl|dash\+xml/i.test(mime || '') ? 'stream'
    : /^video\//i.test(mime || '') || byExt ? 'video'
    : /^audio\//i.test(mime || '') ? 'audio' : 'video';
  return {
    match: true, kind, isVideo: kind === 'video' || kind === 'stream', isStream: kind === 'stream',
    isM3u, isHls: /\.m3u8/i.test(url || ''), isAudio: kind === 'audio', subtype: '', ext: '', confidence: 0.7
  };
}

function badge(tabId) {
  const n = (mediaByTab.get(tabId) || new Map()).size;
  try {
    const act = B.action || B.browserAction;
    act.setBadgeText({ tabId, text: n ? String(n) : '' });
    act.setBadgeBackgroundColor && act.setBadgeBackgroundColor({ color: '#1b4f8c' });
  } catch (_) {}
}

function mediaKey(entry) {
  if (entry.dedupeKey) return entry.dedupeKey;
  if (MF && MF.normalizeMediaUrl) return MF.normalizeMediaUrl(entry.url);
  return entry.url;
}

function noteMedia(tabId, entry) {
  if (tabId == null || tabId < 0) return;
  let m = mediaByTab.get(tabId);
  if (!m) { m = new Map(); mediaByTab.set(tabId, m); }
  const key = mediaKey(entry);
  if (m.has(key)) {
    const prev = m.get(key);
    // prefere URL mais completa / maior size / label melhor
    const next = { ...prev, ...entry };
    if ((entry.size || 0) < (prev.size || 0)) next.size = prev.size;
    if (prev.url && entry.url && entry.url.length < prev.url.length) next.url = prev.url;
    m.set(key, next);
    badge(tabId);
    return;
  }
  if (m.size >= 300) {
    // remove o mais antigo (Map mantém ordem de inserção)
    const first = m.keys().next().value;
    m.delete(first);
  }
  m.set(key, entry);
  badge(tabId);
}

function handleMediaCandidate(tabId, url, mime, size) {
  if (!cfg.sniffMedia) return;
  if (!/^https?:/i.test(url) || /^https?:\/\/127\.0\.0\.1\b/i.test(url)) return;
  const c = classifyMedia(url, mime, size);
  if (!c || !c.match || c.skipSegment) return;
  const stableUrl = (MF && MF.normalizeMediaUrl) ? MF.normalizeMediaUrl(url) : url;
  noteMedia(tabId, {
    url: stableUrl,
    type: mime || c.kind || 'media',
    size: Number(size) || Number(c._clen) || 0,
    kind: c.kind || 'video',
    subtype: c.subtype || '',
    isM3u: Boolean(c.isM3u),
    isHls: Boolean(c.isHls),
    isVideo: Boolean(c.isVideo),
    isAudio: Boolean(c.isAudio),
    isYouTube: Boolean(c.isYouTube),
    platform: c.platform || '',
    itag: c.itag || 0,
    quality: c.quality || '',
    dedupeKey: c.dedupeKey || '',
    label: (MF && MF.label) ? MF.label(c) : (c.labelHint || c.kind || 'vídeo')
  });
}

if (B.webRequest && B.webRequest.onHeadersReceived) {
  B.webRequest.onHeadersReceived.addListener((det) => {
    let mime = '', size = 0;
    for (const h of det.responseHeaders || []) {
      const n = (h.name || '').toLowerCase();
      if (n === 'content-type') mime = h.value || '';
      else if (n === 'content-length') size = Number(h.value) || 0;
    }
    handleMediaCandidate(det.tabId, det.url || '', mime, size);
  }, { urls: ['http://*/*', 'https://*/*'] }, ['responseHeaders']);
}

// Pedidos: m3u8 + YouTube + Hotmart/VOD/CDNs de curso (sem depender de Content-Type)
if (B.webRequest && B.webRequest.onBeforeRequest) {
  B.webRequest.onBeforeRequest.addListener((det) => {
    const url = det.url || '';
    const yt = /googlevideo\.com|\/videoplayback\b/i.test(url);
    const m3u = /\.m3u8?([?#]|$)|playlist\.m3u8|master\.m3u8|master-t-\d+|[?&](format|type)=m3u8?\b/i.test(url);
    const mpd = /\.mpd([?#]|$)|\/manifest(\.mpd)?([?#]|$)/i.test(url);
    // Hotmart nativo: vod-akm.play.hotmart.com/video/{id}/hls/master-t-*.m3u8
    const hotmart = /hotmart\.com|hotm\.art|vod-akm|play\.hotmart|player\.hotmart/i.test(url)
      && (/\.m3u8?|\.mpd|\.mp4|\/hls\/|\/dash\/|playlist|manifest|master-t-|\/video\/[A-Za-z0-9_-]+\/hls/i.test(url));
    const courseCdn = (
      /\.cloudfront\.net|vimeocdn\.com|pandavideo|jmvstream|akamaized\.net|b-cdn\.net|mediadelivery\.net|stream\.mux\.com|videodelivery\.net|spalla\.io|wistia\.(net|com)|jwpcdn\.com|brightcove|bcovlive/i.test(url)
      && (/\.m3u8?|\.mpd|\.mp4|\/hls\/|\/dash\/|playlist|manifest|progressive/i.test(url))
    );
    // plataformas de membros BR (mídia saindo do próprio domínio)
    const members = /(?:eduzz|kiwify|monetizze|braip|ticto|cademi|memberkit|lastlink|greenn|herospark|perfectpay|digitalmanager\.guru)/i.test(url)
      && (/\.m3u8?|\.mpd|\.mp4|\/hls\/|\/stream\/|playlist|manifest/i.test(url));
    if (!yt && !m3u && !mpd && !hotmart && !courseCdn && !members) return;
    let mime = '';
    const mm = /[?&]mime=([^&]+)/i.exec(url);
    if (mm) {
      try { mime = decodeURIComponent(mm[1]); } catch (_) { mime = mm[1]; }
    }
    handleMediaCandidate(det.tabId, url, mime, 0);
  }, {
    urls: [
      'http://*/*',
      'https://*/*',
      '*://*.googlevideo.com/*',
      '*://*.youtube.com/*',
      '*://youtu.be/*',
      '*://*.hotmart.com/*',
      '*://*.hotm.art/*',
      '*://*.cloudfront.net/*',
      '*://*.vimeocdn.com/*',
      '*://*.akamaized.net/*',
      '*://*.b-cdn.net/*',
      '*://*.mediadelivery.net/*',
      '*://*.pandavideo.com.br/*',
      '*://*.eduzz.com/*',
      '*://*.kiwify.com.br/*',
      '*://*.kiwify.com/*',
      '*://*.cademi.com.br/*',
      '*://*.memberkit.com.br/*',
      '*://*.stream.mux.com/*',
      '*://*.videodelivery.net/*',
      '*://*.spalla.io/*'
    ]
  });
}

B.tabs && B.tabs.onRemoved.addListener((tabId) => mediaByTab.delete(tabId));
B.tabs && B.tabs.onUpdated.addListener((tabId, info, tab) => {
  // SPA (YouTube / Hotmart Club / Kiwify…): não apagar a lista a cada "loading" interno
  if (info.status === 'loading' && info.url) {
    const prev = (tab && tab.url) || '';
    const isYt = /youtube\.com|youtu\.be/i.test(info.url) || /youtube\.com|youtu\.be/i.test(prev);
    if (isYt) {
      const idOf = (u) => {
        try {
          const x = new URL(u);
          if (x.hostname.includes('youtu.be')) return x.pathname.slice(1);
          return x.searchParams.get('v') || '';
        } catch (_) { return u; }
      };
      if (idOf(info.url) && idOf(info.url) !== idOf(prev)) {
        mediaByTab.delete(tabId);
        badge(tabId);
      }
      return;
    }
    // Hotmart Club / players de curso: limpa só se o path mudou de verdade (troca de aula)
    const isCourse = /hotmart|eduzz|kiwify|monetizze|cademi|memberkit|braip|ticto|panda|vimeo/i.test(info.url)
      || /hotmart|eduzz|kiwify|monetizze|cademi|memberkit|braip|ticto|panda|vimeo/i.test(prev);
    if (isCourse) {
      try {
        const a = new URL(info.url);
        const b = prev ? new URL(prev) : null;
        if (b && a.hostname === b.hostname && a.pathname === b.pathname) return;
      } catch (_) {}
      mediaByTab.delete(tabId);
      badge(tabId);
      return;
    }
    mediaByTab.delete(tabId);
    badge(tabId);
  }
});

/** Envia ao app as mídias vistas na aba (para aparecerem na lista do app). */
async function pushMedia(tab) {
  const m = mediaByTab.get(tab.id);
  if (!m || !m.size) return { ok: false, error: 'nenhuma mídia detectada nesta aba' };
  await loadCfg();
  return api('/media', {
    tabUrl: tab.url, tabTitle: tab.title,
    items: Array.from(m.values())
  });
}

// ------------------------------------------------- canal com popup/opções

B.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await loadCfg();
    try {
      switch (msg && msg.cmd) {
        case 'status': {
          const info = await api('/ping');
          return sendResponse({ ok: true, info, cfg });
        }
        case 'media': {
          const m = mediaByTab.get(msg.tabId) || new Map();
          let items = Array.from(m.values());
          // filtro opcional: onlyVideo | onlyM3u | videoOrM3u
          if (msg.filter === 'onlyM3u') items = items.filter((it) => it.isM3u || it.isHls || /\.m3u8?/i.test(it.url));
          else if (msg.filter === 'onlyVideo') items = items.filter((it) => it.isVideo || it.kind === 'video' || it.kind === 'stream');
          else if (msg.filter === 'videoOrM3u') {
            items = items.filter((it) => {
              if (it.isM3u || it.isHls || it.isVideo) return true;
              if (it.kind === 'video' || it.kind === 'stream') return true;
              const c = classifyMedia(it.url, it.type, it.size);
              return c && (c.isVideo || c.isM3u || c.isHls);
            });
          }
          // ordena: playlists m3u/hls primeiro, depois vídeo por tamanho
          items.sort((a, b) => {
            const sa = (a.isM3u || a.isHls) ? 2 : (a.isVideo || a.kind === 'video') ? 1 : 0;
            const sb = (b.isM3u || b.isHls) ? 2 : (b.isVideo || b.kind === 'video') ? 1 : 0;
            if (sb !== sa) return sb - sa;
            return (b.size || 0) - (a.size || 0);
          });
          return sendResponse({ ok: true, items, total: m.size });
        }
        case 'download': {
          const tab = msg.tab || {};
          await sendOne({ url: msg.url, tab, filename: msg.filename });
          return sendResponse({ ok: true });
        }
        case 'download-all': {
          await sendBatch(msg.links || [], msg.tab || {});
          return sendResponse({ ok: true });
        }
        case 'grab': {
          const data = await grabPage(msg.tab, msg.filter || null);
          return sendResponse({ ok: Boolean(data), links: (data && data.links) || [] });
        }
        case 'push-media': {
          const r = await pushMedia(msg.tab || {});
          return sendResponse(r);
        }
        case 'page-media': {
          // content script (youtube-sniff / player-sniff) / harvest manual
          const tabId = (_sender && _sender.tab && _sender.tab.id != null)
            ? _sender.tab.id
            : (msg.tabId != null ? msg.tabId : -1);
          const items = Array.isArray(msg.items) ? msg.items : [];
          let added = 0;
          for (const it of items) {
            if (!it || !it.url) continue;
            const c = classifyMedia(it.url, it.type || '', it.size || 0);
            if (c && c.skipSegment) continue;
            // aceita se o classificador bateu OU se o sniff já marcou como mídia
            const sniffOk = it.isM3u || it.isHls || it.isVideo || it.kind === 'stream' || it.kind === 'video'
              || /\.m3u8?|\.mpd|\.mp4|\/hls\//i.test(it.url);
            if (c && !c.match && !sniffOk) continue;
            const isYt = Boolean(it.isYouTube || (c && c.isYouTube));
            const plat = it.platform || (c && c.platform) || '';
            const label = it.label
              || ((MF && MF.label && c && c.match) ? MF.label(c) : '')
              || (isYt ? 'YT' : (plat ? String(plat) : 'vídeo'));
            noteMedia(tabId, {
              url: (MF && MF.normalizeMediaUrl) ? MF.normalizeMediaUrl(it.url) : it.url,
              type: it.type || (c && c.kind) || 'video/mp4',
              size: Number(it.size) || 0,
              kind: it.kind || (c && c.kind) || 'video',
              subtype: it.subtype || (c && c.subtype) || '',
              isM3u: Boolean(it.isM3u || (c && c.isM3u)),
              isHls: Boolean(it.isHls || (c && c.isHls)),
              isVideo: it.isVideo !== false,
              isAudio: Boolean(it.isAudio || (c && c.isAudio)),
              isYouTube: isYt,
              platform: plat,
              itag: it.itag || (c && c.itag) || 0,
              quality: it.quality || (c && c.quality) || '',
              dedupeKey: (c && c.dedupeKey) || it.dedupeKey || '',
              label
            });
            added++;
          }
          return sendResponse({ ok: true, added, total: (mediaByTab.get(tabId) || new Map()).size });
        }
        case 'harvest-youtube':
        case 'harvest-player': {
          // reextrai YouTube + Hotmart/outros players na aba
          const tab = msg.tab;
          if (!tab || tab.id == null) return sendResponse({ ok: false, error: 'sem aba' });
          try {
            if (B.tabs && B.tabs.sendMessage) {
              await new Promise((resolve) => {
                B.tabs.sendMessage(tab.id, { cmd: 'harvest-player' }, () => resolve());
              });
              await new Promise((resolve) => {
                B.tabs.sendMessage(tab.id, { cmd: 'harvest-youtube' }, () => resolve());
              });
            }
            if (B.scripting && B.scripting.executeScript) {
              const files = ['player-sniff.js'];
              if (/youtube\.com|youtu\.be/i.test(tab.url || '')) files.push('youtube-sniff.js');
              await B.scripting.executeScript({
                target: { tabId: tab.id },
                files
              }).catch(() => {});
            }
          } catch (_) { /* ignore */ }
          await new Promise((r) => setTimeout(r, 900));
          const m = mediaByTab.get(tab.id) || new Map();
          return sendResponse({ ok: true, items: Array.from(m.values()) });
        }
        case 'set-cfg': {
          cfg = { ...cfg, ...(msg.cfg || {}) };
          B.storage.sync.set(cfg, () => sendResponse({ ok: true, cfg }));
          return;
        }
        default:
          return sendResponse({ ok: false, error: 'comando desconhecido' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    }
  })();
  return true; // resposta assíncrona
});

loadCfg();
