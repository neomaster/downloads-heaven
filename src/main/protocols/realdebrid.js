'use strict';

/**
 * Real-Debrid — desbloqueio inteligente de hosters e magnets.
 * API: https://api.real-debrid.com/rest/1.0/
 * Token: https://real-debrid.com/apitoken
 *
 * Melhorias 1.5:
 *  - cache de domínios suportados (smart: só tenta hosters RD)
 *  - unrestrict de pastas (/unrestrict/folder)
 *  - magnets: espera cloud + desbloqueia o maior arquivo (ou todos)
 *  - status com premium/expiração e tráfego
 *  - erros classificados (token, premium, hoster, timeout)
 */

const https = require('https');
const { URL } = require('url');

const BASE = 'https://api.real-debrid.com/rest/1.0';
const UA = 'DownloadsHeaven/1.5';

/** @type {{ at: number, domains: string[] }|null} */
let _domainsCache = null;
const DOMAINS_TTL_MS = 6 * 60 * 60 * 1000;

function request(method, apiPath, { token, form } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + apiPath);
    const headers = { Accept: 'application/json', 'User-Agent': UA };
    if (token) headers.Authorization = 'Bearer ' + token;
    let payload = null;
    if (form) {
      payload = new URLSearchParams(form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : {}; } catch (_) { json = { raw: data }; }
        if (res.statusCode >= 400) {
          const msg = (json && (json.error || json.error_code)) || ('HTTP ' + res.statusCode);
          const err = new Error(String(msg));
          err.status = res.statusCode;
          err.body = json;
          err.code = mapErrorCode(res.statusCode, json);
          return reject(err);
        }
        resolve(json);
      });
    });
    req.on('error', reject);
    req.setTimeout(45000, () => { req.destroy(new Error('timeout Real-Debrid')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function mapErrorCode(status, json) {
  const e = json && (json.error_code != null ? json.error_code : json.error);
  if (status === 401 || e === 8) return 'rd.auth';
  if (status === 403 || e === 11) return 'rd.premium';
  if (e === 16 || e === 19) return 'rd.hoster';
  if (status === 503) return 'rd.unavailable';
  return 'rd.error';
}

function isDirectRdCdn(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /(^|\.)real-debrid\.com$|(^|\.)rdb\.so$/.test(h) && /\/d\//.test(url);
  } catch (_) {
    return false;
  }
}

async function user(token) {
  return request('GET', '/user', { token });
}

async function traffic(token) {
  try {
    return await request('GET', '/traffic', { token });
  } catch (_) {
    return null;
  }
}

/** Lista de domínios de hosters (cache 6h). */
async function getHostDomains(token) {
  if (_domainsCache && (Date.now() - _domainsCache.at) < DOMAINS_TTL_MS) {
    return _domainsCache.domains;
  }
  try {
    const list = await request('GET', '/hosts/domains', { token });
    const domains = Array.isArray(list)
      ? list.map((d) => String(d).toLowerCase().replace(/^\./, ''))
      : [];
    _domainsCache = { at: Date.now(), domains };
    return domains;
  } catch (_) {
    return (_domainsCache && _domainsCache.domains) || [];
  }
}

function hostMatchesDomains(hostname, domains) {
  const h = String(hostname || '').toLowerCase();
  if (!h || !domains || !domains.length) return true; // sem lista → tenta
  return domains.some((d) => h === d || h.endsWith('.' + d));
}

async function unrestrictLink(token, link, password) {
  const form = { link: String(link || '').trim() };
  if (password) form.password = String(password);
  const r = await request('POST', '/unrestrict/link', { token, form });
  if (!r || !r.download) throw new Error('Real-Debrid não devolveu link de download');
  return {
    download: r.download,
    filename: r.filename || null,
    filesize: Number(r.filesize) || 0,
    host: r.host || null,
    id: r.id || null,
    chunks: r.chunks || null
  };
}

/** Desbloqueia todos os links de uma pasta de hoster. */
async function unrestrictFolder(token, link) {
  const r = await request('POST', '/unrestrict/folder', {
    token,
    form: { link: String(link || '').trim() }
  });
  // API devolve array de URLs geradas
  if (Array.isArray(r)) return r.map(String).filter(Boolean);
  if (r && Array.isArray(r.links)) return r.links.map(String);
  return [];
}

async function checkLink(link) {
  return request('POST', '/unrestrict/check', { form: { link: String(link || '').trim() } });
}

/**
 * Magnet via cloud RD.
 * @param {{ onProgress?: Function, signal?: {aborted:boolean}, allFiles?: boolean }} opts
 */
async function downloadMagnet(token, magnet, opts = {}) {
  const { onProgress, signal, allFiles = false } = opts;
  const added = await request('POST', '/torrents/addMagnet', {
    token,
    form: { magnet: String(magnet) }
  });
  const id = added && added.id;
  if (!id) throw new Error('Real-Debrid: falha ao adicionar magnet');

  try {
    await request('POST', '/torrents/selectFiles/' + id, { token, form: { files: 'all' } });
  } catch (_) { /* já selecionado */ }

  const deadline = Date.now() + 15 * 60 * 1000;
  let info;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw new Error('cancelado');
    info = await request('GET', '/torrents/info/' + id, { token });
    if (onProgress) {
      onProgress({
        status: info.status,
        progress: Number(info.progress) || 0,
        filename: info.filename,
        seeders: info.seeders
      });
    }
    if (info.status === 'downloaded' && Array.isArray(info.links) && info.links.length) break;
    if (['error', 'virus', 'dead'].includes(info.status)) {
      throw new Error('Real-Debrid torrent: ' + info.status);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!info || !info.links || !info.links.length) {
    throw new Error('Real-Debrid: timeout aguardando torrent no cloud');
  }

  // Desbloqueia todos e escolhe o maior (ou devolve lista)
  const unlocked = [];
  for (const link of info.links) {
    try {
      unlocked.push(await unrestrictLink(token, link));
    } catch (_) { /* ignora arquivo individual */ }
  }
  if (!unlocked.length) throw new Error('Real-Debrid: nenhum arquivo desbloqueado do torrent');

  unlocked.sort((a, b) => (b.filesize || 0) - (a.filesize || 0));
  if (allFiles) {
    return { files: unlocked, torrentId: id, originalFilename: info.filename };
  }
  return { ...unlocked[0], torrentId: id, originalFilename: info.filename, files: unlocked };
}

/**
 * Tenta desbloquear URL de hoster.
 * smart=true: só tenta se o domínio estiver na lista RD (ou lista vazia/offline).
 * @returns {Promise<object|null>} null = baixar direto
 */
async function maybeUnrestrict(token, url, opts = {}) {
  if (!token || !url) return null;
  const u = String(url).trim();
  if (!/^https?:\/\//i.test(u)) return null;
  if (isDirectRdCdn(u)) return null;

  const smart = opts.smart !== false;
  if (smart) {
    try {
      const host = new URL(u).hostname;
      const domains = await getHostDomains(token);
      if (domains.length && !hostMatchesDomains(host, domains)) {
        return null; // não é hoster RD
      }
    } catch (_) { /* tenta mesmo assim */ }
  }

  try {
    return await unrestrictLink(token, u, opts.password);
  } catch (err) {
    const code = err && (err.code || (err.body && (err.body.error_code || err.body.error)));
    // hoster não suportado / indisponível → download direto
    if (
      err.status === 503 ||
      code === 16 || code === 19 || code === 'rd.hoster' || code === 'rd.unavailable' ||
      /unsupported|unavailable|hoster/i.test(String(err.message || ''))
    ) {
      return null;
    }
    throw err;
  }
}

/**
 * Decide se deve usar RD para esta transferência.
 * t.realDebrid: true | false | undefined (herda settings)
 */
function shouldUse(settings, transfer) {
  if (!settings || !settings.realDebridToken) return false;
  if (transfer && transfer.realDebrid === false) return false;
  if (transfer && transfer.realDebrid === true) return true;
  return Boolean(settings.realDebridEnabled);
}

async function status(token) {
  if (!token) return { connected: false, premium: false };
  try {
    const u = await user(token);
    const exp = u.expiration || u.premium || null;
    let premium = false;
    if (u.type === 'premium') premium = true;
    if (typeof u.premium === 'number' && u.premium > 0) premium = true;
    if (exp && !Number.isNaN(Date.parse(exp))) premium = Date.parse(exp) > Date.now();
    let trafficInfo = null;
    try {
      const tr = await traffic(token);
      if (tr && typeof tr === 'object') trafficInfo = tr;
    } catch (_) { /* optional */ }
    return {
      connected: true,
      username: u.username || u.email || '',
      premium,
      expiration: typeof exp === 'string' ? exp : (u.expiration || null),
      points: u.points != null ? u.points : null,
      traffic: trafficInfo
    };
  } catch (_) {
    return { connected: false, premium: false };
  }
}

module.exports = {
  user,
  traffic,
  getHostDomains,
  unrestrictLink,
  unrestrictFolder,
  checkLink,
  downloadMagnet,
  maybeUnrestrict,
  shouldUse,
  status,
  isDirectRdCdn
};
