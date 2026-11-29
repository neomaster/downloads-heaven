'use strict';

/**
 * Filtro de mídia — vídeos, M3U/M3U8 e streams YouTube (googlevideo).
 * Exporta self.DHMediaFilter
 */
(function (root) {
  const VIDEO_EXTS = [
    'mp4', 'm4v', 'm4s', 'mkv', 'webm', 'mov', 'qt', 'avi', 'flv', 'f4v', 'f4p',
    'wmv', 'asf', 'mpg', 'mpeg', 'mpe', 'mp2', 'mpv', 'm2v', 'm2t', 'm2ts', 'mts',
    'ts', 'vob', 'ogv', '3gp', '3g2', 'rm', 'rmvb', 'divx', 'xvid', 'hevc',
    'h264', 'h265', 'y4m', 'amv', 'mxf', 'nut', 'nsv', 'dv', 'tod', 'mod',
    'mjpeg', 'mjp', 'ifo', 'bdmv'
  ];
  const STREAM_EXTS = ['m3u', 'm3u8', 'mpd', 'f4m', 'ism', 'isml', 'ismc', 'ismv'];
  const AUDIO_EXTS = [
    'mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav', 'wma', 'aiff',
    'ape', 'weba', 'ac3', 'eac3', 'dts'
  ];

  const VIDEO_SET = new Set(VIDEO_EXTS);
  const STREAM_SET = new Set(STREAM_EXTS);
  const AUDIO_SET = new Set(AUDIO_EXTS);

  // itags YouTube mais comuns (qualidade aproximada)
  const YT_ITAG = {
    18: { q: '360p', container: 'mp4', v: true, a: true },
    22: { q: '720p', container: 'mp4', v: true, a: true },
    37: { q: '1080p', container: 'mp4', v: true, a: true },
    38: { q: '3072p', container: 'mp4', v: true, a: true },
    59: { q: '480p', container: 'mp4', v: true, a: true },
    78: { q: '480p', container: 'mp4', v: true, a: true },
    133: { q: '240p', container: 'mp4', v: true, a: false },
    134: { q: '360p', container: 'mp4', v: true, a: false },
    135: { q: '480p', container: 'mp4', v: true, a: false },
    136: { q: '720p', container: 'mp4', v: true, a: false },
    137: { q: '1080p', container: 'mp4', v: true, a: false },
    160: { q: '144p', container: 'mp4', v: true, a: false },
    242: { q: '240p', container: 'webm', v: true, a: false },
    243: { q: '360p', container: 'webm', v: true, a: false },
    244: { q: '480p', container: 'webm', v: true, a: false },
    247: { q: '720p', container: 'webm', v: true, a: false },
    248: { q: '1080p', container: 'webm', v: true, a: false },
    271: { q: '1440p', container: 'webm', v: true, a: false },
    278: { q: '144p', container: 'webm', v: true, a: false },
    298: { q: '720p60', container: 'mp4', v: true, a: false },
    299: { q: '1080p60', container: 'mp4', v: true, a: false },
    302: { q: '720p60', container: 'webm', v: true, a: false },
    303: { q: '1080p60', container: 'webm', v: true, a: false },
    308: { q: '1440p60', container: 'webm', v: true, a: false },
    313: { q: '2160p', container: 'webm', v: true, a: false },
    315: { q: '2160p60', container: 'webm', v: true, a: false },
    // áudio
    139: { q: 'audio', container: 'm4a', v: false, a: true },
    140: { q: 'audio', container: 'm4a', v: false, a: true },
    141: { q: 'audio', container: 'm4a', v: false, a: true },
    249: { q: 'audio', container: 'webm', v: false, a: true },
    250: { q: 'audio', container: 'webm', v: false, a: true },
    251: { q: 'audio', container: 'webm', v: false, a: true }
  };

  const MIME_RULES = [
    { re: /^video\//i, kind: 'video' },
    { re: /^audio\/(mpegurl|x-mpegurl)/i, kind: 'stream' },
    { re: /^application\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl)/i, kind: 'stream' },
    { re: /^application\/dash\+xml/i, kind: 'stream' },
    { re: /^application\/vnd\.ms-sstr\+xml/i, kind: 'stream' },
    { re: /^audio\//i, kind: 'audio' }
  ];

  function q(urlStr, name) {
    try {
      return new URL(urlStr).searchParams.get(name) || '';
    } catch (_) {
      const m = new RegExp('[?&]' + name + '=([^&]*)', 'i').exec(urlStr);
      return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
    }
  }

  function isYouTubeHost(host) {
    host = String(host || '').toLowerCase();
    return (
      /(^|\.)googlevideo\.com$/.test(host) ||
      /(^|\.)youtube\.com$/.test(host) ||
      /(^|\.)youtu\.be$/.test(host) ||
      /(^|\.)ytimg\.com$/.test(host) ||
      /(^|\.)ggpht\.com$/.test(host) ||
      host === 'youtubei.googleapis.com'
    );
  }

  function isYouTubePlayback(urlStr) {
    try {
      const u = new URL(urlStr);
      if (/videoplayback/i.test(u.pathname)) return true;
      if (/(^|\.)googlevideo\.com$/i.test(u.hostname)) return true;
      if (/\/youtubei\/v1\/player/i.test(u.pathname)) return false; // API JSON, não mídia
      return false;
    } catch (_) {
      return /googlevideo\.com|\/videoplayback\b/i.test(urlStr);
    }
  }

  // ---- Plataformas / players (Hotmart, clubes, CDNs de curso BR e globais) ----
  const PLATFORM_HOSTS = [
    // Hotmart (player nativo + club + CDN vod-akm)
    { id: 'hotmart', re: /(^|\.)(hotmart\.com|hotm\.art|buildstaging\.com)$/i, label: 'Hotmart' },
    // Checkouts / áreas de membros BR
    { id: 'eduzz', re: /(^|\.)(eduzz\.com|astronauta\.eduzz\.com|myeduzz\.com)$/i, label: 'Eduzz' },
    { id: 'kiwify', re: /(^|\.)kiwify\.(com\.br|com|app)$/i, label: 'Kiwify' },
    { id: 'monetizze', re: /(^|\.)monetizze\.com\.br$/i, label: 'Monetizze' },
    { id: 'braip', re: /(^|\.)(braip\.com|braip\.app)$/i, label: 'Braip' },
    { id: 'ticto', re: /(^|\.)ticto\.(com\.br|app)$/i, label: 'Ticto' },
    { id: 'cademi', re: /(^|\.)cademi\.com\.br$/i, label: 'Cademi' },
    { id: 'memberkit', re: /(^|\.)memberkit\.com\.br$/i, label: 'MemberKit' },
    { id: 'lastlink', re: /(^|\.)lastlink\.com$/i, label: 'Lastlink' },
    { id: 'greenn', re: /(^|\.)(greenn\.com\.br|appgreenn\.com)$/i, label: 'Greenn' },
    { id: 'herospark', re: /(^|\.)(herospark\.com|perfectpay\.com\.br)$/i, label: 'HeroSpark' },
    { id: 'guru', re: /(^|\.)(digitalmanager\.guru|dm\.guru)$/i, label: 'Guru' },
    { id: 'circle', re: /(^|\.)(circle\.so|software\.com\.br)$/i, label: 'Circle' },
    // Players / VOD embutidos
    { id: 'vimeo', re: /(^|\.)(vimeo\.com|vimeocdn\.com|vod-progressive\.akamaized\.net|player\.vimeo\.com)$/i, label: 'Vimeo' },
    { id: 'panda', re: /(^|\.)(pandavideo\.com\.br|pandavideo\.com|b-cdn\.net)$/i, label: 'Panda' },
    { id: 'jmv', re: /(^|\.)(jmvstream\.com|jmvstream\.net)$/i, label: 'JMV' },
    { id: 'spalla', re: /(^|\.)(spalla\.io|cdn\.spalla\.io)$/i, label: 'Spalla' },
    { id: 'wistia', re: /(^|\.)(wistia\.com|wistia\.net|wi\.st)$/i, label: 'Wistia' },
    { id: 'mux', re: /(^|\.)(mux\.com|stream\.mux\.com|image\.mux\.com)$/i, label: 'Mux' },
    { id: 'brightcove', re: /(^|\.)(brightcove\.com|brightcove\.net|bcovlive\.io)$/i, label: 'Brightcove' },
    { id: 'jwplayer', re: /(^|\.)(jwplatform\.com|jwpcdn\.com|cdn\.jwplayer\.com)$/i, label: 'JWPlayer' },
    { id: 'cloudflare', re: /(^|\.)(videodelivery\.net|cloudflarestream\.com)$/i, label: 'CF Stream' },
    { id: 'bunny', re: /(^|\.)(mediadelivery\.net|bunnycdn\.com|b-cdn\.net)$/i, label: 'Bunny' },
    { id: 'teachable', re: /(^|\.)(teachable\.com|teachablecdn\.com)$/i, label: 'Teachable' },
    { id: 'hotmart', re: /vod-akm\.play\.hotmart/i, label: 'Hotmart' }
  ];

  // Hosts/path típicos de VOD Hotmart: vod-akm.play.hotmart.com/video/{id}/hls/master-t-*.m3u8
  const HOTMART_MEDIA_RE = /(?:vod[-.]?akm|play|player|content|media|video|stream)[^/]*\.(?:play\.)?hotmart\.com|(?:^|\.)hotmart\.com\/(?:embed|player|video|vod|club)|player\.hotmart|play\.hotmart|vod-akm\.play\.hotmart|\/video\/[A-Za-z0-9_-]+\/hls\//i;
  const PLATFORM_MEDIA_PATH = /\/(?:hls|dash|stream|streams|playlist|playlists|manifest|video|videos|vod|media|playback|master|index)\//i;
  const MEDIA_FILE_RE = /\.(m3u8?|mpd|mp4|m4v|m4s|webm|mkv|mov)([?#]|$)/i;
  // CDNs genéricos usados por cursos (CloudFront, Akamai, Fastly…)
  const COURSE_CDN_HOST = /\.(cloudfront\.net|akamaized\.net|akamaihd\.net|fastly\.net|stackpathcdn\.com|cdn77\.org)$/i;

  function detectPlatform(urlStr) {
    try {
      const host = new URL(urlStr).hostname.toLowerCase();
      for (const p of PLATFORM_HOSTS) {
        if (p.re.test(host) || p.re.test(urlStr)) return { id: p.id, label: p.label };
      }
      if (HOTMART_MEDIA_RE.test(urlStr) || /hotmart|hotm\.art/i.test(host)) {
        return { id: 'hotmart', label: 'Hotmart' };
      }
      // path /video/{id}/hls/master* costuma ser Hotmart mesmo em CDN espelhado
      if (/\/video\/[A-Za-z0-9_-]{6,}\/hls\/master/i.test(urlStr)) {
        return { id: 'hotmart', label: 'Hotmart' };
      }
    } catch (_) {
      if (/hotmart|hotm\.art/i.test(urlStr)) return { id: 'hotmart', label: 'Hotmart' };
      if (/eduzz/i.test(urlStr)) return { id: 'eduzz', label: 'Eduzz' };
      if (/kiwify/i.test(urlStr)) return { id: 'kiwify', label: 'Kiwify' };
      if (/pandavideo|b-cdn\.net/i.test(urlStr)) return { id: 'panda', label: 'Panda' };
      if (/vimeo|vimeocdn/i.test(urlStr)) return { id: 'vimeo', label: 'Vimeo' };
    }
    return null;
  }

  /** true se a URL parece stream/arquivo de vídeo Hotmart (não página de produto). */
  function isHotmartMedia(urlStr) {
    try {
      const u = new URL(urlStr);
      const h = u.hostname.toLowerCase();
      const isHotHost = /hotmart\.com$|hotm\.art$/i.test(h) || /hotmart|hotm\.art/i.test(h) || /vod-akm/i.test(h);
      if (isHotHost) {
        if (MEDIA_FILE_RE.test(urlStr)) return true;
        if (/\/(hls|dash|vod|stream|playlist|master|index)\//i.test(u.pathname)) return true;
        if (/play\.hotmart|vod-akm|player\.hotmart|content\.hotmart/i.test(h)) return true;
        // master-t-*.m3u8 sem extensão no path final às vezes
        if (/master[-_t]/i.test(u.pathname) && /hls|m3u8/i.test(urlStr)) return true;
        if (/\/video\/[A-Za-z0-9_-]+\//i.test(u.pathname) && /hls|dash|mp4|playlist|manifest/i.test(urlStr)) return true;
        if (/\/embed\/|\/player\//i.test(u.pathname) && MEDIA_FILE_RE.test(urlStr)) return true;
      }
      // padrão clássico mesmo se hostname variar
      if (/vod-akm\.play\.hotmart\.com\/video\//i.test(urlStr)) return true;
      // CloudFront/Akamai só conta como Hotmart se o path for o padrão vod-akm/hotmart
      if (COURSE_CDN_HOST.test(h) && /hotmart|vod-akm|\/video\/[A-Za-z0-9_-]+\/hls\/master/i.test(urlStr)) {
        return true;
      }
    } catch (_) {
      return /hotmart.*\.(m3u8?|mp4|mpd)|vod-akm\.play\.hotmart/i.test(urlStr);
    }
    return HOTMART_MEDIA_RE.test(urlStr) && (MEDIA_FILE_RE.test(urlStr) || /\/hls\/|playlist|manifest/i.test(urlStr));
  }

  /** true se URL de mídia de qualquer plataforma de curso/player conhecida. */
  function isPlatformMedia(urlStr) {
    if (isHotmartMedia(urlStr)) return true;
    try {
      const u = new URL(urlStr);
      const h = u.hostname.toLowerCase();
      const plat = detectPlatform(urlStr);
      if (!plat) {
        // CDN de curso sem host de marca
        if (COURSE_CDN_HOST.test(h) && (MEDIA_FILE_RE.test(urlStr) || PLATFORM_MEDIA_PATH.test(u.pathname))) return true;
        return false;
      }
      // páginas de login/checkout sem mídia
      if (/\/(login|checkout|cart|signup|register|pricing)(\/|$|\?)/i.test(u.pathname) && !MEDIA_FILE_RE.test(urlStr)) {
        return false;
      }
      if (MEDIA_FILE_RE.test(urlStr)) return true;
      if (PLATFORM_MEDIA_PATH.test(u.pathname)) return true;
      if (/^video\//i.test('') /* placeholder */) { /* noop */ }
      // players embutidos / API playback
      if (/(player|embed|playback|stream|vod|hls|dash)/i.test(h + u.pathname) &&
          (MEDIA_FILE_RE.test(urlStr) || /playlist|manifest|master|token|hdnts/i.test(urlStr))) {
        return true;
      }
      // Panda/Bunny: frequentemente .m3u8 ou mp4 em b-cdn / mediadelivery
      if (/b-cdn\.net|mediadelivery\.net|pandavideo/i.test(h) &&
          (MEDIA_FILE_RE.test(urlStr) || /\/play|\/video|\/hls/i.test(u.pathname))) return true;
      // Vimeo progressive / HLS
      if (/vimeocdn|vimeo|akamaized\.net/i.test(h) && (MEDIA_FILE_RE.test(urlStr) || /\/(video|exp|sep)\//i.test(u.pathname))) return true;
      // Mux / CF Stream / Spalla / Wistia
      if (/(stream\.mux|videodelivery|spalla|wistia|jwpcdn|brightcove)/i.test(h) &&
          (MEDIA_FILE_RE.test(urlStr) || PLATFORM_MEDIA_PATH.test(u.pathname))) return true;
    } catch (_) {
      return MEDIA_FILE_RE.test(urlStr) && /hotmart|eduzz|kiwify|panda|vimeo|b-cdn|cloudfront/i.test(urlStr);
    }
    return false;
  }

  /**
   * Analisa URL do YouTube/googlevideo e devolve metadados úteis para download.
   */
  function parseYouTube(urlStr) {
    const out = {
      isYt: false,
      isPlayback: false,
      itag: 0,
      mime: '',
      quality: '',
      clen: 0,
      isVideo: false,
      isAudio: false,
      videoId: '',
      container: '',
      dedupeKey: ''
    };
    let u;
    try { u = new URL(urlStr); } catch (_) { return out; }
    if (!isYouTubeHost(u.hostname) && !/videoplayback/i.test(u.pathname)) return out;
    out.isYt = true;
    out.isPlayback = isYouTubePlayback(urlStr);
    if (!out.isPlayback) return out;

    out.itag = parseInt(q(urlStr, 'itag') || '0', 10) || 0;
    out.videoId = q(urlStr, 'id') || q(urlStr, 'v') || '';
    // mime=video%2Fmp4 ou mime=audio/webm
    let mime = q(urlStr, 'mime') || '';
    try { mime = decodeURIComponent(mime); } catch (_) {}
    out.mime = mime;
    out.clen = parseInt(q(urlStr, 'clen') || q(urlStr, 'contentlength') || '0', 10) || 0;

    const meta = YT_ITAG[out.itag];
    if (meta) {
      out.quality = meta.q;
      out.container = meta.container;
      out.isVideo = meta.v;
      out.isAudio = meta.a && !meta.v ? true : meta.a && meta.v;
      if (meta.v && !meta.a) out.isAudio = false;
      if (!meta.v && meta.a) { out.isVideo = false; out.isAudio = true; }
      if (meta.v && meta.a) { out.isVideo = true; out.isAudio = true; }
    } else {
      out.isVideo = /^video\//i.test(mime) || /\/video\//i.test(mime);
      out.isAudio = /^audio\//i.test(mime) || /\/audio\//i.test(mime);
      if (!out.isVideo && !out.isAudio) {
        // default: streams googlevideo sem mime costumam ser mídia
        out.isVideo = true;
      }
      if (/mp4/i.test(mime)) out.container = 'mp4';
      else if (/webm/i.test(mime)) out.container = 'webm';
      else if (/mp4a|m4a|mp4/i.test(mime) && out.isAudio) out.container = 'm4a';
    }

    // chave estável (sem range/rn — YouTube reemite a cada pedaço)
    out.dedupeKey = [
      'yt',
      out.videoId || u.hostname,
      out.itag || '0',
      out.mime || '',
      // lmt / expire ajudam a distinguir gerações, mas itag+id basta
    ].join('|');

    return out;
  }

  /** URL “estável” para dedupe de videoplayback (remove range=). */
  function normalizeMediaUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      if (!isYouTubePlayback(urlStr)) return urlStr.split('#')[0];
      ['range', 'rn', 'rbuf', 'alr', 'cpn', 'cver', 'c'].forEach((k) => u.searchParams.delete(k));
      return u.toString();
    } catch (_) {
      return String(urlStr || '').split('#')[0];
    }
  }

  function extOfUrl(urlStr) {
    try {
      const u = new URL(urlStr, 'https://dummy.local');
      const base = (u.pathname || '').split('/').pop() || '';
      const m = /\.([a-z0-9]{1,8})$/i.exec(base);
      if (m) return m[1].toLowerCase();
    } catch (_) {
      const m = /\.([a-z0-9]{1,8})(?:\?|#|$)/i.exec(String(urlStr || ''));
      if (m) return m[1].toLowerCase();
    }
    return '';
  }

  function kindFromMime(mime) {
    const m = String(mime || '').toLowerCase().split(';')[0].trim();
    if (!m) return null;
    for (const rule of MIME_RULES) {
      if (rule.re.test(m)) return rule.kind;
    }
    return null;
  }

  function classify(url, mime, size) {
    const out = {
      match: false,
      isVideo: false,
      isStream: false,
      isM3u: false,
      isHls: false,
      isAudio: false,
      isYouTube: false,
      kind: '',
      subtype: '',
      ext: '',
      confidence: 0,
      skipSegment: false,
      quality: '',
      itag: 0,
      dedupeKey: '',
      labelHint: ''
    };
    const u = String(url || '').trim();
    if (!u || !/^https?:\/\//i.test(u)) return out;
    if (/^https?:\/\/127\.0\.0\.1\b/i.test(u)) return out;

    // ---------- Hotmart / players de curso (antes de YouTube genérico) ----------
    const plat = detectPlatform(u) || (isPlatformMedia(u) ? { id: 'course', label: 'Curso' } : null);
    const looksMedia = isPlatformMedia(u) || isHotmartMedia(u) ||
      /\.m3u8?([?#]|$)/i.test(u) || /\.mpd([?#]|$)/i.test(u) ||
      /\.(mp4|m4v|webm|mkv)([?#]|$)/i.test(u) || PLATFORM_MEDIA_PATH.test(u) ||
      /^video\//i.test(mime || '') || /mpegurl|dash\+xml/i.test(mime || '');
    if (plat && looksMedia) {
      const ext = extOfUrl(u);
      const isM3u = ext === 'm3u' || ext === 'm3u8' || /\.m3u8?\b/i.test(u);
      const isHls = ext === 'm3u8' || /m3u8/i.test(u) || /\/hls\//i.test(u);
      const isDash = ext === 'mpd' || /\.mpd\b/i.test(u);
      const isFile = VIDEO_SET.has(ext);
      // se for só página de produto/club sem mídia, não marca
      if (!isM3u && !isHls && !isDash && !isFile && !/^video\//i.test(mime || '') && !PLATFORM_MEDIA_PATH.test(u) &&
          !isHotmartMedia(u) && !isPlatformMedia(u)) {
        return {
          match: false, isVideo: false, isStream: false, isM3u: false, isHls: false, isAudio: false,
          isYouTube: false, kind: '', subtype: '', ext: '', confidence: 0, skipSegment: false,
          quality: '', itag: 0, dedupeKey: '', labelHint: ''
        };
      }
      // host de marca (ex.: app.hotmart.com/products) sem stream — ignora
      if (!isM3u && !isHls && !isDash && !isFile && !/^video\//i.test(mime || '') && !PLATFORM_MEDIA_PATH.test(u) &&
          !/play\.hotmart|vod-akm|player\.hotmart|\/hls\/|master-t-|\/video\/[A-Za-z0-9_-]+\/hls/i.test(u) &&
          !COURSE_CDN_HOST.test((() => { try { return new URL(u).hostname; } catch (_) { return ''; } })())) {
        const hostOnly = (() => { try { return new URL(u).hostname; } catch (_) { return ''; } })();
        if (/(^|\.)(hotmart\.com|eduzz\.com|kiwify\.|monetizze\.|cademi\.|memberkit\.)/i.test(hostOnly) &&
            !/play\.|vod|player|content|media|stream|cdn/i.test(hostOnly + u)) {
          return {
            match: false, isVideo: false, isStream: false, isM3u: false, isHls: false, isAudio: false,
            isYouTube: false, kind: '', subtype: '', ext: '', confidence: 0, skipSegment: false,
            quality: '', itag: 0, dedupeKey: '', labelHint: ''
          };
        }
      }
      out.match = true;
      out.isVideo = true;
      out.isStream = isM3u || isHls || isDash;
      out.isM3u = isM3u;
      out.isHls = isHls;
      out.kind = isM3u || isHls || isDash ? 'stream' : 'video';
      out.subtype = plat.id + (isHls ? '-hls' : isDash ? '-dash' : isM3u ? '-m3u' : '-video');
      out.ext = ext || (isHls ? 'm3u8' : isDash ? 'mpd' : '');
      out.confidence = 0.95;
      out.platform = plat.id;
      out.labelHint = plat.label + (isHls ? ' HLS' : isDash ? ' DASH' : isM3u ? ' M3U' : (ext ? ' ' + ext.toUpperCase() : ' vídeo'));
      // dedupe estável: path sem query assinada (hdnts, signature, token mudam)
      try {
        const pu = new URL(u);
        out.dedupeKey = plat.id + '|' + pu.origin + pu.pathname;
      } catch (_) {
        out.dedupeKey = plat.id + '|' + u.split('?')[0];
      }
      return out;
    }

    // ---------- YouTube / googlevideo (prioridade) ----------
    const yt = parseYouTube(u);
    if (yt.isPlayback) {
      out.isYouTube = true;
      out.match = true;
      out.itag = yt.itag;
      out.quality = yt.quality;
      out.dedupeKey = yt.dedupeKey;
      out.confidence = 0.98;
      out.ext = yt.container || '';
      if (yt.isVideo && yt.isAudio) {
        out.kind = 'video';
        out.isVideo = true;
        out.isAudio = true;
        out.subtype = 'youtube-muxed';
        out.labelHint = 'YT ' + (yt.quality || yt.itag || 'mp4');
      } else if (yt.isVideo) {
        out.kind = 'video';
        out.isVideo = true;
        out.isAudio = false;
        out.subtype = 'youtube-video';
        out.labelHint = 'YT ' + (yt.quality || 'vídeo') + ' (s/ áudio)';
      } else if (yt.isAudio) {
        out.kind = 'audio';
        out.isAudio = true;
        out.isVideo = false;
        out.subtype = 'youtube-audio';
        out.labelHint = 'YT áudio';
      } else {
        out.kind = 'video';
        out.isVideo = true;
        out.isAudio = false;
        out.subtype = 'youtube';
        out.labelHint = 'YT';
      }
      // mime da resposta reforça
      if (/^video\//i.test(mime || '') || /mime=video/i.test(u)) {
        out.isVideo = true;
        out.kind = 'video';
      }
      if (/^audio\//i.test(mime || '') || /mime=audio/i.test(u)) {
        if (!out.isVideo || /mime=audio/i.test(u)) {
          out.isAudio = true;
          if (!/mime=video/i.test(u) && !yt.isVideo) {
            out.kind = 'audio';
            out.isVideo = false;
          }
        }
      }
      const clen = yt.clen || Number(size) || 0;
      if (clen) out._clen = clen;
      return out;
    }

    const ext = extOfUrl(u);
    out.ext = ext;

    // segmentos HLS .ts pequenos
    const isTs = ext === 'ts' || ext === 'm2ts' || ext === 'mts';
    if (isTs && !/\.m3u8/i.test(u) && !isYouTubeHost((() => { try { return new URL(u).hostname; } catch (_) { return ''; } })())) {
      if ((Number(size) || 0) < 5 * 1024 * 1024) {
        out.skipSegment = true;
        return out;
      }
    }

    let kind = kindFromMime(mime);
    let confidence = kind ? 0.9 : 0;
    let subtype = '';

    if (!kind && ext) {
      if (STREAM_SET.has(ext)) {
        kind = 'stream';
        confidence = 0.95;
        subtype = ext === 'm3u8' ? 'hls' : ext === 'm3u' ? 'm3u' : ext === 'mpd' ? 'dash' : ext;
      } else if (VIDEO_SET.has(ext)) {
        kind = 'video';
        confidence = 0.9;
        subtype = ext;
      } else if (AUDIO_SET.has(ext)) {
        kind = 'audio';
        confidence = 0.9;
        subtype = ext;
      }
    }

    if (!kind) {
      const patterns = [
        { re: /[./?]m3u8(\b|[_?&#])/i, kind: 'stream', subtype: 'hls' },
        { re: /[./?]m3u(\b|[_?&#])/i, kind: 'stream', subtype: 'm3u' },
        { re: /playlist\.m3u8|master\.m3u8|index\.m3u8/i, kind: 'stream', subtype: 'hls' },
        { re: /[?&](format|type|ext)=m3u8?\b/i, kind: 'stream', subtype: 'hls' },
        { re: /\.mpd(\?|$)|\/manifest(\.mpd)?(\?|$)/i, kind: 'stream', subtype: 'dash' },
        { re: /[?&]mime=video(%2F|\/)/i, kind: 'video', subtype: 'query' },
        { re: /\/(hls|dash|stream|streams)\//i, kind: 'stream', subtype: 'path' }
      ];
      for (const p of patterns) {
        if (p.re.test(u)) {
          kind = p.kind;
          subtype = p.subtype;
          confidence = 0.8;
          break;
        }
      }
    }

    if (!kind) return out;

    out.match = true;
    out.kind = kind;
    out.subtype = subtype;
    out.confidence = confidence;
    out.isStream = kind === 'stream';
    out.isAudio = kind === 'audio';
    out.isHls = subtype === 'hls' || ext === 'm3u8';
    out.isM3u = ext === 'm3u' || ext === 'm3u8' || subtype === 'hls' || subtype === 'm3u' || /[./?]m3u8?\b/i.test(u);
    out.isVideo = kind === 'video' || out.isM3u || out.isHls || kind === 'stream';
    return out;
  }

  function isVideoOrM3u(url, mime, size) {
    const c = classify(url, mime, size);
    if (c.skipSegment) return false;
    // YouTube: incluir vídeo (e opcionalmente áudio separado)
    if (c.isYouTube) return c.isVideo || c.isAudio;
    return c.isVideo || c.isM3u || c.isHls || c.kind === 'stream';
  }

  function isAnyMedia(url, mime, size) {
    const c = classify(url, mime, size);
    return c.match && !c.skipSegment;
  }

  function label(c) {
    if (!c || !c.match) return 'mídia';
    if (c.labelHint) return c.labelHint;
    if (c.isYouTube) {
      if (c.subtype === 'youtube-audio') return 'YT áudio';
      return 'YT ' + (c.quality || c.ext || 'vídeo');
    }
    if (c.isHls || c.ext === 'm3u8') return 'HLS';
    if (c.ext === 'm3u' || c.subtype === 'm3u') return 'M3U';
    if (c.subtype === 'dash' || c.ext === 'mpd') return 'DASH';
    if (c.kind === 'stream') return 'stream';
    if (c.kind === 'audio') return 'áudio';
    if (c.ext) return c.ext.toUpperCase();
    return 'vídeo';
  }

  const api = {
    VIDEO_EXTS,
    STREAM_EXTS,
    AUDIO_EXTS,
    YT_ITAG,
    PLATFORM_HOSTS,
    extOfUrl,
    classify,
    isVideoOrM3u,
    isAnyMedia,
    label,
    kindFromMime,
    parseYouTube,
    isYouTubePlayback,
    isYouTubeHost,
    normalizeMediaUrl,
    detectPlatform,
    isHotmartMedia,
    isPlatformMedia,
    HOTMART_MEDIA_RE,
    PLATFORM_MEDIA_PATH
  };

  root.DHMediaFilter = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
