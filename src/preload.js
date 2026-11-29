'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Este preload roda em sandbox: não dá para carregar módulos do projeto, então
// o decodificador do formato de erro (src/core/errors.js -> toWire/fromWire) é
// reproduzido aqui em poucas linhas. O formato é: "DH_ERR:" + JSON do erro.
const WIRE_PREFIX = 'DH_ERR:';

function decodeError(err) {
  const raw = String((err && err.message) || err || '');
  const i = raw.indexOf(WIRE_PREFIX);
  if (i >= 0) {
    try {
      const info = JSON.parse(raw.slice(i + WIRE_PREFIX.length));
      if (info && info.code) return info;
    } catch (_) { /* cai no genérico */ }
  }
  return { code: 'app.unknown', message: raw.replace(/^Error:\s*/, ''), category: 'app', retryable: false, data: {} };
}

/**
 * Toda chamada ao processo principal passa por aqui: se ela falhar, o erro
 * estruturado (código, categoria, se vale nova tentativa) é reconstruído deste
 * lado, para a interface traduzir a mensagem em vez de exibir um texto cru.
 */
function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((err) => {
    const info = decodeError(err);
    const e = new Error(info.message);
    e.code = info.code;
    e.category = info.category;
    e.retryable = info.retryable;
    e.data = info.data || {};
    throw e;
  });
}

/**
 * Comando de janela tolerante: usa invoke (que avisa quando não há handler) e,
 * em caso de falha, repete por send. Um dos dois sempre chega.
 */
async function janela(canal) {
  try {
    return await ipcRenderer.invoke(canal);
  } catch (_) {
    ipcRenderer.send(canal);
    return true;
  }
}

contextBridge.exposeInMainWorld('dh', {
  list: () => invoke('transfers:list'),
  stats: () => invoke('transfers:stats'),
  addDownload: (opts) => invoke('transfers:add-download', opts),
  exportQueue: () => invoke('transfers:export-queue'),
  importQueue: (items) => invoke('transfers:import-queue', items),
  addUpload: (opts) => invoke('transfers:add-upload', opts),
  pause: (id) => invoke('transfers:pause', id),
  resume: (id) => invoke('transfers:resume', id),
  cancel: (id) => invoke('transfers:cancel', id),
  remove: (id) => invoke('transfers:remove', id),
  retry: (id) => invoke('transfers:retry', id),
  clearCompleted: () => invoke('transfers:clear-completed'),
  clearPaused: () => invoke('transfers:clear-paused'),
  setPriority: (id, p) => invoke('transfers:set-priority', id, p),
  move: (id, where) => invoke('transfers:move', id, where),
  setFiles: (id, indices) => invoke('transfers:set-files', id, indices),
  setSpeedLimit: (id, bps) => invoke('transfers:set-speed-limit', id, bps),
  setTurbo: (on) => invoke('transfers:set-turbo', on),
  getTurbo: () => invoke('transfers:get-turbo'),
  setDnd: (on) => invoke('transfers:set-dnd', on),
  getDnd: () => invoke('transfers:get-dnd'),
  about: () => invoke('app:about'),
  checkUpdate: () => invoke('app:check-update'),
  openFolder: (id) => invoke('transfers:open-folder', id),
  getSettings: () => invoke('settings:get'),
  setSettings: (patch) => invoke('settings:set', patch),
  pickFile: () => invoke('dialog:pick-file'),
  pickFiles: () => invoke('dialog:pick-files'),
  pickTorrents: () => invoke('dialog:pick-torrents'),
  pickFolder: () => invoke('dialog:pick-folder'),
  importList: () => invoke('dialog:import-list'),
  /** Caminho absoluto de um File (drag-drop / input). File.path some no sandbox. */
  getPathForFile: (file) => {
    try {
      if (!file) return '';
      if (typeof webUtils.getPathForFile === 'function') return webUtils.getPathForFile(file) || '';
    } catch (_) { /* */ }
    return (file && file.path) || '';
  },
  rssList: () => invoke('rss:list'),
  rssAdd: (feed) => invoke('rss:add', feed),
  rssRemove: (id) => invoke('rss:remove', id),
  rssToggle: (id, enabled) => invoke('rss:toggle', id, enabled),
  rssCheckNow: (id) => invoke('rss:check-now', id),
  gdriveStatus: () => invoke('gdrive:status'),
  gdriveConnect: () => invoke('gdrive:connect'),
  gdriveDisconnect: () => invoke('gdrive:disconnect'),
  onedriveStatus: () => invoke('onedrive:status'),
  onedriveConnect: () => invoke('onedrive:connect'),
  onedriveDisconnect: () => invoke('onedrive:disconnect'),
  dropboxStatus: () => invoke('dropbox:status'),
  dropboxConnect: () => invoke('dropbox:connect'),
  dropboxDisconnect: () => invoke('dropbox:disconnect'),
  integrationInfo: () => invoke('integration:info'),
  integrationSet: (enabled) => invoke('integration:set', enabled),
  integrationMedia: () => invoke('integration:media'),
  integrationClearMedia: () => invoke('integration:clear-media'),
  integrationSetToken: (token) => invoke('integration:set-token', token),
  sniffLinks: (opts) => invoke('links:sniff', opts),
  classifyLink: (url) => invoke('links:classify', url),
  parseLinks: (text) => invoke('links:parse', text),
  probeLinks: (links) => invoke('links:probe', links),
  addMany: (items) => invoke('transfers:add-many', items),
  // Controles de janela: tenta o caminho com resposta (invoke) e, se o
  // processo principal só tiver o ouvinte antigo, cai para o envio simples.
  // Assim uma troca de send↔handle não deixa o botão sem gatilho.
  winMinimize: () => janela('win:minimize'),
  winMaximize: () => janela('win:maximize'),
  winClose: () => janela('win:close'),
  /** Força saída do app (ignora "minimizar para a bandeja"). */
  winQuit: () => janela('win:quit'),
  windowChrome: () => invoke('app:window-chrome').catch(() => ({ mode: 'custom', platform: process.platform })),
  realdebridStatus: () => invoke('realdebrid:status'),
  realdebridTest: (token) => invoke('realdebrid:test', token),
  realdebridHosts: () => invoke('realdebrid:hosts'),
  platform: process.platform,
  onUpdate: (cb) => ipcRenderer.on('transfers:update', (_e, transfers) => cb(transfers)),
  onClipboardLink: (cb) => ipcRenderer.on('clipboard:link', (_e, link) => cb(link)),
  onLinksFound: (cb) => ipcRenderer.on('links:found', (_e, result) => cb(result)),
  onMediaFound: (cb) => ipcRenderer.on('media:found', (_e, items) => cb(items)),
  onMenuCommand: (cb) => ipcRenderer.on('menu:command', (_e, cmd) => cb(cmd))
});
