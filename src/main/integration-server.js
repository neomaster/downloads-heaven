'use strict';

/**
 * Servidor de integração com navegadores.
 *
 * Sobe um HTTP local (127.0.0.1) que conversa com as extensões
 * (Chrome/Edge/Opera/Firefox) e com o bookmarklet. Além de receber um download
 * avulso, ele recebe lotes, varre páginas em busca de links e registra as
 * mídias (HLS/DASH/vídeo) que a extensão detecta em cada aba.
 *
 * Rotas:
 *   GET  /ping        -> { app, version, capabilities, needsToken }
 *   POST /add         -> { url, referer?, cookie?, headers?, filename? }
 *   POST /add-batch   -> { links:[{url,…}], destDir? }         (até 500)
 *   POST /sniff       -> { url, html?, filter?, probe? } -> links classificados
 *   POST /grab        -> idem /sniff, mas abre o seletor de links no app
 *   POST /media       -> { tabUrl, tabTitle, items:[{url,type}] } registra mídias
 *   GET  /media       -> mídias detectadas recentemente
 *   OPTIONS *         -> preflight CORS
 *
 * Segurança:
 *   - Escuta apenas em 127.0.0.1 (inacessível de fora da máquina).
 *   - Rotas que alteram estado recusam requisições vindas de páginas comuns
 *     (Origin http/https). Só passam extensões (chrome-extension://,
 *     moz-extension://), chamadas sem Origin (curl/bookmarklet) ou quem
 *     apresentar o token em X-DH-Token. Isso evita que qualquer site aberto
 *     enfileire downloads no aparelho do usuário.
 *   - Corpo limitado a 2 MB (8 MB na rota /sniff, que recebe HTML).
 */

const http = require('http');
const { serialize, appError } = require('../core/errors');

const DEFAULT_PORT = 47921; // porta fixa que a extensão conhece; cai para aleatória se ocupada
const MAX_BODY = 2 * 1024 * 1024;
const MAX_BODY_SNIFF = 8 * 1024 * 1024;
const MAX_BATCH = 500;
const MAX_MEDIA = 200;

const URL_OK = /^(https?:\/\/|magnet:|ftp:|ftps:|sftp:)/i;
const EXT_ORIGIN = /^(chrome-extension|moz-extension|safari-web-extension|extension|opera-extension):\/\//i;

class IntegrationServer {
  /**
   * @param {{onAdd:Function, onBatch?:Function, onSniff?:Function,
   *          onGrab?:Function, onMedia?:Function, version?:string,
   *          token?:string|null}} o
   */
  constructor({ onAdd, onBatch, onSniff, onGrab, onMedia, version = '1.0.0', token = null }) {
    this.onAdd = onAdd;
    this.onBatch = onBatch || null;
    this.onSniff = onSniff || null;   // async ({url, html, filter, probe}) -> {links…}
    this.onGrab = onGrab || null;     // ({url, title, links}) -> abre a UI
    this.onMedia = onMedia || null;   // ({tabUrl, items}) -> notifica a UI
    this.version = version;
    this.token = token;
    this.server = null;
    this.port = null;
    this.media = [];                  // mídias detectadas pelas abas (mais novas primeiro)
  }

  _cors(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-DH-Token');
    res.setHeader('Vary', 'Origin');
  }

  /** Uma página web comum não pode acionar as rotas de escrita sem token. */
  _authorized(req) {
    if (this.token) return req.headers['x-dh-token'] === this.token;
    const origin = req.headers.origin;
    if (!origin || origin === 'null') return true;   // bookmarklet/CLI/extensão sem origin
    if (EXT_ORIGIN.test(origin)) return true;        // extensão do navegador
    return false;                                    // http(s):// = página comum → recusa
  }

  _json(res, code, obj) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  }

  /** Resposta de erro padronizada: mensagem legível + código estável. */
  _failure(res, status, err) {
    const e = serialize(err);
    return this._json(res, status, { ok: false, error: e.message, code: e.code, category: e.category });
  }

  /**
   * Lê o corpo com teto de bytes. Ao estourar, para de acumular e responde na
   * hora, mas continua drenando o que o cliente já enviou — assim ele recebe o
   * 413 em vez de um socket cortado. Se o envio insistir muito além do teto, aí
   * sim a conexão é encerrada.
   */
  _body(req, limit) {
    return new Promise((resolve) => {
      let body = '';
      let dropped = 0;
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };

      req.on('data', (d) => {
        if (done) {
          dropped += d.length;
          if (dropped > limit * 4) req.destroy();
          return;
        }
        body += d;
        if (body.length > limit) { body = ''; finish(null); }
      });
      req.on('end', () => {
        try { finish(JSON.parse(body || '{}')); }
        catch (_) { finish(body ? { url: body.trim() } : {}); }
      });
      req.on('error', () => finish(null));
      req.on('aborted', () => finish(null));
    });
  }

  /** Normaliza um item de link vindo do navegador. */
  _pick(d, fallback = {}) {
    return {
      url: String(d.url || '').trim(),
      referer: d.referer || fallback.referer || null,
      cookie: d.cookie || fallback.cookie || null,
      headers: d.headers || fallback.headers || null,
      userAgent: d.userAgent || fallback.userAgent || null,
      filename: d.filename || null,
      destDir: d.destDir || fallback.destDir || undefined
    };
  }

  /** Registra mídias detectadas em uma aba, sem duplicar. */
  recordMedia(entry) {
    const items = Array.isArray(entry.items) ? entry.items : [];
    const now = Date.now();
    for (const it of items) {
      const url = String(it.url || '').trim();
      if (!URL_OK.test(url)) continue;
      const i = this.media.findIndex(m => m.url === url);
      if (i >= 0) { this.media[i].at = now; continue; }
      this.media.unshift({
        url,
        type: it.type || '',
        size: Number(it.size) || 0,
        tabUrl: entry.tabUrl || '',
        tabTitle: entry.tabTitle || '',
        at: now
      });
    }
    if (this.media.length > MAX_MEDIA) this.media.length = MAX_MEDIA;
    return this.media.length;
  }

  listMedia() { return this.media.slice(); }
  clearMedia() { this.media = []; return true; }

  async _handle(req, res) {
    this._cors(res, req.headers.origin);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url, 'http://127.0.0.1');
    const route = url.pathname.replace(/\/+$/, '') || '/';

    // ---- handshake (aberto: só informa que o app existe) ----
    if (req.method === 'GET' && route === '/ping') {
      return this._json(res, 200, {
        app: 'Downloads Heaven',
        version: this.version,
        capabilities: ['add', 'add-batch', 'sniff', 'grab', 'media'],
        needsToken: Boolean(this.token)
      });
    }

    if (req.method === 'GET' && route === '/media') {
      if (!this._authorized(req)) return this._failure(res, 403, appError('sec.origin_denied'));
      return this._json(res, 200, { ok: true, items: this.listMedia() });
    }

    if (req.method !== 'POST') return this._failure(res, 404, appError('app.route_unknown'));
    if (!this._authorized(req)) return this._failure(res, 403, appError('sec.origin_denied'));

    const data = await this._body(req, route === '/sniff' || route === '/grab' ? MAX_BODY_SNIFF : MAX_BODY);
    if (data === null) return this._failure(res, 413, appError('sec.body_too_large'));

    try {
      // ---- download avulso ----
      if (route === '/add') {
        const item = this._pick(data);
        if (!URL_OK.test(item.url)) return this._failure(res, 400, appError(item.url ? 'input.url_unsupported' : 'input.url_missing', { detail: item.url || undefined }));
        const t = this.onAdd(item);
        return this._json(res, 200, { ok: true, id: t && t.id ? t.id : undefined });
      }

      // ---- lote ----
      if (route === '/add-batch') {
        const raw = Array.isArray(data.links) ? data.links : (Array.isArray(data) ? data : []);
        const items = raw
          .slice(0, MAX_BATCH)
          .map(l => this._pick(typeof l === 'string' ? { url: l } : l, data))
          .filter(l => URL_OK.test(l.url));
        if (!items.length) return this._failure(res, 400, appError('input.batch_empty'));
        const fn = this.onBatch || ((list) => list.map(i => this.onAdd(i)));
        const out = fn(items) || [];
        // o caso de uso devolve {added, failed}; um callback simples devolve a lista
        const added = Array.isArray(out) ? out : (out.added || []);
        const failed = Array.isArray(out) ? [] : (out.failed || []);
        return this._json(res, 200, {
          ok: failed.length === 0,
          added: added.length,
          ids: added.map(t => t && t.id).filter(Boolean),
          failed: failed.length,
          errors: failed.map(f => ({ url: f.url, code: f.error && f.error.code, message: f.error && f.error.message }))
        });
      }

      // ---- varredura de links (não enfileira) ----
      if (route === '/sniff' || route === '/grab') {
        if (!this.onSniff) return this._failure(res, 501, appError('app.capability_missing', { detail: 'varredura' }));
        const target = String(data.url || '').trim();
        if (!/^https?:\/\//i.test(target)) return this._failure(res, 400, appError(target ? 'input.page_invalid' : 'input.page_missing'));
        const out = await this.onSniff({
          url: target,
          html: typeof data.html === 'string' ? data.html : undefined,
          filter: data.filter || null,
          probe: Boolean(data.probe),
          cookie: data.cookie || null,
          userAgent: data.userAgent || null
        });
        if (route === '/grab' && this.onGrab) this.onGrab(out);
        return this._json(res, 200, { ok: true, ...out });
      }

      // ---- mídias detectadas na aba ----
      if (route === '/media') {
        const n = this.recordMedia(data);
        if (this.onMedia) this.onMedia({ tabUrl: data.tabUrl || '', items: this.listMedia() });
        return this._json(res, 200, { ok: true, count: n });
      }

      if (route === '/media/clear') { this.clearMedia(); return this._json(res, 200, { ok: true }); }
    } catch (err) {
      const e = serialize(err);
      // erro de entrada é 400; falha interna é 500 — o navegador sabe diferenciar
      const status = ['input', 'security'].includes(e.category) ? 400 : 500;
      return this._failure(res, status, err);
    }

    return this._failure(res, 404, appError('app.route_unknown'));
  }

  start(port = DEFAULT_PORT) {
    const listener = (req, res) => {
      Promise.resolve(this._handle(req, res)).catch(() => { try { res.writeHead(500); res.end(); } catch (_) {} });
    };
    return new Promise((resolve) => {
      this.server = http.createServer(listener);
      this.server.on('error', () => {
        // porta ocupada → tenta uma aleatória
        this.server = http.createServer(listener);
        this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
      });
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  stop() { if (this.server) { try { this.server.close(); } catch (_) {} this.server = null; } }
}

/**
 * Interpreta uma URL do protocolo customizado usado pelo bookmarklet/IE:
 *   downloadsheaven://add?url=<enc>&referer=<enc>&cookie=<enc>
 *   downloadsheaven://grab?url=<enc>            (varrer a página)
 * Retorna { action, url, referer, cookie, userAgent, filename } ou null.
 */
function parseProtocolUrl(str) {
  try {
    const u = new URL(String(str));
    if (u.protocol !== 'downloadsheaven:') return null;
    const action = (u.host || u.pathname.replace(/^\/+/, '')) || 'add';
    const q = u.searchParams;
    const url = q.get('url');
    if (!url) return null;
    if (action === 'grab') {
      if (!/^https?:\/\//i.test(url)) return null;
    } else if (!URL_OK.test(url)) return null;
    return {
      action,
      url,
      referer: q.get('referer') || null,
      cookie: q.get('cookie') || null,
      userAgent: q.get('ua') || null,
      filename: q.get('name') || null
    };
  } catch (_) { return null; }
}

module.exports = { IntegrationServer, DEFAULT_PORT, parseProtocolUrl };
