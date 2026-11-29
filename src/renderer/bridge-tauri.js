'use strict';

/*
 * Ponte do frontend para o Tauri v2.
 *
 * Define window.dh com a MESMA interface do preload do Electron, para que o
 * renderer (app.js) rode sem alterações. Métodos de dados vão ao sidecar via
 * o comando `core_call`; ações nativas usam os plugins oficiais do Tauri.
 *
 * No Electron este arquivo não faz nada (window.__TAURI__ é indefinido e o
 * preload já definiu window.dh).
 */
(function () {
  const T = window.__TAURI__;
  if (!T || window.dh) return; // não é Tauri, ou a ponte já existe

  const invoke = T.core.invoke;
  const listen = T.event.listen;

  // Mesmo formato de erro do Electron (src/core/errors.js): o texto que volta
  // do sidecar é "DH_ERR:" + JSON do erro estruturado. Aqui ele vira um Error
  // com code/category/retryable, que é o que a interface traduz.
  const WIRE_PREFIX = 'DH_ERR:';
  function decodeError(raw) {
    const text = String((raw && raw.message) || raw || '');
    const i = text.indexOf(WIRE_PREFIX);
    if (i >= 0) {
      try {
        const info = JSON.parse(text.slice(i + WIRE_PREFIX.length));
        if (info && info.code) return info;
      } catch (_) { /* cai no genérico */ }
    }
    return { code: 'app.unknown', message: text, category: 'app', retryable: false, data: {} };
  }

  const call = (method, params) => invoke('core_call', { method, params: params || {} })
    .catch((raw) => {
      const info = decodeError(raw);
      const e = new Error(info.message);
      e.code = info.code;
      e.category = info.category;
      e.retryable = info.retryable;
      e.data = info.data || {};
      throw e;
    });

  // plugins (podem não estar todos presentes conforme a config)
  const dialog = T.dialog || {};
  const opener = T.opener || {};
  const appWindow = (T.window && T.window.getCurrentWindow) ? T.window.getCurrentWindow() : null;

  function detectPlatform() {
    const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if (/win/i.test(p)) return 'win32';
    if (/mac/i.test(p)) return 'darwin';
    return 'linux';
  }

  async function openFolder(id) {
    const info = await call('app.pathFor', { id });
    if (!info) return;
    try {
      if (info.destPath && opener.revealItemInDir) await opener.revealItemInDir(info.destPath);
      else if (info.destDir && opener.openPath) await opener.openPath(info.destDir);
    } catch (_) { /* ignore */ }
  }

  window.dh = {
    // transferências
    list: () => call('transfers.list'),
    stats: () => call('transfers.stats'),
    addDownload: (opts) => call('transfers.addDownload', opts),
    exportQueue: () => call('transfers.exportQueue'),
    importQueue: (items) => call('transfers.importQueue', { items }),
    addUpload: (opts) => call('transfers.addUpload', opts),
    pause: (id) => call('transfers.pause', { id }),
    resume: (id) => call('transfers.resume', { id }),
    cancel: (id) => call('transfers.cancel', { id }),
    remove: (id) => call('transfers.remove', { id }),
    retry: (id) => call('transfers.retry', { id }),
    clearCompleted: () => call('transfers.clearCompleted'),
    clearPaused: () => call('transfers.clearPaused'),
    setPriority: (id, priority) => call('transfers.setPriority', { id, priority }),
    move: (id, where) => call('transfers.move', { id, where }),
    setFiles: (id, indices) => call('transfers.setFiles', { id, indices }),
    setSpeedLimit: (id, bps) => call('transfers.setSpeedLimit', { id, bps }),
    setTurbo: (on) => call('transfers.setTurbo', { on }),
    getTurbo: () => call('transfers.getTurbo'),
    setDnd: (on) => call('transfers.setDnd', { on }),
    getDnd: () => call('transfers.getDnd'),

    // configurações
    getSettings: () => call('settings.get'),
    setSettings: (patch) => call('settings.set', patch),

    // nuvens
    gdriveStatus: () => call('gdrive.status'),
    gdriveConnect: () => call('gdrive.connect'),
    gdriveDisconnect: () => call('gdrive.disconnect'),
    onedriveStatus: () => call('onedrive.status'),
    onedriveConnect: () => call('onedrive.connect'),
    onedriveDisconnect: () => call('onedrive.disconnect'),
    dropboxStatus: () => call('dropbox.status'),
    dropboxConnect: () => call('dropbox.connect'),
    dropboxDisconnect: () => call('dropbox.disconnect'),

    // RSS / integração / app
    rssList: () => call('rss.list'),
    rssAdd: (feed) => call('rss.add', feed),
    rssRemove: (id) => call('rss.remove', { id }),
    rssToggle: (id, enabled) => call('rss.toggle', { id, enabled }),
    rssCheckNow: (id) => call('rss.checkNow', { id }),
    integrationInfo: () => call('integration.info'),
    integrationSet: (enabled) => call('integration.set', { enabled }),
    integrationMedia: () => call('integration.media'),
    integrationClearMedia: () => call('integration.clearMedia'),
    integrationSetToken: (token) => call('integration.setToken', { token }),
    realdebridStatus: () => call('realdebrid.status'),
    realdebridTest: (token) => call('realdebrid.test', { token }),
    realdebridHosts: () => call('realdebrid.hosts'),

    // identificação de links
    sniffLinks: (opts) => call('links.sniff', opts || {}),
    classifyLink: (url) => call('links.classify', { url }),
    parseLinks: (text) => call('links.parse', { text }),
    probeLinks: (links) => call('links.probe', { links }),
    addMany: (items) => call('transfers.addMany', { items }),
    about: () => call('app.about'),
    checkUpdate: () => call('app.checkUpdate'),

    // diálogos nativos (plugin dialog)
    pickFile: async () => (await (dialog.open ? dialog.open({ multiple: false }) : null)) || null,
    pickFiles: async () => {
      const r = dialog.open ? await dialog.open({ multiple: true }) : null;
      return Array.isArray(r) ? r : (r ? [r] : []);
    },
    pickTorrents: async () => {
      const r = dialog.open ? await dialog.open({
        multiple: true,
        filters: [{ name: 'BitTorrent / Metalink', extensions: ['torrent', 'metalink', 'meta4'] }]
      }) : null;
      return Array.isArray(r) ? r : (r ? [r] : []);
    },
    pickFolder: async () => (await (dialog.open ? dialog.open({ directory: true }) : null)) || null,
    importList: async () => {
      const f = dialog.open ? await dialog.open({ multiple: false, filters: [{ name: 'Lista de links', extensions: ['txt', 'lst', 'csv'] }] }) : null;
      return f ? call('app.readList', { path: f }) : null;
    },
    getPathForFile: (file) => (file && (file.path || file.name)) || '',
    openFolder,

    // controles de janela (frameless)
    winMinimize: () => appWindow && appWindow.minimize(),
    winMaximize: () => appWindow && appWindow.toggleMaximize(),
    // Fechar no Tauri depende de permissão declarada em capabilities. Se por
    // qualquer motivo o pedido normal for recusado, destruímos a janela — o
    // botão de fechar nunca pode ficar sem efeito, e a falha vai para o log.
    winClose: async () => {
      if (!appWindow) throw new Error('janela indisponível');
      try {
        await appWindow.close();
      } catch (err) {
        console.error('[janela] close recusado:', err);
        if (appWindow.destroy) await appWindow.destroy();
        else throw err;
      }
    },
    winQuit: async () => {
      if (!appWindow) throw new Error('janela indisponível');
      try {
        if (appWindow.destroy) await appWindow.destroy();
        else await appWindow.close();
      } catch (err) {
        console.error('[janela] quit recusado:', err);
        throw err;
      }
    },
    // no Tauri a janela é sem decoração: quem fecha é sempre a nossa barra
    windowChrome: async () => ({ mode: 'custom', platform: detectPlatform() }),

    platform: detectPlatform(),

    // eventos
    onUpdate: (cb) => listen('transfers:update', (e) => cb(e.payload)),
    onClipboardLink: (cb) => listen('clipboard:link', (e) => cb(e.payload)),
    onLinksFound: (cb) => {
      // o núcleo pede foco na janela junto com a coleta; no Electron quem faz
      // isso é o processo principal, aqui é a própria ponte
      listen('window:show', () => { if (appWindow) { appWindow.show(); appWindow.setFocus(); } });
      listen('notify', (e) => {
        const n = T.notification;
        const d = e.payload || {};
        if (n && n.sendNotification) { try { n.sendNotification({ title: d.title, body: d.body }); } catch (_) {} }
      });
      return listen('links:found', (e) => cb(e.payload));
    },
    onMediaFound: (cb) => listen('media:found', (e) => cb(e.payload)),
    onMenuCommand: (cb) => listen('menu:command', (e) => cb(e.payload))
  };
})();
