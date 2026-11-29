'use strict';

/**
 * Auto-downloader por RSS.
 *
 * Assina feeds (RSS 2.0 / feeds de torrent), verifica em intervalo, casa cada
 * item novo contra filtros (incluir/excluir por regex) e enfileira o download
 * automaticamente. Deduplicação por GUID/link (persistida em `seen`).
 *
 * Estrutura de uma assinatura (guardada em settings.rssFeeds):
 *   { id, url, name, include, exclude, destDir, enabled, intervalMin,
 *     seen: [guids], lastCheck, lastError }
 */

const crypto = require('crypto');
const { XMLParser } = require('fast-xml-parser');
const httpProto = require('./protocols/http');

// parseTagValue/parseAttributeValue = false: guids e URLs devem permanecer
// strings (o parser numérico transformava "e1" em NaN, quebrando a dedup).
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, parseAttributeValue: false });

function toArray(x) { return x == null ? [] : (Array.isArray(x) ? x : [x]); }
function text(v) { return (v && typeof v === 'object') ? (v['#text'] != null ? String(v['#text']) : '') : (v != null ? String(v) : ''); }

/** Extrai a melhor URL de download de um item (magnet/torrent/enclosure/link). */
function itemUrl(item) {
  const enclosures = toArray(item.enclosure);
  for (const e of enclosures) {
    const url = e['@_url'];
    const type = (e['@_type'] || '').toLowerCase();
    if (url && (type.includes('bittorrent') || /\.torrent(\?|#|$)/i.test(url) || url.startsWith('magnet:'))) return url;
  }
  const link = text(item.link) || (item.link && item.link['@_href']) || '';
  if (link) return link;
  if (enclosures[0] && enclosures[0]['@_url']) return enclosures[0]['@_url'];
  return '';
}

/** Faz o parse de um XML de feed → { title, items:[{title, guid, url}] }. */
function parseFeed(xml) {
  const doc = parser.parse(xml);
  const channel = (doc.rss && doc.rss.channel) || doc.channel || (doc.feed) || null; // RSS ou Atom
  if (!channel) throw new Error('Feed RSS/Atom inválido');
  const rawItems = toArray(channel.item || channel.entry);
  const items = rawItems.map(it => {
    const title = text(it.title);
    const url = itemUrl(it);
    const guid = text(it.guid) || text(it.id) || url || title;
    return { title, guid, url };
  }).filter(i => i.url);
  return { title: text(channel.title), items };
}

/** Testa um item contra os filtros include/exclude (regex, case-insensitive). */
function matchesFilters(title, include, exclude) {
  try { if (include && !new RegExp(include, 'i').test(title)) return false; } catch (_) { /* regex inválida = ignora filtro */ }
  try { if (exclude && new RegExp(exclude, 'i').test(title)) return false; } catch (_) {}
  return true;
}

class RssManager {
  /**
   * deps:
   *  - getFeeds(): array de assinaturas (referência viva; mutada aqui)
   *  - persist(): grava as configurações
   *  - enqueue({url, destDir, name}): inicia um download
   *  - fetchText(url): opcional (para testes); padrão = HTTP interno
   *  - defaultDir(): pasta padrão de download
   */
  constructor({ getFeeds, persist, enqueue, fetchText, defaultDir }) {
    this.getFeeds = getFeeds;
    this.persist = persist || (() => {});
    this.enqueue = enqueue;
    this.fetchText = fetchText || defaultFetchText;
    this.defaultDir = defaultDir || (() => process.cwd());
    this._timer = null;
  }

  start() {
    if (this._timer) return;
    // verifica a cada 60s quais feeds estão "vencidos"
    this._timer = setInterval(() => this.tick().catch(() => {}), 60000);
    this.tick().catch(() => {});
  }

  stop() { if (this._timer) { clearInterval(this._timer); this._timer = null; } }

  list() { return this.getFeeds(); }

  add({ url, name, include, exclude, destDir, intervalMin }) {
    url = String(url || '').trim();
    if (!url) throw new Error('URL do feed vazia');
    const feed = {
      id: crypto.randomUUID(),
      url,
      name: name || url,
      include: include || '',
      exclude: exclude || '',
      destDir: destDir || this.defaultDir(),
      enabled: true,
      intervalMin: Math.max(5, Number(intervalMin) || 30),
      seen: [],
      lastCheck: 0,
      lastError: null
    };
    this.getFeeds().push(feed);
    this.persist();
    this.checkNow(feed.id).catch(() => {});
    return feed;
  }

  remove(id) {
    const feeds = this.getFeeds();
    const i = feeds.findIndex(f => f.id === id);
    if (i >= 0) { feeds.splice(i, 1); this.persist(); }
  }

  toggle(id, enabled) {
    const f = this.getFeeds().find(x => x.id === id);
    if (f) { f.enabled = enabled == null ? !f.enabled : Boolean(enabled); this.persist(); }
  }

  update(id, patch) {
    const f = this.getFeeds().find(x => x.id === id);
    if (f) { Object.assign(f, patch); this.persist(); }
  }

  async tick() {
    const now = Date.now();
    for (const feed of this.getFeeds()) {
      if (!feed.enabled) continue;
      const due = (now - (feed.lastCheck || 0)) >= (feed.intervalMin || 30) * 60000;
      if (due) await this._checkFeed(feed);
    }
  }

  async checkNow(id) {
    const feed = this.getFeeds().find(f => f.id === id);
    if (feed) return this._checkFeed(feed);
  }

  async _checkFeed(feed) {
    try {
      const xml = await this.fetchText(feed.url);
      const { items } = parseFeed(xml);
      const seen = new Set(feed.seen || []);
      let enqueued = 0;
      for (const item of items) {
        if (seen.has(item.guid)) continue;
        seen.add(item.guid);
        if (matchesFilters(item.title, feed.include, feed.exclude)) {
          try { this.enqueue({ url: item.url, destDir: feed.destDir, name: item.title }); enqueued++; } catch (_) { /* segue */ }
        }
      }
      feed.seen = Array.from(seen).slice(-500); // limita o histórico
      feed.lastCheck = Date.now();
      feed.lastError = null;
      this.persist();
      return { enqueued, total: items.length };
    } catch (err) {
      feed.lastError = String((err && err.message) || err);
      feed.lastCheck = Date.now();
      this.persist();
      return { enqueued: 0, error: feed.lastError };
    }
  }
}

async function defaultFetchText(url) {
  const res = await httpProto.request(url, {}, null);
  if (res.status >= 400) throw new Error('HTTP ' + res.status + ' ao ler o feed');
  let data = '';
  for await (const chunk of res.stream) data += chunk;
  return data;
}

module.exports = { RssManager, parseFeed, matchesFilters, itemUrl };
