'use strict';

const { safeName } = require('../safe-path');

/**
 * BitTorrent — download (torrent/magnet, com DHT, PEX e descoberta local)
 * e seed (upload P2P com geração de magnet link) via WebTorrent.
 *
 * WebTorrent 2.x é ESM-only, por isso o import dinâmico.
 */

let _clientPromise = null;

async function getClient() {
  if (!_clientPromise) {
    _clientPromise = import('webtorrent').then(m => {
      const WebTorrent = m.default;
      const client = new WebTorrent();
      client.on('error', () => {});
      return client;
    });
  }
  return _clientPromise;
}

async function start(t, ctx) {
  const settings = ctx.settings || {};
  const rd = require('./realdebrid');

  // Magnet via Real-Debrid (cloud) quando ativo
  if (
    t.kind === 'download' &&
    rd.shouldUse(settings, t) &&
    settings.realDebridToken &&
    settings.realDebridMagnets !== false &&
    /^magnet:/i.test(String(t.url || ''))
  ) {
    const httpProto = require('./http');
    let aborted = false;
    const controller = {
      done: null,
      pause: () => { aborted = true; },
      cancel: () => { aborted = true; }
    };
    controller.done = (async () => {
      const unlocked = await rd.downloadMagnet(settings.realDebridToken, t.url, {
        onProgress: (p) => {
          if (aborted) return;
          ctx.onProgress({
            filename: p.filename || t.filename,
            status: 'downloading',
            note: 'RD cloud ' + (p.status || '') + ' ' + (p.progress || 0) + '%'
          });
        },
        signal: { get aborted() { return aborted; } }
      });
      if (aborted) throw new Error('cancelado');
      const proxy = {
        ...t,
        url: unlocked.download,
        filename: t.filename || unlocked.filename || unlocked.originalFilename,
        protocol: 'https',
        realDebrid: false // já desbloqueado — não reprocessar
      };
      const httpCtrl = await httpProto.start(proxy, ctx);
      controller.pause = () => { aborted = true; if (httpCtrl.pause) httpCtrl.pause(); };
      controller.cancel = () => { aborted = true; if (httpCtrl.cancel) httpCtrl.cancel(); };
      await httpCtrl.done;
    })();
    return controller;
  }

  const client = await getClient();

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  let torrent = null;
  let interval = null;

  const cleanup = () => { if (interval) clearInterval(interval); };

  if (t.kind === 'download') {
    torrent = client.add(t.url, { path: t.destDir });

    torrent.on('metadata', () => {
      // aplica seleção prévia de arquivos, se informada (t.wantedFiles = [índices])
      applySelection(torrent, t.wantedFiles);
      ctx.onProgress({
        filename: torrent.name, size: torrent.length, magnet: torrent.magnetURI,
        infoHash: torrent.infoHash, numFiles: (torrent.files || []).length,
        files: fileList(torrent, t.wantedFiles)
      });
    });

    interval = setInterval(() => {
      if (!torrent) return;
      const seeds = typeof torrent.numSeeds === 'number'
        ? torrent.numSeeds
        : (torrent.wires ? torrent.wires.filter(w => w.isSeeder).length : 0);
      ctx.onProgress({
        transferred: torrent.downloaded,
        size: torrent.length || 0,
        speed: torrent.downloadSpeed,
        peers: torrent.numPeers,
        seeds,
        uploaded: torrent.uploaded,
        ratio: torrent.ratio,
        upSpeed: torrent.uploadSpeed,
        infoHash: torrent.infoHash,
        numFiles: (torrent.files || []).length,
        files: fileList(torrent, t.wantedFiles),
        destPath: torrent.files && torrent.files[0]
          ? require('path').join(t.destDir, torrent.files.length === 1
            ? safeName(torrent.files[0].name || torrent.name)
            : safeName(torrent.name))
          : null
      });
    }, 1000);

    torrent.on('done', () => {
      ctx.onProgress({ transferred: torrent.length, size: torrent.length });
      if (ctx.settings && ctx.settings.seedAfterDone) {
        ctx.onProgress({ status: 'seeding' });
        // continua semeando; done só resolve quando o usuário pausar/cancelar
      } else {
        cleanup();
        torrent.destroy();
        resolveDone();
      }
    });

    torrent.on('error', (err) => { cleanup(); rejectDone(err); });
  } else {
    // Upload P2P: seed do arquivo local, gera magnet link
    client.seed(t.filePath, (tor) => {
      torrent = tor;
      ctx.onProgress({ size: tor.length, magnet: tor.magnetURI, status: 'seeding' });
      interval = setInterval(() => {
        ctx.onProgress({
          transferred: tor.uploaded,
          speed: tor.uploadSpeed,
          peers: tor.numPeers,
          status: 'seeding'
        });
      }, 1000);
    });
  }

  const stop = () => {
    cleanup();
    if (torrent) { try { torrent.destroy(); } catch (_) {} }
    resolveDone();
  };

  // permite ao usuário escolher quais arquivos baixar em torrents multi-arquivo
  const selectFiles = (indices) => {
    if (!torrent) return;
    applySelection(torrent, indices);
    ctx.onProgress({ files: fileList(torrent, indices) });
  };

  return { done, pause: stop, cancel: stop, selectFiles };
}

/** Marca/desmarca os arquivos do torrent conforme a lista de índices desejados. */
function applySelection(torrent, wanted) {
  const files = torrent && torrent.files;
  if (!files || !files.length) return;
  // wanted null/undefined = todos; array = só esses índices
  const set = Array.isArray(wanted) ? new Set(wanted.map(Number)) : null;
  files.forEach((f, i) => {
    try { (set === null || set.has(i)) ? f.select() : f.deselect(); } catch (_) {}
  });
}

/** Snapshot serializável da lista de arquivos com estado de seleção. */
function fileList(torrent, wanted) {
  const files = torrent && torrent.files;
  if (!files || !files.length) return null;
  const set = Array.isArray(wanted) ? new Set(wanted.map(Number)) : null;
  return files.map((f, i) => ({
    index: i,
    name: f.name,
    length: f.length,
    progress: f.length ? Math.min(1, (f.downloaded || 0) / f.length) : 0,
    selected: set === null ? true : set.has(i)
  }));
}

module.exports = { start, fileList, applySelection };
