'use strict';

/**
 * Content script genérico de players de curso e VOD.
 * Hotmart, Eduzz, Kiwify, Monetizze, Braip, Ticto, Cademi, MemberKit,
 * Panda, Vimeo, Spalla, Wistia, Mux, Bunny, JMV…
 *
 * Colhe m3u8/mpd/mp4 de performance, <video>, scripts, JSON embutido e
 * padrões específicos por plataforma.
 * Mensagem: { cmd: 'page-media', source, pageUrl, items[] }
 */
(function () {
  if (window.__dhPlayerSniff) return;
  window.__dhPlayerSniff = true;

  const B = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : browser;

  const MEDIA_URL_RE = /\.(m3u8?|mpd|mp4|m4v|m4s|webm|mkv|mov)([?#]|$)|\/(?:hls|dash|vod|stream|playlist|master|index|playback)\/|playlist\.m3u8|master\.m3u8|master-t-\d+|videoplayback|googlevideo\.com|vod-akm|play\.hotmart|player\.hotmart|vimeocdn|pandavideo|jmvstream|mediadelivery\.net|b-cdn\.net|stream\.mux|videodelivery\.net|spalla\.io|wistia\.(net|com)|jwpcdn|brightcove|akamaized\.net/i;

  const JSON_URL_KEYS = /"(?:url|src|source|sources|hls|hlsUrl|dash|dashUrl|playlist|playlistUrl|master|masterUrl|file|fileUrl|playbackUrl|playback_url|videoUrl|video_url|streamUrl|stream_url|mediaUrl|media_url|contentUrl|content_url|manifest|manifestUrl|assetUrl|asset_url|signedUrl|signed_url|playUrl|play_url|mp4|mp4Url)"\s*:\s*"(https?:[^"]+)"/gi;

  function pageHost() {
    return (location.hostname || '').toLowerCase();
  }

  function hostLabel(url) {
    const h = ((url && (() => { try { return new URL(url).hostname; } catch (_) { return ''; } })()) || pageHost()).toLowerCase();
    if (/hotmart|hotm\.art|vod-akm/.test(h)) return 'Hotmart';
    if (/eduzz|myeduzz|astronauta/.test(h)) return 'Eduzz';
    if (/kiwify/.test(h)) return 'Kiwify';
    if (/monetizze/.test(h)) return 'Monetizze';
    if (/braip/.test(h)) return 'Braip';
    if (/ticto/.test(h)) return 'Ticto';
    if (/cademi/.test(h)) return 'Cademi';
    if (/memberkit/.test(h)) return 'MemberKit';
    if (/lastlink/.test(h)) return 'Lastlink';
    if (/greenn/.test(h)) return 'Greenn';
    if (/herospark|perfectpay/.test(h)) return 'HeroSpark';
    if (/digitalmanager\.guru|dm\.guru/.test(h)) return 'Guru';
    if (/vimeo|vimeocdn/.test(h)) return 'Vimeo';
    if (/panda|b-cdn\.net|mediadelivery/.test(h)) return 'Panda';
    if (/jmvstream/.test(h)) return 'JMV';
    if (/spalla/.test(h)) return 'Spalla';
    if (/wistia|wi\.st/.test(h)) return 'Wistia';
    if (/mux\.com/.test(h)) return 'Mux';
    if (/brightcove|bcovlive/.test(h)) return 'Brightcove';
    if (/jwplatform|jwpcdn|jwplayer/.test(h)) return 'JWPlayer';
    if (/videodelivery|cloudflarestream/.test(h)) return 'CF Stream';
    if (/cloudfront\.net|akamaized/.test(h)) return 'CDN';
    return 'Player';
  }

  function platformId(label) {
    return String(label || 'player').toLowerCase().replace(/\s+/g, '');
  }

  function post(items, source) {
    if (!items || !items.length) return;
    try {
      B.runtime.sendMessage({
        cmd: 'page-media',
        source: source || 'player-sniff',
        pageUrl: location.href,
        items
      });
    } catch (_) { /* extensão recarregada */ }
  }

  function pushMap(map, url, extra) {
    if (!url || typeof url !== 'string') return;
    // limpa escapes comuns em JSON embutido
    url = url.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/\\u002F/gi, '/')
      .replace(/&amp;/g, '&').replace(/\\+$/, '').replace(/[,);}'"\s]+$/, '');
    if (!/^https?:\/\//i.test(url)) return;
    // ignora assets estáticos irrelevantes
    if (/\.(js|css|woff2?|ttf|png|jpe?g|gif|svg|ico|webp|map)([?#]|$)/i.test(url) && !MEDIA_URL_RE.test(url)) return;
    if (!MEDIA_URL_RE.test(url) && !/\.m3u8?|\.mpd|\.mp4/i.test(url)) return;
    // segmentos .ts pequenos não interessam
    if (/\.ts([?#]|$)/i.test(url) && !/\.m3u8/i.test(url)) return;
    if (map.has(url)) return;

    const isM3u = /\.m3u8?\b/i.test(url);
    const isHls = /\.m3u8\b/i.test(url) || /\/hls\//i.test(url);
    const isDash = /\.mpd\b/i.test(url);
    const isAudio = /mime=audio|audio\//i.test(url);
    const label = (extra && extra.label) || (hostLabel(url) + (isHls ? ' HLS' : isDash ? ' DASH' : isM3u ? ' M3U' : ' vídeo'));
    const plat = (extra && extra.platform) || platformId(hostLabel(url));
    map.set(url, {
      url,
      type: isHls ? 'application/vnd.apple.mpegurl'
        : isDash ? 'application/dash+xml'
        : isAudio ? 'audio/mp4'
        : 'video/mp4',
      kind: isM3u || isHls || isDash ? 'stream' : (isAudio ? 'audio' : 'video'),
      isVideo: !isAudio,
      isAudio,
      isM3u,
      isHls,
      isYouTube: /googlevideo|youtube\.com|youtu\.be/i.test(url),
      label,
      platform: plat,
      size: (extra && extra.size) || 0
    });
  }

  function fromPerformance(map) {
    try {
      (performance.getEntriesByType('resource') || []).forEach((e) => {
        pushMap(map, e.name, { label: hostLabel(e.name) + ' net' });
      });
    } catch (_) {}
  }

  function fromVideoElements(map) {
    try {
      document.querySelectorAll('video, audio').forEach((v) => {
        const src = v.currentSrc || v.src;
        if (src && /^https?:/i.test(src)) pushMap(map, src, { label: hostLabel(src) + ' <video>' });
        v.querySelectorAll('source').forEach((s) => {
          if (s.src) pushMap(map, s.src, { label: hostLabel(s.src) + ' source' });
        });
      });
      // atributos data-* comuns em players de curso
      const attrs = [
        'data-src', 'data-video', 'data-url', 'data-hls', 'data-stream', 'data-source',
        'data-playback', 'data-file', 'data-mp4', 'data-video-url', 'data-media',
        'data-player-src', 'data-vimeo-url', 'data-panda', 'data-hash'
      ];
      document.querySelectorAll(attrs.map((a) => '[' + a + ']').join(',')).forEach((el) => {
        attrs.forEach((a) => {
          const v = el.getAttribute(a);
          if (v && /^https?:/i.test(v)) pushMap(map, v, { label: hostLabel(v) + ' data' });
        });
      });
    } catch (_) {}
  }

  function fromHtmlAndScripts(map) {
    try {
      const html = document.documentElement ? document.documentElement.innerHTML : '';
      const re = /https?:\/\/[^\s"'<>\\]{12,800}/gi;
      let m;
      while ((m = re.exec(html)) !== null) {
        const url = m[0].replace(/[,);]+$/, '');
        if (MEDIA_URL_RE.test(url)) pushMap(map, url, { label: hostLabel(url) + ' embed' });
      }
      JSON_URL_KEYS.lastIndex = 0;
      while ((m = JSON_URL_KEYS.exec(html)) !== null) {
        pushMap(map, m[1], { label: hostLabel(m[1]) + ' api' });
      }
      // application/json e ld+json
      document.querySelectorAll('script[type="application/json"], script[type="application/ld+json"], script[type="application/ld+json"]').forEach((s) => {
        extractUrlsFromText(s.textContent || '', map, 'json');
      });
      // configs de player em <script> sem type (limitado)
      document.querySelectorAll('script:not([src])').forEach((s) => {
        const t = s.textContent || '';
        if (t.length > 80000) return;
        if (/m3u8|playbackUrl|videoUrl|hls|vod-akm|hotmart|playerConfig|mediaUrl/i.test(t)) {
          extractUrlsFromText(t, map, 'script');
        }
      });
    } catch (_) {}
  }

  function extractUrlsFromText(text, map, tag) {
    if (!text) return;
    const re = /https?:\\?\/\\?\/[^\s"'<>\\]{12,800}/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const url = m[0].replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/\\u002F/gi, '/');
      if (MEDIA_URL_RE.test(url) || /hotmart.*\.(m3u8|mp4)|vod-akm/i.test(url)) {
        pushMap(map, url, { label: hostLabel(url) + ' ' + (tag || 'text') });
      }
    }
    JSON_URL_KEYS.lastIndex = 0;
    while ((m = JSON_URL_KEYS.exec(text)) !== null) {
      pushMap(map, m[1], { label: hostLabel(m[1]) + ' ' + (tag || 'json') });
    }
  }

  /** Hotmart: vod-akm master.m3u8, player iframe, club SPA. */
  function fromHotmartSpecific(map) {
    const blob = pageHost() + ' ' + location.href;
    if (!/hotmart|hotm\.art/i.test(blob)) return;
    try {
      document.querySelectorAll('script[type="application/json"], script[type="application/ld+json"]').forEach((s) => {
        extractUrlsFromText(s.textContent || '', map, 'Hotmart json');
      });
      // iframes do player Hotmart
      document.querySelectorAll('iframe[src*="hotmart"], iframe[src*="player"], iframe[src*="play.hotmart"], iframe[src*="vod"]').forEach((f) => {
        if (f.src && /^https?:/i.test(f.src)) {
          // iframe em si não é mídia; ainda assim anota se for player embed com media params
          if (MEDIA_URL_RE.test(f.src)) pushMap(map, f.src, { label: 'Hotmart iframe', platform: 'hotmart' });
        }
      });
      // window / __NEXT_DATA__ / estado React comum em club.hotmart
      try {
        const next = document.getElementById('__NEXT_DATA__');
        if (next && next.textContent) extractUrlsFromText(next.textContent, map, 'Hotmart next');
      } catch (_) {}
      // objetos globais ocasionais
      try {
        const keys = ['__PLAYER_CONFIG__', '__HOTMART_PLAYER__', 'playerConfig', 'videoConfig', 'mediaConfig'];
        keys.forEach((k) => {
          if (window[k]) {
            try { extractUrlsFromText(JSON.stringify(window[k]), map, 'Hotmart cfg'); } catch (_) {}
          }
        });
      } catch (_) {}
      // data attributes do club
      document.querySelectorAll('[data-media-code], [data-video-hash], [data-hash], [data-reference]').forEach((el) => {
        ['data-src', 'data-url', 'data-hls', 'data-stream', 'data-video'].forEach((a) => {
          const v = el.getAttribute(a);
          if (v && /^https?:/i.test(v)) pushMap(map, v, { label: 'Hotmart data', platform: 'hotmart' });
        });
      });
    } catch (_) {}
  }

  /** Eduzz / Astronauta / MyEduzz. */
  function fromEduzzSpecific(map) {
    if (!/eduzz|myeduzz|astronauta/i.test(pageHost() + location.href)) return;
    try {
      document.querySelectorAll('iframe[src*="player"], iframe[src*="vimeo"], iframe[src*="panda"], iframe[src*="hotmart"]').forEach((f) => {
        if (f.src && MEDIA_URL_RE.test(f.src)) pushMap(map, f.src, { label: 'Eduzz iframe', platform: 'eduzz' });
      });
      document.querySelectorAll('script:not([src])').forEach((s) => {
        const t = s.textContent || '';
        if (/m3u8|playback|videoUrl|hls/i.test(t)) extractUrlsFromText(t, map, 'Eduzz');
      });
    } catch (_) {}
  }

  /** Kiwify members. */
  function fromKiwifySpecific(map) {
    if (!/kiwify/i.test(pageHost())) return;
    try {
      document.querySelectorAll('iframe, video, [data-video-id], [data-panda-id]').forEach((el) => {
        if (el.src && /^https?:/i.test(el.src)) pushMap(map, el.src, { label: 'Kiwify', platform: 'kiwify' });
        ['data-src', 'data-url', 'data-hls', 'data-video'].forEach((a) => {
          const v = el.getAttribute && el.getAttribute(a);
          if (v && /^https?:/i.test(v)) pushMap(map, v, { label: 'Kiwify data', platform: 'kiwify' });
        });
      });
      const next = document.getElementById('__NEXT_DATA__');
      if (next) extractUrlsFromText(next.textContent || '', map, 'Kiwify next');
    } catch (_) {}
  }

  /** Panda Video / Bunny CDN. */
  function fromPandaSpecific(map) {
    if (!/panda|b-cdn\.net|mediadelivery/i.test(pageHost() + ' ' + document.documentElement.innerHTML.slice(0, 50000))) {
      // ainda tenta se houver iframe panda
      if (!document.querySelector('iframe[src*="pandavideo"], iframe[src*="player-vz"], script[src*="pandavideo"]')) return;
    }
    try {
      document.querySelectorAll('iframe[src*="panda"], iframe[src*="player-vz"], iframe[src*="b-cdn"], iframe[src*="mediadelivery"]').forEach((f) => {
        if (f.src) {
          // tenta extrair video id e padrões conhecidos
          pushMap(map, f.src, { label: 'Panda iframe', platform: 'panda' });
        }
      });
      document.querySelectorAll('script[src*="pandavideo"], script[src*="player.js"]').forEach((s) => {
        if (s.src && MEDIA_URL_RE.test(s.src)) pushMap(map, s.src, { label: 'Panda script', platform: 'panda' });
      });
    } catch (_) {}
  }

  /** Vimeo player / progressive. */
  function fromVimeoSpecific(map) {
    const hasVimeo = /vimeo/i.test(pageHost()) ||
      document.querySelector('iframe[src*="player.vimeo"], iframe[src*="vimeo.com"]');
    if (!hasVimeo) return;
    try {
      document.querySelectorAll('iframe[src*="vimeo"]').forEach((f) => {
        if (f.src) {
          // player.vimeo.com/video/ID — não é mídia direta; network capture pega o progressive
          const idM = /vimeo\.com\/(?:video\/)?(\d+)/i.exec(f.src);
          if (idM) {
            // anota config API se já estiver no performance
            (performance.getEntriesByType('resource') || []).forEach((e) => {
              if (/vimeo|vimeocdn|akamaized/i.test(e.name) && MEDIA_URL_RE.test(e.name)) {
                pushMap(map, e.name, { label: 'Vimeo net', platform: 'vimeo' });
              }
            });
          }
        }
      });
      // config embutida
      document.querySelectorAll('script').forEach((s) => {
        const t = s.textContent || '';
        if (/vimeo|progressive|cdn_url|avc_url/i.test(t) && t.length < 100000) {
          extractUrlsFromText(t, map, 'Vimeo');
        }
      });
    } catch (_) {}
  }

  /** Cademi / MemberKit / Lastlink / Greenn — áreas de membros genéricas. */
  function fromMembersArea(map) {
    const h = pageHost();
    if (!/cademi|memberkit|lastlink|greenn|herospark|perfectpay|digitalmanager|circle\.so|ticto|braip|monetizze/i.test(h)) return;
    const plat = hostLabel();
    try {
      document.querySelectorAll('iframe, video, [data-video], [data-lesson], [data-module]').forEach((el) => {
        if (el.src && /^https?:/i.test(el.src) && MEDIA_URL_RE.test(el.src)) {
          pushMap(map, el.src, { label: plat + ' media', platform: platformId(plat) });
        }
        ['data-src', 'data-url', 'data-hls', 'data-video', 'data-stream', 'href'].forEach((a) => {
          const v = el.getAttribute && el.getAttribute(a);
          if (v && /^https?:/i.test(v) && MEDIA_URL_RE.test(v)) {
            pushMap(map, v, { label: plat + ' data', platform: platformId(plat) });
          }
        });
      });
      const next = document.getElementById('__NEXT_DATA__') || document.getElementById('__NUXT_DATA__');
      if (next) extractUrlsFromText(next.textContent || '', map, plat);
    } catch (_) {}
  }

  /** HLS.js / video.js / Plyr / mediaelement — libs comuns. */
  function fromPlayerLibs(map) {
    try {
      // hls.js instancia
      if (window.Hls && window.Hls.DefaultConfig) { /* lib presente */ }
      document.querySelectorAll('video[data-hls], video[data-src], .video-js, .plyr, [data-player]').forEach((el) => {
        ['data-hls', 'data-src', 'data-setup', 'src'].forEach((a) => {
          let v = el.getAttribute && el.getAttribute(a);
          if (!v && a === 'src') v = el.src || el.currentSrc;
          if (!v) return;
          // data-setup é JSON do video.js
          if (a === 'data-setup') {
            try {
              const j = JSON.parse(v);
              if (j.sources) {
                (Array.isArray(j.sources) ? j.sources : [j.sources]).forEach((s) => {
                  if (s && s.src) pushMap(map, s.src, { label: hostLabel(s.src) + ' videojs' });
                });
              }
            } catch (_) {
              extractUrlsFromText(v, map, 'videojs');
            }
            return;
          }
          if (/^https?:/i.test(v)) pushMap(map, v, { label: hostLabel(v) + ' player-lib' });
        });
      });
    } catch (_) {}
  }

  function harvest() {
    const map = new Map();
    fromPerformance(map);
    fromVideoElements(map);
    fromHtmlAndScripts(map);
    fromHotmartSpecific(map);
    fromEduzzSpecific(map);
    fromKiwifySpecific(map);
    fromPandaSpecific(map);
    fromVimeoSpecific(map);
    fromMembersArea(map);
    fromPlayerLibs(map);
    const items = Array.from(map.values());
    if (items.length) post(items, 'player-sniff');
    return items;
  }

  harvest();
  setTimeout(harvest, 1200);
  setTimeout(harvest, 3500);
  setTimeout(harvest, 7000);
  setTimeout(harvest, 12000);

  try {
    const po = new PerformanceObserver((list) => {
      const map = new Map();
      for (const e of list.getEntries()) pushMap(map, e.name, { label: hostLabel(e.name) + ' live' });
      const items = Array.from(map.values());
      if (items.length) post(items, 'player-sniff-live');
    });
    po.observe({ entryTypes: ['resource'] });
  } catch (_) {}

  // SPA / troca de aula (Hotmart Club, Kiwify, etc.)
  ['yt-navigate-finish', 'turbo:load', 'pjax:end', 'popstate'].forEach((ev) => {
    window.addEventListener(ev, () => setTimeout(harvest, 600));
    document.addEventListener(ev, () => setTimeout(harvest, 600));
  });
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      setTimeout(harvest, 800);
    }
  }, 1500);

  try {
    B.runtime.onMessage.addListener((msg, _s, sendResponse) => {
      if (msg && (msg.cmd === 'harvest-player' || msg.cmd === 'harvest-youtube')) {
        const items = harvest();
        sendResponse({ ok: true, items });
        return true;
      }
    });
  } catch (_) {}
})();
