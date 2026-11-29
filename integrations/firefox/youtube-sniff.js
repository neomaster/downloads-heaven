'use strict';

/**
 * Content script — YouTube.
 * Extrai formats/adaptiveFormats do player e URLs googlevideo vistas na página.
 * Envia para o background: { cmd: 'page-media', items: [...] }
 */
(function () {
  if (window.__dhYtSniff) return;
  window.__dhYtSniff = true;

  const B = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : browser;

  function post(items) {
    if (!items || !items.length) return;
    try {
      B.runtime.sendMessage({
        cmd: 'page-media',
        source: 'youtube-sniff',
        pageUrl: location.href,
        items
      });
    } catch (_) { /* extensão recarregada */ }
  }

  function fromPlayerResponse(pr) {
    const items = [];
    if (!pr || !pr.streamingData) return items;
    const sd = pr.streamingData;
    const lists = []
      .concat(sd.formats || [])
      .concat(sd.adaptiveFormats || []);
    for (const f of lists) {
      const url = f.url || (f.signatureCipher || f.cipher || '');
      // cipher precisa de decodificação no app; ainda assim reportamos se houver url direta
      let direct = f.url || '';
      if (!direct && typeof url === 'string' && url.includes('url=')) {
        try {
          const params = new URLSearchParams(url.replace(/^.*?\?/, '').includes('url=') ? url : url);
          // signatureCipher: url=...&s=...
          const part = /(?:^|&)url=([^&]+)/.exec(url);
          if (part) direct = decodeURIComponent(part[1]);
        } catch (_) {}
      }
      if (!direct || !/^https?:/i.test(direct)) continue;
      const mime = (f.mimeType || '').split(';')[0];
      const itag = f.itag || 0;
      const quality = f.qualityLabel || f.audioQuality || (itag ? 'itag' + itag : '');
      const isVideo = /^video\//i.test(mime) || Boolean(f.qualityLabel);
      const isAudio = /^audio\//i.test(mime) || Boolean(f.audioQuality && !f.qualityLabel);
      items.push({
        url: direct,
        type: mime || (isVideo ? 'video/mp4' : 'audio/mp4'),
        size: Number(f.contentLength) || Number(f.clen) || 0,
        kind: isAudio && !isVideo ? 'audio' : 'video',
        isVideo: isVideo || !isAudio,
        isAudio,
        isYouTube: true,
        itag,
        quality,
        label: 'YT ' + (quality || (isAudio ? 'áudio' : 'vídeo')),
        subtype: isAudio && !isVideo ? 'youtube-audio' : (isVideo && isAudio ? 'youtube-muxed' : 'youtube-video')
      });
    }
    // HLS manifest se existir
    if (sd.hlsManifestUrl) {
      items.push({
        url: sd.hlsManifestUrl,
        type: 'application/vnd.apple.mpegurl',
        kind: 'stream',
        isM3u: true,
        isHls: true,
        isVideo: true,
        isYouTube: true,
        label: 'YT HLS'
      });
    }
    if (sd.dashManifestUrl) {
      items.push({
        url: sd.dashManifestUrl,
        type: 'application/dash+xml',
        kind: 'stream',
        isVideo: true,
        isYouTube: true,
        label: 'YT DASH'
      });
    }
    return items;
  }

  function extractFromScripts() {
    const items = [];
    // ytInitialPlayerResponse no HTML
    const html = document.documentElement ? document.documentElement.innerHTML : '';
    const m = /ytInitialPlayerResponse\s*=\s*(\{.+?\});\s*(?:var\s|<\/script>)/s.exec(html);
    if (m) {
      try {
        items.push(...fromPlayerResponse(JSON.parse(m[1])));
      } catch (_) { /* parse falhou */ }
    }
    // variável global se ainda existir
    try {
      if (window.ytInitialPlayerResponse) {
        items.push(...fromPlayerResponse(window.ytInitialPlayerResponse));
      }
    } catch (_) {}
    return items;
  }

  function extractFromPerformance() {
    const items = [];
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (const e of entries) {
        const name = e.name || '';
        if (!/googlevideo\.com|\/videoplayback/i.test(name)) continue;
        items.push({
          url: name,
          type: /mime=audio/i.test(name) ? 'audio/mp4' : 'video/mp4',
          kind: /mime=audio/i.test(name) ? 'audio' : 'video',
          isVideo: !/mime=audio/i.test(name),
          isAudio: /mime=audio/i.test(name),
          isYouTube: true,
          size: 0,
          label: 'YT stream'
        });
      }
    } catch (_) {}
    return items;
  }

  function extractFromVideoElements() {
    const items = [];
    try {
      document.querySelectorAll('video').forEach((v) => {
        const src = v.currentSrc || v.src;
        if (src && /^https?:/i.test(src) && /googlevideo|videoplayback/i.test(src)) {
          items.push({
            url: src,
            type: 'video/mp4',
            kind: 'video',
            isVideo: true,
            isYouTube: true,
            label: 'YT <video>'
          });
        }
        v.querySelectorAll('source').forEach((s) => {
          if (s.src && /^https?:/i.test(s.src)) {
            items.push({
              url: s.src,
              type: s.type || 'video/mp4',
              kind: 'video',
              isVideo: true,
              isYouTube: /googlevideo|youtube/i.test(s.src),
              label: 'YT source'
            });
          }
        });
      });
    } catch (_) {}
    return items;
  }

  function harvest() {
    const map = new Map();
    const add = (list) => {
      for (const it of list) {
        if (!it || !it.url) continue;
        if (!map.has(it.url)) map.set(it.url, it);
      }
    };
    add(extractFromScripts());
    add(extractFromPerformance());
    add(extractFromVideoElements());
    post(Array.from(map.values()));
  }

  // varreduras: ao carregar, ao navegar (SPA YouTube) e periodicamente enquanto a aba está ativa
  harvest();
  setTimeout(harvest, 1500);
  setTimeout(harvest, 4000);

  // YouTube SPA: yt-navigate-finish
  document.addEventListener('yt-navigate-finish', () => setTimeout(harvest, 800));
  document.addEventListener('yt-page-data-updated', () => setTimeout(harvest, 800));

  // PerformanceObserver para novos videoplayback
  try {
    const po = new PerformanceObserver((list) => {
      const items = [];
      for (const e of list.getEntries()) {
        const name = e.name || '';
        if (/googlevideo\.com|\/videoplayback/i.test(name)) {
          items.push({
            url: name,
            type: /mime=audio/i.test(name) ? 'audio/mp4' : 'video/mp4',
            kind: /mime=audio/i.test(name) ? 'audio' : 'video',
            isVideo: !/mime=audio/i.test(name),
            isAudio: /mime=audio/i.test(name),
            isYouTube: true,
            label: 'YT live'
          });
        }
      }
      if (items.length) post(items);
    });
    po.observe({ entryTypes: ['resource'] });
  } catch (_) {}

  // resposta a pedido manual do popup
  try {
    B.runtime.onMessage.addListener((msg, _s, sendResponse) => {
      if (msg && msg.cmd === 'harvest-youtube') {
        harvest();
        sendResponse({ ok: true });
        return true;
      }
    });
  } catch (_) {}
})();
