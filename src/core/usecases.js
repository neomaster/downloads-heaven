'use strict';

/**
 * Casos de uso do Downloads Heaven.
 *
 * Camada única entre os *hosts* (Electron `main.js` e sidecar do Tauri
 * `core/server.js`) e o núcleo (fila de transferências, identificador de links,
 * servidor de integração). Cada caso de uso:
 *
 *   1. valida a entrada e falha com um `AppError` de código estável;
 *   2. orquestra o núcleo;
 *   3. devolve um resultado explícito — incluindo **sucesso parcial**, quando
 *      parte de um lote entra na fila e parte não.
 *
 * Antes, `main.js` e `server.js` repetiam essa lógica cada um do seu jeito (e
 * o lote engolia silenciosamente os itens inválidos). Agora há um só lugar para
 * corrigir, testar e traduzir.
 *
 * Os hosts injetam apenas o que é específico deles (janela, notificação,
 * persistência), pelo objeto `host`.
 */

const linkSniffer = require('../main/link-sniffer');
const { appError, fail, wrap, serialize } = require('./errors');

const LOCAL_FILE = /\.(torrent|metalink|meta4)$/i;
const REMOTE_SCHEME = /^(https?|ftps?|sftp|magnet):/i;

/**
 * @param {{
 *   manager: object,                    // TransferManager
 *   integration?: object,               // IntegrationServer
 *   settings: object,                   // objeto de configurações vivo
 *   saveSettings?: () => void,
 *   host?: {
 *     showWindow?: () => void,
 *     notify?: (titulo: string, corpo: string) => void,
 *     emit?: (evento: string, dados: any) => void,   // links:found, media:found…
 *     startIntegration?: () => void,
 *     stopIntegration?: () => void
 *   }
 * }} deps
 */
function createUseCases(deps) {
  const { manager, integration = null, settings } = deps;
  const saveSettings = deps.saveSettings || (() => {});
  const host = deps.host || {};
  const emit = host.emit || (() => {});
  const notify = host.notify || (() => {});
  const showWindow = host.showWindow || (() => {});

  // ------------------------------------------------------------- validação

  /** Aceita endereços remotos e arquivos locais .torrent/.metalink. */
  function normalizeDownloadUrl(raw) {
    let url = String(raw == null ? '' : raw).trim();
    if (!url) fail('input.url_missing');
    // file:///C:/x.torrent → caminho local (WebTorrent prefere path nativo)
    if (/^file:\/\//i.test(url)) {
      try { url = require('url').fileURLToPath(url); } catch (_) { /* mantém url original */ }
    }
    if (REMOTE_SCHEME.test(url)) {
      const info = linkSniffer.classify(url);
      if (info.kind === 'invalid') fail('input.url_invalid', { detail: url });
      return url;
    }
    if (LOCAL_FILE.test(url)) return url;      // .torrent/.metalink no disco
    fail('input.url_unsupported', { detail: url, data: { url } });
  }

  function normalizePageUrl(raw) {
    const url = String(raw == null ? '' : raw).trim();
    if (!url) fail('input.page_missing');
    if (!/^https?:\/\//i.test(url)) fail('input.page_invalid', { data: { url } });
    return url;
  }

  /** Um item de lote pode ser texto ou objeto; o contexto do lote é herdado. */
  function normalizeItem(item, inherited = {}) {
    const raw = typeof item === 'string' ? { url: item } : (item || {});
    const rd = raw.realDebrid !== undefined ? raw.realDebrid
      : (inherited.realDebrid !== undefined ? inherited.realDebrid : undefined);
    return {
      url: String(raw.url || '').trim(),
      destDir: raw.destDir || inherited.destDir || undefined,
      filename: raw.filename || undefined,
      referer: raw.referer || inherited.referer || undefined,
      cookie: raw.cookie || inherited.cookie || undefined,
      userAgent: raw.userAgent || inherited.userAgent || undefined,
      headers: raw.headers || inherited.headers || undefined,
      auth: raw.auth || inherited.auth || undefined,
      segments: raw.segments || undefined,
      checksum: raw.checksum || undefined,
      mirrors: raw.mirrors || undefined,
      startAt: raw.startAt || undefined,
      category: raw.category || undefined,
      realDebrid: rd === true ? true : (rd === false ? false : undefined),
      rdPassword: raw.rdPassword || inherited.rdPassword || undefined
    };
  }


  const LIVE = new Set(['queued', 'active', 'paused', 'scheduled', 'seeding', 'verifying']);

  function findActiveDuplicate(url) {
    const u = String(url || '').trim();
    if (!u || !manager || typeof manager.list !== 'function') return null;
    return manager.list().find(t => t && t.kind === 'download' && t.url === u && LIVE.has(t.status)) || null;
  }

  function assertNotDuplicate(url) {
    if (settings && settings.skipDuplicates === false) return;
    const hit = findActiveDuplicate(url);
    if (hit) fail('state.duplicate', { data: { url, id: hit.id } });
  }

  // ------------------------------------------------------- transferências

  /** Enfileira um download. Lança AppError em entrada inválida. */
  function addDownload(input) {
    const item = normalizeItem(input);
    item.url = normalizeDownloadUrl(item.url);
    assertNotDuplicate(item.url);
    try {
      return manager.addDownload(item);
    } catch (err) {
      throw wrap(err, 'proto.undetectable', { url: item.url });
    }
  }

  /**
   * Enfileira um lote. Nunca lança por causa de um item ruim: devolve o que
   * entrou e o que falhou, com o motivo de cada falha.
   *
   * @returns {{ok:boolean, total:number, added:object[], failed:{url:string,error:object}[]}}
   */
  function addMany(items, inherited = {}) {
    const list = Array.isArray(items) ? items : [items];
    const added = [];
    const failed = [];
    for (const raw of list) {
      const item = normalizeItem(raw, inherited);
      try {
        item.url = normalizeDownloadUrl(item.url);
        assertNotDuplicate(item.url);
        added.push(manager.addDownload(item));
      } catch (err) {
        failed.push({ url: item.url || String(raw), error: serialize(err, 'input.url_invalid') });
      }
    }
    return { ok: failed.length === 0, total: list.length, added, failed };
  }

  /** Enfileira um upload, validando arquivo e protocolo. */
  function addUpload(input) {
    const opts = input || {};
    if (!opts.filePath) fail('input.file_missing');
    if (!opts.protocol) fail('input.field_required', { detail: 'protocolo do upload' });
    try {
      return manager.addUpload(opts);
    } catch (err) {
      throw wrap(err, 'input.file_missing', { filePath: opts.filePath });
    }
  }

  /** Uploads em lote, com o mesmo relatório parcial dos downloads. */
  function addUploads(files, target) {
    const list = Array.isArray(files) ? files : [files];
    const added = [];
    const failed = [];
    if (!list.length) return { ok: false, total: 0, added, failed: [{ url: '', error: serialize(appError('input.no_files')) }] };
    for (const filePath of list) {
      try {
        added.push(addUpload({ ...target, filePath }));
      } catch (err) {
        failed.push({ url: filePath, error: serialize(err) });
      }
    }
    return { ok: failed.length === 0, total: list.length, added, failed };
  }

  // ------------------------------------------------------ links e mídias

  /** Varre uma página (ou o HTML enviado pelo navegador). */
  async function sniff(input = {}) {
    const url = normalizePageUrl(input.url);
    try {
      return await linkSniffer.sniff(url, {
        html: input.html,
        filter: input.filter || null,
        probe: Boolean(input.probe),
        cookie: input.cookie || null,
        userAgent: input.userAgent || null,
        settings
      });
    } catch (err) {
      throw wrap(err, 'app.unknown', { url });
    }
  }

  /** Varre e abre o seletor de links na interface. */
  async function grab(input = {}) {
    const result = await sniff(input);
    emit('links:found', result);
    showWindow();
    return result;
  }

  function classify(url) { return linkSniffer.classify(url); }
  function parseLinks(text) { return linkSniffer.parseLinks(text); }

  function probeLinks(links) {
    return linkSniffer.probeLinks(Array.isArray(links) ? links : [], { settings });
  }

  /**
   * Texto copiado para a área de transferência.
   * @returns {{type:'none'} | {type:'link', url:string} | {type:'links', result:object}}
   */
  function clipboard(text) {
    const found = parseLinks(text);
    if (!found.length) return { type: 'none' };
    if (found.length === 1) {
      emit('clipboard:link', found[0]);
      showWindow();
      return { type: 'link', url: found[0] };
    }
    const result = {
      page: '', title: 'Área de transferência', total: found.length,
      links: found.map(u => linkSniffer.classify(u))
    };
    emit('links:found', result);
    showWindow();
    return { type: 'links', result };
  }

  // ---------------------------------------------------- vindo do navegador

  /** Um download entregue pela extensão/bookmarklet. */
  function handoff(input) {
    const t = addDownload(input);
    showWindow();
    notify('Download recebido do navegador', (input && input.filename) || t.filename || t.url);
    return t;
  }

  /** Um lote entregue pela extensão. Avisa quantos entraram e quantos falharam. */
  function handoffBatch(items, inherited = {}) {
    const r = addMany(items, inherited);
    showWindow();
    notify('Links recebidos do navegador',
      r.failed.length ? `${r.added.length} na fila · ${r.failed.length} ignorado(s)` : `${r.added.length} item(ns) na fila`);
    return r;
  }

  /** Mídias (HLS/DASH/vídeo) que a extensão detectou numa aba. */
  function recordMedia(entry) {
    if (!integration) fail('app.capability_missing', { detail: 'integração desativada' });
    const count = integration.recordMedia(entry || {});
    emit('media:found', integration.listMedia());
    return { count, items: integration.listMedia() };
  }

  function listMedia() { return integration ? integration.listMedia() : []; }
  function clearMedia() { return integration ? integration.clearMedia() : true; }

  // ------------------------------------------------------------ integração

  function integrationInfo() {
    return {
      enabled: Boolean(settings.browserIntegration),
      port: (integration && integration.port) || null,
      needsToken: Boolean(settings.integrationToken)
    };
  }

  function setIntegrationEnabled(enabled) {
    settings.browserIntegration = Boolean(enabled);
    saveSettings();
    if (enabled) { if (host.startIntegration) host.startIntegration(); }
    else if (host.stopIntegration) host.stopIntegration();
    return integrationInfo();
  }

  function setIntegrationToken(token) {
    const t = String(token == null ? '' : token).trim();
    settings.integrationToken = t;
    if (integration) integration.token = t || null;
    saveSettings();
    return integrationInfo();
  }


  function exportQueue() {
    const list = (manager && manager.list) ? manager.list() : [];
    return list.map(t => ({
      id: t.id,
      kind: t.kind,
      url: t.url || '',
      filename: t.filename || '',
      status: t.status,
      destDir: t.destDir || '',
      protocol: t.protocol || '',
      transferred: t.transferred || 0,
      size: t.size || 0,
      order: t.order,
      priority: t.priority
    }));
  }

  function importQueue(items) {
    const list = Array.isArray(items) ? items : [];
    return addMany(list.map(it => ({
      url: it.url,
      filename: it.filename,
      destDir: it.destDir || undefined
    })));
  }

  // --------------------------------------------------------- configurações

  function getSettings() { return settings; }

  function updateSettings(patch) {
    const p = patch || {};
    if (p.maxActive != null && !(p.maxActive >= 1 && p.maxActive <= 64)) {
      fail('input.field_required', { detail: 'transferências simultâneas entre 1 e 64' });
    }
    if (p.segments != null && !(p.segments >= 1 && p.segments <= 32)) {
      fail('input.field_required', { detail: 'conexões por download entre 1 e 32' });
    }
    if (p.proxyEnabled && !String(p.proxyUrl || settings.proxyUrl || '').trim()) {
      fail('input.field_required', { detail: 'URL do proxy' });
    }
    manager.applySettings(p);
    saveSettings();
    if (p.browserIntegration != null) {
      if (p.browserIntegration) { if (host.startIntegration) host.startIntegration(); }
      else if (host.stopIntegration) host.stopIntegration();
    }
    return settings;
  }

  return {
    // validação exposta para testes e para os hosts
    normalizeDownloadUrl, normalizePageUrl, normalizeItem,
    // transferências
    addDownload, addMany, addUpload, addUploads,
    exportQueue, importQueue,
    // links
    sniff, grab, classify, parseLinks, probeLinks, clipboard,
    // navegador
    handoff, handoffBatch, recordMedia, listMedia, clearMedia,
    // integração e configurações
    integrationInfo, setIntegrationEnabled, setIntegrationToken,
    getSettings, updateSettings
  };
}

module.exports = { createUseCases };
