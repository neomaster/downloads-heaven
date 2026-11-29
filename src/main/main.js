'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, Notification, nativeImage, clipboard, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const TransferManager = require('./transfer-manager');
const gdrive = require('./protocols/gdrive');
const onedrive = require('./protocols/onedrive');
const dropbox = require('./protocols/dropbox');
const postActions = require('./post-actions');
const { RssManager } = require('./rss');
const { IntegrationServer, DEFAULT_PORT, parseProtocolUrl } = require('./integration-server');
const { createUseCases } = require('../core/usecases');
const { toWire } = require('../core/errors');
const { parseLaunchArgs } = require('./launch-args');
const settingsStore = require('../core/settings');

let win = null;
let tray = null;
let manager = null;
let rss = null;
let integration = null;
let uc = null;            // casos de uso (núcleo compartilhado com o sidecar)
let clipboardTimer = null;
let lastClip = '';
let quitting = false;
let bootNotice = '';

const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  return settingsStore.load(SETTINGS_FILE());
}

function saveSettings(s) {
  settingsStore.save(SETTINGS_FILE(), s);
}

// Ícone do aplicativo (build/icon.png / icon.ico). Cacheado; fallback vazio se ausente.
let _iconCache;
let _trayIconCache;

function iconCandidates(names) {
  const roots = [
    path.join(__dirname, '..', '..', 'build'),                 // dev
    path.join(process.resourcesPath || '', 'build'),           // empacotado extraResources
    process.resourcesPath || '',                               // electron-builder icon.ico na raiz
    path.join(__dirname, '..', '..')                           // raiz do projeto em dev
  ];
  const out = [];
  for (const root of roots) {
    if (!root) continue;
    for (const name of names) out.push(path.join(root, name));
  }
  return out;
}

function loadNativeIcon(paths) {
  for (const p of paths) {
    try {
      if (p && fs.existsSync(p)) {
        const img = nativeImage.createFromPath(p);
        if (img && !img.isEmpty()) return img;
      }
    } catch (_) { /* tenta o próximo */ }
  }
  return null;
}

function appIcon() {
  if (_iconCache !== undefined) return _iconCache;
  const img = loadNativeIcon(iconCandidates(['icon.png', 'icon.ico']));
  _iconCache = img || nativeImage.createEmpty();
  return _iconCache;
}

/**
 * Ícone da bandeja do Windows: PNG 512px fica borrado/errado no tray.
 * Preferimos .ico multi-resolução; senão redimensionamos para 16/32.
 */
function trayIcon() {
  if (_trayIconCache !== undefined) return _trayIconCache;
  const fromIco = loadNativeIcon(iconCandidates(['icon.ico', 'icon.png']));
  if (fromIco && !fromIco.isEmpty()) {
    try {
      // Windows: 16px nítido na bandeja; 32px em DPI alto
      const w = (IS_WIN && typeof fromIco.getSize === 'function' && fromIco.getSize().width > 32)
        ? fromIco.resize({ width: 16, height: 16, quality: 'best' })
        : fromIco;
      _trayIconCache = (w && !w.isEmpty()) ? w : fromIco;
      return _trayIconCache;
    } catch (_) {
      _trayIconCache = fromIco;
      return _trayIconCache;
    }
  }
  _trayIconCache = appIcon();
  return _trayIconCache;
}

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const TITLEBAR_H = 46;

// Cores do overlay dos botões nativos (WCO) por tema — combinam com a barra.
function overlayColors(theme) {
  return theme === 'dark'
    ? { color: '#11151B', symbolColor: '#E8ECF2' }
    : { color: '#EBEEF3', symbolColor: '#141A22' };
}

/**
 * Que "enfeite de janela" está em uso — quem fecha a janela depende disso:
 *   'mac'    → botões de trânsito nativos (à esquerda)
 *   'wco'    → Window Controls Overlay do Windows (botões nativos à direita)
 *   'custom' → sem moldura: os botões da nossa barra é que fecham
 *
 * O renderer recebe esse valor e só esconde os botões próprios quando existem
 * botões nativos de verdade. Sem isso, uma janela sem WCO ficaria **sem
 * nenhum** botão de fechar — que é justamente o sintoma de "o X não funciona".
 */
let windowChrome = 'custom';

function platformWindowOpts() {
  if (IS_MAC) {
    windowChrome = 'mac';
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 21 } };
  }
  // Windows/Linux: sempre barra própria (frame:false).
  // O WCO nativo escondia #btn-close/#btn-min/#btn-max e, com titlebar CSS
  // (60px) ≠ overlay (46px), o X do sistema ficava "morto" ou inacessível.
  // Os botões custom + IPC win:close são o caminho testado e confiável.
  windowChrome = 'custom';
  return { frame: false };
}

/** O Electron desta versão sabe desenhar o overlay de botões nativos? */
function supportsWCO() {
  try {
    // setTitleBarOverlay só existe quando o recurso está disponível
    return typeof BrowserWindow.prototype.setTitleBarOverlay === 'function';
  } catch (_) { return false; }
}

function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1280, Math.max(720, wa.width - 48));
  const height = Math.min(848, Math.max(480, wa.height - 48));
  const minWidth = Math.min(720, wa.width);
  const minHeight = Math.min(480, wa.height);
  win = new BrowserWindow({
    width, height, minWidth, minHeight,
    backgroundColor: '#0D1015', title: 'Downloads Heaven',
    icon: appIcon(),
    ...platformWindowOpts(),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true
    }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  try {
    const b = win.getBounds();
    const x = wa.x + Math.max(0, Math.round((wa.width - b.width) / 2));
    const y = wa.y + Math.max(0, Math.round((wa.height - b.height) / 2));
    win.setBounds({ x, y, width: b.width, height: b.height });
  } catch (_) { /* ok */ }

  win.on('close', (e) => {
    // X / Alt+F4 / Ctrl+W: modo passivo — esconde na bandeja (systray),
    // mantém o processo vivo. Encerramento real só com quitting=true
    // (menu "Sair" da bandeja / win:quit).
    if (!quitting) {
      e.preventDefault();
      if (tray) win.hide();
      else win.minimize();
    }
  });
  win.on('closed', () => { win = null; });
}

/**
 * Botão Fechar da janela principal: oculta na bandeja (não encerra).
 * Use encerrarApp() / win:quit para sair de verdade.
 */
function fecharJanela(w) {
  return ocultarNaBandeja(w);
}

/** Só esconde na bandeja / barra de tarefas (não encerra). */
function ocultarNaBandeja(w) {
  const alvo = w || win;
  if (!alvo || alvo.isDestroyed()) return false;
  if (tray) { alvo.hide(); return true; }
  alvo.minimize();
  return true;
}

/** Encerra o aplicativo de verdade. */
function encerrarApp() {
  quitting = true;
  try {
    if (win && !win.isDestroyed()) win.close();
  } catch (_) { /* */ }
  setImmediate(() => {
    try { app.quit(); } catch (_) { /* already quitting */ }
  });
  return true;
}

// Menu de aplicativo: no macOS é obrigatório para os atalhos padrão
// (Cmd+Q/W/C/V/A). Nas demais plataformas mantemos sem menu (barra oculta).
function menuCmd(cmd) {
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send('menu:command', cmd);
}

function buildAppMenu() {
  if (!IS_MAC) { Menu.setApplicationMenu(null); return; }
  const template = [
    {
      label: 'Downloads Heaven',
      submenu: [
        { role: 'about', label: 'Sobre o Downloads Heaven' },
        { type: 'separator' },
        { label: 'Configurações…', accelerator: 'Cmd+,', click: () => menuCmd('settings') },
        { type: 'separator' },
        { role: 'hide', label: 'Ocultar' },
        { role: 'hideOthers', label: 'Ocultar outros' },
        { role: 'unhide', label: 'Mostrar todos' },
        { type: 'separator' },
        { role: 'quit', label: 'Sair do Downloads Heaven' }
      ]
    },
    {
      label: 'Editar',
      submenu: [
        { role: 'undo', label: 'Desfazer' }, { role: 'redo', label: 'Refazer' },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' }, { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' }, { role: 'selectAll', label: 'Selecionar tudo' }
      ]
    },
    {
      label: 'Transferências',
      submenu: [
        { label: 'Novo download', accelerator: 'Cmd+N', click: () => menuCmd('new-download') },
        { label: 'Novo upload', accelerator: 'Cmd+U', click: () => menuCmd('new-upload') }
      ]
    },
    { role: 'window', label: 'Janela', submenu: [{ role: 'minimize', label: 'Minimizar' }, { role: 'zoom', label: 'Zoom' }, { role: 'front', label: 'Trazer tudo para a frente' }] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function buildTray() {
  try {
    const ic = trayIcon();
    tray = new Tray(ic.isEmpty() ? appIcon() : ic);
    try { tray.setImage(trayIcon()); } catch (_) { /* ok */ }
    tray.setToolTip('Downloads Heaven');
    refreshTrayMenu();
    tray.on('double-click', () => showWindow());
    tray.on('click', () => showWindow());
  } catch (_) { /* alguns ambientes headless não têm bandeja */ }
}

function refreshTrayMenu() {
  if (!tray) return;
  const turbo = manager && manager.turbo;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir Downloads Heaven', click: () => showWindow() },
    { type: 'separator' },
    { label: turbo ? '⚡ Turbo: LIGADO' : 'Ativar modo turbo', click: () => { manager.setTurbo(!turbo); refreshTrayMenu(); } },
    { label: (manager && manager.settings.doNotDisturb) ? '🌙 Não perturbe: LIGADO' : 'Ativar Não perturbe', click: () => { manager.setDnd(!manager.settings.doNotDisturb); saveSettings(manager.settings); refreshTrayMenu(); } },
    { label: 'Pausar tudo', click: () => manager.list().forEach(t => manager.pause(t.id)) },
    { label: 'Retomar pausados', click: () => manager.list().forEach(t => manager.resume(t.id)) },
    { type: 'separator' },
    { label: 'Sair', click: () => { encerrarApp(); } }
  ]));
}

// Compara versões semver simples (retorna 1 se a>b, -1 se a<b, 0 se iguais).
function cmpVer(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return 1; if ((pa[i] || 0) < (pb[i] || 0)) return -1; }
  return 0;
}

// Consulta a última release no GitHub e compara com a versão atual.
function checkForUpdate() {
  return new Promise((resolve) => {
    const current = app.getVersion();
    const opt = { host: 'api.github.com', path: '/repos/neomaster/Workout/releases/latest', headers: { 'User-Agent': 'DownloadsHeaven', Accept: 'application/vnd.github+json' } };
    const req = https.get(opt, (res) => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => {
        try {
          const j = JSON.parse(b);
          const latest = (j.tag_name || '').replace(/^v/, '');
          resolve({ current, latest: latest || null, updateAvailable: latest ? cmpVer(latest, current) > 0 : false, url: j.html_url || null });
        } catch (_) { resolve({ current, latest: null, error: 'resposta inválida' }); }
      });
    });
    req.on('error', () => resolve({ current, latest: null, error: 'sem conexão' }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ current, latest: null, error: 'tempo esgotado' }); });
  });
}

function showWindow() {
  if (!win) createWindow();
  else { win.show(); win.focus(); }
}

function notify(title, body) {
  if (!manager || !manager.settings.notifications) return;
  if (manager.settings.doNotDisturb) return; // silêncio no modo Não Perturbe
  if (!Notification.isSupported()) return;
  try { new Notification({ title, body, icon: appIcon() }).show(); } catch (_) {}
}

// Barra de tarefas: progresso agregado dos downloads ativos
function updateTaskbarProgress() {
  if (!win || win.isDestroyed()) return;
  const active = manager.list().filter(t => t.status === 'active' && t.size > 0);
  if (!active.length) { win.setProgressBar(-1); return; }
  const frac = active.reduce((a, t) => a + t.transferred / t.size, 0) / active.length;
  win.setProgressBar(Math.max(0, Math.min(1, frac)));
}

// Ícones dos thumbar buttons (Windows), com fallback empacotado
function thumbIcon(name) {
  const candidates = [
    path.join(__dirname, '..', '..', 'build', name),
    path.join(process.resourcesPath || '', 'build', name)
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) { const img = nativeImage.createFromPath(p); if (!img.isEmpty()) return img; } } catch (_) {}
  }
  return nativeImage.createEmpty();
}

// Botões na miniatura da barra de tarefas: pausar tudo / retomar tudo
function updateThumbar() {
  if (!IS_WIN || !win || win.isDestroyed() || !win.setThumbarButtons) return;
  const list = manager.list();
  const hasActive = list.some(t => ['active', 'queued', 'seeding'].includes(t.status));
  const hasPaused = list.some(t => t.status === 'paused');
  const buttons = [];
  if (hasActive) buttons.push({ tooltip: 'Pausar tudo', icon: thumbIcon('thumb-pause.png'), click: () => manager.list().forEach(t => manager.pause(t.id)) });
  if (hasPaused) buttons.push({ tooltip: 'Retomar tudo', icon: thumbIcon('thumb-play.png'), click: () => manager.list().forEach(t => manager.resume(t.id)) });
  try { win.setThumbarButtons(buttons); } catch (_) {}
}

/** Envia um evento à janela, se ela existir. */
function toWindow(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/**
 * Registra um handler de IPC já com o tratamento de erro padrão: qualquer
 * exceção vira um erro estruturado (código + categoria) no formato que o
 * preload sabe reconstruir do outro lado.
 */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      throw new Error(toWire(err));
    }
  });
}

// Processa um lançamento (inicial ou repassado pela instância única):
// Jump List, protocolo, área de transferência e arquivos .torrent/.metalink.
function handleLaunchArgs(argv) {
  if (!uc) return;
  const a = parseLaunchArgs(argv);
  if (a.newDownload) menuCmd('new-download');

  if (a.pasteUrl) {
    // "Colar URL" da Jump List: um link vai direto; vários abrem o coletor
    const r = uc.clipboard(clipboard.readText() || '');
    if (r.type === 'link') { try { uc.handoff({ url: r.url }); } catch (err) { notifyError('Não foi possível baixar', err); } }
    else if (r.type === 'none') { showWindow(); menuCmd('new-download'); }
  }

  if (a.protocolUrl) {
    const p = parseProtocolUrl(a.protocolUrl);
    if (p && p.action === 'add') {
      try { uc.handoff(p); } catch (err) { notifyError('Não foi possível baixar', err); }
    } else if (p && p.action === 'grab') {
      uc.grab({ url: p.url, cookie: p.cookie, userAgent: p.userAgent })
        .catch((err) => notifyError('Falha ao coletar links', err));
    }
  }

  // arquivos .torrent/.metalink abertos pelo Explorer/Finder
  const r = uc.addMany(a.files);
  if (r.added.length) showWindow();
  if (r.failed.length) notifyError('Alguns arquivos não foram abertos', r.failed[0].error);
}

/** Notificação de falha usando a mensagem já traduzida do erro estruturado. */
function notifyError(titulo, err) {
  const msg = (err && err.message) || String(err || '');
  notify(titulo, msg);
}

// Tarefas da Jump List (Windows): clique-direito no ícone da barra de tarefas.
function setupJumpList() {
  if (!IS_WIN || !app.setUserTasks) return;
  try {
    app.setUserTasks([
      { program: process.execPath, arguments: '--new-download', title: 'Novo download', description: 'Adicionar um novo download', iconPath: process.execPath, iconIndex: 0 },
      { program: process.execPath, arguments: '--paste-url', title: 'Colar URL', description: 'Baixar a URL da área de transferência', iconPath: process.execPath, iconIndex: 0 }
    ]);
  } catch (_) {}
}

function startClipboardWatch() {
  if (clipboardTimer) return;
  lastClip = clipboard.readText();
  clipboardTimer = setInterval(() => {
    if (!manager.settings.clipboardWatch) return;
    const txt = (clipboard.readText() || '').trim();
    if (!txt || txt === lastClip || txt.length > 200000) { lastClip = txt; return; }
    lastClip = txt;
    // um link abre o Novo Download; vários abrem o coletor (regra no caso de uso)
    uc.clipboard(txt);
  }, 1200);
}

// Instância única: um segundo lançamento (ex.: clique em downloadsheaven://…)
// repassa a URL para a instância já aberta em vez de abrir outra janela.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => { handleLaunchArgs(argv); showWindow(); });
  // macOS: URLs do protocolo chegam por 'open-url'
  app.on('open-url', (e, url) => { e.preventDefault(); const p = parseProtocolUrl(url); if (p && p.action === 'add') handoff(p); });
}

app.whenReady().then(() => {
  // app.quit() no segundo processo é assíncrono: este callback ainda roda.
  if (!gotLock) return;
  const settings = loadSettings();
  const wantedDir = settings.downloadDir;
  const usableDir = settingsStore.ensureDownloadDir(wantedDir);
  if (usableDir !== wantedDir) {
    bootNotice = `A pasta "${wantedDir}" não está acessível. Downloads foram para "${usableDir}".`;
    settings.downloadDir = usableDir;
    try { saveSettings(settings); } catch (err) { console.error('[boot] não gravou a pasta substituta:', err); }
    console.error('[boot]', bootNotice);
  }
  gdrive.setTokenPath(path.join(app.getPath('userData'), 'gdrive-token.json'));
  onedrive.setTokenPath(path.join(app.getPath('userData'), 'onedrive-token.json'));
  dropbox.setTokenPath(path.join(app.getPath('userData'), 'dropbox-token.json'));

  manager = new TransferManager({
    settings,
    stateFile: path.join(app.getPath('userData'), 'transfers.json'),
    statsFile: path.join(app.getPath('userData'), 'stats.json'),
    onUpdate: (transfers) => {
      if (win && !win.isDestroyed()) win.webContents.send('transfers:update', transfers);
      updateTaskbarProgress();
      updateThumbar();
    },
    onEvent: async ({ type, transfer }) => {
      if (type === 'complete') {
        notify('Transferência concluída', transfer.filename || 'Arquivo pronto');
        // ações pós-download (apenas para downloads com arquivo local)
        if (transfer.kind === 'download' && transfer.destPath) {
          const pa = manager.settings.postActions || {};
          try { await postActions.run(transfer, pa); } catch (_) { /* silencioso */ }
          if (pa.openOnDone) { try { shell.openPath(transfer.destPath); } catch (_) {} }
        }
      } else if (type === 'error') {
        notify('Falha na transferência', (transfer.filename || 'Arquivo') + ': ' + (transfer.error || 'erro'));
      }
    }
  });

  // ---- auto-downloader por RSS ----
  rss = new RssManager({
    getFeeds: () => (manager.settings.rssFeeds || (manager.settings.rssFeeds = [])),
    persist: () => saveSettings(manager.settings),
    enqueue: ({ url, destDir }) => manager.addDownload({ url, destDir }),
    defaultDir: () => manager.settings.downloadDir
  });
  rss.start();

  // ---- integração com navegadores (servidor local + protocolo) ----
  integration = new IntegrationServer({
    onAdd: (opts) => uc.handoff(opts),
    onBatch: (items) => uc.handoffBatch(items),
    onSniff: (opts) => uc.sniff(opts),
    onGrab: (result) => { toWindow('links:found', result); showWindow(); },
    onMedia: (entry) => toWindow('media:found', (entry && entry.items) || []),
    version: app.getVersion(),
    token: manager.settings.integrationToken || null
  });

  // Casos de uso: validação e orquestração compartilhadas com o sidecar do
  // Tauri. O host injeta só o que é dele — janela, notificação e eventos.
  uc = createUseCases({
    manager,
    integration,
    settings: manager.settings,
    saveSettings: () => saveSettings(manager.settings),
    host: {
      showWindow,
      notify,
      emit: toWindow,
      startIntegration: () => { if (!integration.server) integration.start(DEFAULT_PORT).catch(() => {}); },
      stopIntegration: () => integration.stop()
    }
  });

  if (manager.settings.browserIntegration) integration.start(DEFAULT_PORT).catch(() => {});

  try { app.setAsDefaultProtocolClient('downloadsheaven'); } catch (_) {}
  handleLaunchArgs(process.argv);

  // ---- transferências ----
  handle('transfers:list', () => manager.list());
  handle('transfers:stats', () => manager.getStats());
  handle('transfers:add-download', (opts) => uc.addDownload(opts));
  handle('transfers:add-upload', (opts) => uc.addUpload(opts));
  handle('transfers:pause', (id) => manager.pause(id));
  handle('transfers:resume', (id) => manager.resume(id));
  handle('transfers:cancel', (id) => manager.cancel(id));
  handle('transfers:remove', (id) => manager.remove(id));
  handle('transfers:retry', (id) => manager.retry(id));
  handle('transfers:clear-completed', () => manager.clearCompleted());
  handle('transfers:clear-paused', () => manager.clearPaused());
  handle('transfers:set-priority', (id, p) => manager.setPriority(id, p));
  handle('transfers:move', (id, where) => manager.moveInQueue(id, where));
  handle('transfers:set-files', (id, indices) => manager.setFiles(id, indices));
  handle('transfers:set-speed-limit', (id, bps) => manager.setSpeedLimit(id, bps));
  handle('transfers:set-dnd', (on) => { const v = manager.setDnd(on); saveSettings(manager.settings); refreshTrayMenu(); return v; });
  handle('transfers:get-dnd', () => Boolean(manager.settings.doNotDisturb));
  handle('transfers:set-turbo', (on) => { manager.setTurbo(on); refreshTrayMenu(); return manager.turbo; });
  handle('transfers:get-turbo', () => manager.turbo);

  handle('transfers:open-folder', (id) => {
    const t = manager.get(id);
    if (t && t.destPath && fs.existsSync(t.destPath)) shell.showItemInFolder(t.destPath);
    else if (t && t.destDir) shell.openPath(t.destDir);
  });

  // ---- configurações ----
  handle('settings:get', () => {
    const s = manager.settings;
    if (!bootNotice) return s;
    const notice = bootNotice;
    bootNotice = '';
    return { ...s, bootNotice: notice };
  });
  handle('settings:set', (patch) => {
    uc.updateSettings(patch);
    if (patch.clipboardWatch) startClipboardWatch();
    // Windows: atualiza a cor dos botões nativos (WCO) ao trocar de tema
    if (IS_WIN && patch.theme && win && !win.isDestroyed() && win.setTitleBarOverlay) {
      try { win.setTitleBarOverlay({ ...overlayColors(patch.theme), height: TITLEBAR_H }); } catch (_) {}
    }
    refreshTrayMenu();
    return manager.settings;
  });

  // ---- diálogos ----
  handle('dialog:pick-file', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('dialog:pick-files', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('dialog:pick-torrents', async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'BitTorrent / Metalink', extensions: ['torrent', 'metalink', 'meta4'] },
        { name: 'Todos os arquivos', extensions: ['*'] }
      ]
    });
    return r.canceled ? [] : r.filePaths;
  });
  handle('dialog:pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('dialog:import-list', async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Lista de links', extensions: ['txt', 'lst', 'csv'] }]
    });
    if (r.canceled) return null;
    return fs.readFileSync(r.filePaths[0], 'utf8');
  });

  // ---- RSS ----
  handle('rss:list', () => rss.list());
  handle('rss:add', (feed) => rss.add(feed));
  handle('rss:remove', (id) => rss.remove(id));
  handle('rss:toggle', (id, enabled) => rss.toggle(id, enabled));
  handle('rss:check-now', (id) => rss.checkNow(id));

  // ---- Google Drive ----
  handle('gdrive:status', () => gdrive.status());
  handle('gdrive:connect', () => gdrive.authenticate(manager.settings));
  handle('gdrive:disconnect', () => gdrive.disconnect());

  // ---- Sobre / atualização ----
  handle('app:about', () => ({
    version: app.getVersion(),
    name: 'Downloads Heaven',
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform
  }));
  handle('app:check-update', () => checkForUpdate());

  // ---- OneDrive ----
  handle('onedrive:status', () => onedrive.status());
  handle('onedrive:connect', () => onedrive.authenticate(manager.settings));
  handle('onedrive:disconnect', () => onedrive.disconnect());

  // ---- Dropbox ----
  handle('dropbox:status', () => dropbox.status());
  handle('dropbox:connect', () => dropbox.authenticate(manager.settings));
  handle('dropbox:disconnect', () => dropbox.disconnect());

  // ---- integração com navegadores ----
  handle('integration:info', () => uc.integrationInfo());
  handle('integration:set', (enabled) => uc.setIntegrationEnabled(enabled));
  handle('integration:media', () => uc.listMedia());
  handle('integration:clear-media', () => uc.clearMedia());
  handle('integration:set-token', (token) => uc.setIntegrationToken(token));

  // ---- identificação de links ----
  handle('links:sniff', (opts) => uc.sniff(opts || {}));
  handle('links:classify', (url) => uc.classify(url));
  handle('links:parse', (text) => uc.parseLinks(text));
  handle('links:probe', (links) => uc.probeLinks(links));
  handle('transfers:add-many', (items) => uc.addMany(items));
  handle('transfers:export-queue', () => uc.exportQueue());
  handle('transfers:import-queue', (items) => uc.importQueue(items));

  // ---- controles de janela ----
  // Os controles agem sobre a janela de QUEM pediu, não sobre a principal:
  // com mais de uma janela aberta, mirar sempre em `win` faria o botão fechar
  // parecer "sem gatilho" em todas as outras.
  const janelaDe = (e) => BrowserWindow.fromWebContents(e.sender) || win;
  ipcMain.on('win:minimize', (e) => {
    const w = janelaDe(e);
    if (w && !w.isDestroyed()) w.minimize();
  });
  ipcMain.on('win:maximize', (e) => {
    const w = janelaDe(e);
    if (w && !w.isDestroyed()) w.isMaximized() ? w.unmaximize() : w.maximize();
  });
  ipcMain.on('win:close', (e) => { fecharJanela(janelaDe(e)); });
  ipcMain.on('win:quit', () => { encerrarApp(); });

  // Mesmos comandos por invoke (event.sender = janela certa).
  ipcMain.handle('win:minimize', (e) => {
    const w = janelaDe(e);
    if (!w || w.isDestroyed()) return true;
    w.minimize();
    return true;
  });
  ipcMain.handle('win:maximize', (e) => {
    const w = janelaDe(e);
    if (w && !w.isDestroyed()) w.isMaximized() ? w.unmaximize() : w.maximize();
    return true;
  });
  ipcMain.handle('win:close', (e) => fecharJanela(janelaDe(e)));
  ipcMain.handle('win:quit', () => encerrarApp());

  // Qual barra de título está em uso (o renderer decide se mostra os botões).
  handle('app:window-chrome', () => ({ mode: windowChrome, platform: process.platform }));

  // ---- Real-Debrid ----
  handle('realdebrid:status', async () => {
    const rd = require('./protocols/realdebrid');
    return rd.status(manager.settings.realDebridToken || '');
  });
  handle('realdebrid:test', async (token) => {
    const rd = require('./protocols/realdebrid');
    const t = String(token || manager.settings.realDebridToken || '').trim();
    if (!t) return { ok: false, error: 'Informe o API token (real-debrid.com/apitoken)' };
    try {
      const st = await rd.status(t);
      if (!st.connected) return { ok: false, error: 'Token inválido ou sem acesso à API' };
      return { ok: true, ...st };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  });
  handle('realdebrid:hosts', async () => {
    const rd = require('./protocols/realdebrid');
    const token = manager.settings.realDebridToken || '';
    if (!token) return { domains: [] };
    const domains = await rd.getHostDomains(token);
    return { domains, count: domains.length };
  });

  createWindow();
  buildAppMenu();
  setupJumpList();
  buildTray();
  if (IS_MAC && app.dock) { try { app.dock.setIcon(appIcon()); } catch (_) {} }
  if (settings.clipboardWatch) startClipboardWatch();

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); else showWindow(); });
}).catch((err) => {
  console.error('[boot] whenReady rejeitado:', err);
});

app.on('window-all-closed', () => {
  // Se a janela foi realmente fechada (não escondida na bandeja), encerra o app
  // no Windows/Linux. No macOS o app permanece vivo (convenção da plataforma).
  if (!IS_MAC) app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  if (clipboardTimer) clearInterval(clipboardTimer);
  if (rss) rss.stop();
  if (integration) integration.stop();
  if (manager) manager.shutdown();
});
