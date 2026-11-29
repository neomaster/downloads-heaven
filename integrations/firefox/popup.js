'use strict';

/* Popup da extensão: estado do app, mídias detectadas na aba e ações rápidas. */

const B = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : browser;
const $ = (id) => document.getElementById(id);

function send(msg) {
  return new Promise((resolve) => {
    try { B.runtime.sendMessage(msg, (r) => resolve(r || { ok: false, error: 'sem resposta' })); }
    catch (_) { resolve({ ok: false, error: 'sem resposta' }); }
  });
}

function activeTab() {
  return new Promise((resolve) => B.tabs.query({ active: true, currentWindow: true }, (t) => resolve((t && t[0]) || null)));
}

function shortName(url) {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(last).slice(0, 48);
  } catch (_) { return String(url).slice(0, 48); }
}

function kindOf(item) {
  if (item && item.label) return item.label;
  const u = item.url || '';
  if (item.isHls || /\.m3u8(\?|#|$)/i.test(u) || /playlist\.m3u8|master\.m3u8/i.test(u)) return 'HLS';
  if (item.isM3u || /\.m3u(\?|#|$)/i.test(u)) return 'M3U';
  if (/\.mpd(\?|#|$)/i.test(u)) return 'DASH';
  if (/^audio\//i.test(item.type || '') || item.kind === 'audio') return 'áudio';
  if (/^video\//i.test(item.type || '') || item.kind === 'video' || item.isVideo) return 'vídeo';
  const m = /\.([a-z0-9]{2,8})(\?|#|$)/i.exec(u);
  return m ? m[1].toUpperCase() : 'mídia';
}

let tab = null;
let media = [];

async function refreshStatus() {
  const r = await send({ cmd: 'status' });
  if (r.ok) {
    $('status').textContent = 'conectado ao app (v' + (r.info.version || '?') + ')';
    $('ver').textContent = 'porta ' + (r.cfg.port || 47921);
  } else {
    $('status').textContent = 'app fechado — abra o Downloads Heaven';
    $('ver').textContent = '';
  }
  if (r.cfg) {
    $('takeover').checked = Boolean(r.cfg.takeover);
    $('sniff').checked = Boolean(r.cfg.sniffMedia);
  }
}

let mediaAll = [];

function isVideoOrM3uItem(it) {
  if (!it) return false;
  if (it.isM3u || it.isHls || it.isVideo) return true;
  if (it.kind === 'video' || it.kind === 'stream') return true;
  const u = it.url || '';
  return /\.(m3u8?|mpd|mp4|m4v|m4s|mkv|webm|mov|avi|flv|wmv|mpg|mpeg|m2ts|3gp|ogv|rmvb|vob)(\?|#|$)/i.test(u)
    || /[?&](format|type)=m3u8?\b|playlist\.m3u8|master\.m3u8/i.test(u)
    || /^video\//i.test(it.type || '')
    || /mpegurl|dash\+xml/i.test(it.type || '');
}

async function refreshMedia() {
  // Preferência: vídeo + m3u; mantém lista completa em mediaAll
  const rAll = await send({ cmd: 'media', tabId: tab ? tab.id : -1 });
  mediaAll = (rAll && rAll.items) || [];
  const r = await send({ cmd: 'media', tabId: tab ? tab.id : -1, filter: 'videoOrM3u' });
  media = (r && r.items) || mediaAll.filter(isVideoOrM3uItem);
  const cnt = $('media-count');
  if (cnt) {
    const nV = media.length;
    const nA = mediaAll.length;
    cnt.textContent = nA ? `(${nV} vídeo/M3U · ${nA} total)` : '';
  }
  const ul = $('media');
  ul.textContent = '';
  if (!media.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nenhum vídeo ou M3U ainda. Dê play no player e reabra o popup.';
    ul.appendChild(li);
    return;
  }
  media.forEach((it) => {
    const li = document.createElement('li');
    const tg = document.createElement('span');
    tg.className = 't'; tg.textContent = kindOf(it);
    if (it.isM3u || it.isHls) tg.style.background = '#0d9488';
    const nm = document.createElement('span');
    nm.className = 'n'; nm.textContent = shortName(it.url); nm.title = it.url;
    const bt = document.createElement('button');
    bt.textContent = 'Baixar';
    bt.addEventListener('click', async () => {
      bt.disabled = true; bt.textContent = '…';
      const r2 = await send({ cmd: 'download', url: it.url, tab });
      bt.textContent = r2.ok ? 'enviado' : 'falhou';
    });
    li.append(tg, nm, bt);
    ul.appendChild(li);
  });
}

async function withBusy(btn, fn) {
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '…';
  try { await fn(); } finally { btn.disabled = false; btn.textContent = old; }
}

document.addEventListener('DOMContentLoaded', async () => {
  tab = await activeTab();
  await refreshStatus();
  await refreshMedia();

  $('grab').addEventListener('click', (e) => withBusy(e.target, async () => {
    await send({ cmd: 'grab', tab, filter: null });
    window.close();
  }));
  if ($('grab-video')) {
    $('grab-video').addEventListener('click', (e) => withBusy(e.target, async () => {
      await send({ cmd: 'grab', tab, filter: { kinds: ['video', 'stream'] } });
      window.close();
    }));
  }
  $('grab-media').addEventListener('click', (e) => withBusy(e.target, async () => {
    await send({ cmd: 'grab', tab, filter: { kinds: ['video', 'audio', 'stream'] } });
    window.close();
  }));
  $('grab-img').addEventListener('click', (e) => withBusy(e.target, async () => {
    await send({ cmd: 'grab', tab, filter: { kinds: ['image'] } });
    window.close();
  }));
  $('all-media').addEventListener('click', (e) => withBusy(e.target, async () => {
    if (!media.length) return;
    await send({ cmd: 'download-all', links: media.map(m => ({ url: m.url })), tab });
    window.close();
  }));
  if ($('all-media-any')) {
    $('all-media-any').addEventListener('click', (e) => withBusy(e.target, async () => {
      if (!mediaAll.length) return;
      await send({ cmd: 'download-all', links: mediaAll.map(m => ({ url: m.url })), tab });
      window.close();
    }));
  }
  $('send-media').addEventListener('click', (e) => withBusy(e.target, async () => {
    const r = await send({ cmd: 'push-media', tab });
    $('status').textContent = r.ok ? 'mídias enviadas ao app' : (r.error || 'falhou');
  }));
  if ($('harvest-yt')) {
    $('harvest-yt').addEventListener('click', (e) => withBusy(e.target, async () => {
      const r = await send({ cmd: 'harvest-player', tab });
      await refreshMedia();
      const n = (r && r.items && r.items.length) || media.length;
      $('status').textContent = n
        ? n + ' stream(s) (YT/Hotmart/Eduzz/Panda/HLS…) — dê play se a lista estiver vazia'
        : 'Nada ainda. Abra a aula, dê play (Hotmart/Eduzz/Kiwify…) e clique Atualizar player.';
    }));
  }

  $('takeover').addEventListener('change', (e) => send({ cmd: 'set-cfg', cfg: { takeover: e.target.checked } }));
  $('sniff').addEventListener('change', (e) => send({ cmd: 'set-cfg', cfg: { sniffMedia: e.target.checked } }));
  $('opts').addEventListener('click', () => {
    if (B.runtime.openOptionsPage) B.runtime.openOptionsPage();
    else B.tabs.create({ url: B.runtime.getURL('options.html') });
  });
});
