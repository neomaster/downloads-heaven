'use strict';

/**
 * Núcleo headless do Downloads Heaven — o "sidecar" do Tauri.
 *
 * Fala JSON-RPC por stdio (uma mensagem JSON por linha):
 *   entrada:  { "id": <n>, "method": "<m>", "params": {...} }
 *   saída:    { "id": <n>, "result": <v> }  |  { "id": <n>, "error": "<msg>" }
 *   eventos:  { "event": "transfers:update", "data": [...] }  (sem id)
 *
 * Contém TODA a lógica de dados já validada (TransferManager, protocolos,
 * RSS, integração). Ações nativas (diálogos, janela, abrir pasta) ficam do
 * lado do host (Tauri/Rust) — este processo não depende de GUI.
 *
 * Uso: node server.js   (o host injeta DH_USERDATA no ambiente)
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { spawn } = require('child_process');
const readline = require('readline');

const TransferManager = require('../main/transfer-manager');
const gdrive = require('../main/protocols/gdrive');
const onedrive = require('../main/protocols/onedrive');
const dropbox = require('../main/protocols/dropbox');
const { RssManager } = require('../main/rss');
const { IntegrationServer, DEFAULT_PORT } = require('../main/integration-server');
const settingsStore = require('./settings');
const { createUseCases } = require('./usecases');
const { toWire, appError } = require('./errors');

const USERDATA = process.env.DH_USERDATA || path.join(os.homedir(), '.downloads-heaven');
fs.mkdirSync(USERDATA, { recursive: true });
const SETTINGS_FILE = path.join(USERDATA, 'settings.json');
const KEY_FILE = path.join(USERDATA, 'crypt.key');
const APP_VERSION = (() => { try { return require('../../package.json').version; } catch (_) { return '1.0.0'; } })();

// ------------------------------------------------------------ saída

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function emit(event, data) { send({ event, data }); }

// abre uma URL no navegador padrão do sistema (para o OAuth headless)
function openExternal(url) {
  const cmd = process.platform === 'win32' ? 'cmd' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref(); } catch (_) {}
}

// ------------------------------------------------------------ estado

const settings = settingsStore.load(SETTINGS_FILE, KEY_FILE);
fs.mkdirSync(settings.downloadDir, { recursive: true });
gdrive.setTokenPath(path.join(USERDATA, 'gdrive-token.json'));
onedrive.setTokenPath(path.join(USERDATA, 'onedrive-token.json'));
dropbox.setTokenPath(path.join(USERDATA, 'dropbox-token.json'));

const manager = new TransferManager({
  settings,
  stateFile: path.join(USERDATA, 'transfers.json'),
  statsFile: path.join(USERDATA, 'stats.json'),
  onUpdate: (transfers) => emit('transfers:update', transfers),
  onEvent: (ev) => emit('transfer:event', { type: ev.type, id: ev.transfer && ev.transfer.id, filename: ev.transfer && ev.transfer.filename, error: ev.transfer && ev.transfer.error })
});

const rss = new RssManager({
  getFeeds: () => (settings.rssFeeds || (settings.rssFeeds = [])),
  persist: () => settingsStore.save(SETTINGS_FILE, settings),
  enqueue: ({ url, destDir }) => manager.addDownload({ url, destDir }),
  defaultDir: () => settings.downloadDir
});
rss.start();

const integration = new IntegrationServer({
  onAdd: (opts) => uc.handoff(opts),
  onBatch: (items) => uc.handoffBatch(items),
  onSniff: (opts) => uc.sniff(opts),
  onGrab: (result) => emit('links:found', result),
  onMedia: (entry) => emit('media:found', (entry && entry.items) || []),
  version: APP_VERSION,
  token: settings.integrationToken || null
});

// Casos de uso: mesma camada usada pelo Electron. O host aqui não tem janela,
// então "mostrar janela" vira um evento que o Tauri (Rust) trata.
const uc = createUseCases({
  manager,
  integration,
  settings,
  saveSettings: () => settingsStore.save(SETTINGS_FILE, settings),
  host: {
    showWindow: () => emit('window:show'),
    notify: (title, body) => emit('notify', { title, body }),
    emit,
    startIntegration: () => { if (!integration.server) integration.start(DEFAULT_PORT).catch(() => {}); },
    stopIntegration: () => integration.stop()
  }
});

if (settings.browserIntegration) integration.start(DEFAULT_PORT).catch(() => {});

function saveSettings() { settingsStore.save(SETTINGS_FILE, settings); }

function checkForUpdate() {
  return new Promise((resolve) => {
    const opt = { host: 'api.github.com', path: '/repos/neomaster/Workout/releases/latest', headers: { 'User-Agent': 'DownloadsHeaven', Accept: 'application/vnd.github+json' } };
    const req = https.get(opt, (res) => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => {
        try {
          const j = JSON.parse(b); const latest = (j.tag_name || '').replace(/^v/, '');
          const cmp = (a, bb) => { const pa = a.split('.').map(Number), pb = bb.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return 1; if ((pa[i] || 0) < (pb[i] || 0)) return -1; } return 0; };
          resolve({ current: APP_VERSION, latest: latest || null, updateAvailable: latest ? cmp(latest, APP_VERSION) > 0 : false, url: j.html_url || null });
        } catch (_) { resolve({ current: APP_VERSION, latest: null, error: 'resposta inválida' }); }
      });
    });
    req.on('error', () => resolve({ current: APP_VERSION, latest: null, error: 'sem conexão' }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ current: APP_VERSION, latest: null, error: 'tempo esgotado' }); });
  });
}

// ------------------------------------------------------------ métodos RPC

const METHODS = {
  // transferências
  'transfers.list': () => manager.list(),
  'transfers.stats': () => manager.getStats(),
  'transfers.addDownload': (p) => uc.addDownload(p),
  'transfers.exportQueue': () => uc.exportQueue(),
  'transfers.importQueue': (p) => uc.importQueue((p && p.items) || p || []),
  'transfers.addUpload': (p) => uc.addUpload(p),
  'transfers.pause': (p) => manager.pause(p.id),
  'transfers.resume': (p) => manager.resume(p.id),
  'transfers.cancel': (p) => manager.cancel(p.id),
  'transfers.remove': (p) => manager.remove(p.id),
  'transfers.retry': (p) => manager.retry(p.id),
  'transfers.clearCompleted': () => manager.clearCompleted(),
  'transfers.clearPaused': () => manager.clearPaused(),
  'transfers.setPriority': (p) => manager.setPriority(p.id, p.priority),
  'transfers.move': (p) => manager.moveInQueue(p.id, p.where),
  'transfers.setFiles': (p) => manager.setFiles(p.id, p.indices),
  'transfers.setSpeedLimit': (p) => manager.setSpeedLimit(p.id, p.bps),
  'transfers.setTurbo': (p) => { manager.setTurbo(p.on); return manager.turbo; },
  'transfers.getTurbo': () => manager.turbo,
  'transfers.setDnd': (p) => { const v = manager.setDnd(p.on); saveSettings(); return v; },
  'transfers.getDnd': () => Boolean(settings.doNotDisturb),
  'transfers.get': (p) => manager.get(p.id) || null,

  // configurações
  'settings.get': () => settings,
  'settings.set': (patch) => uc.updateSettings(patch),

  // nuvens (OAuth abre no navegador do sistema)
  'gdrive.status': () => gdrive.status(),
  'gdrive.connect': () => gdrive.authenticate(settings, openExternal),
  'gdrive.disconnect': () => gdrive.disconnect(),
  'onedrive.status': () => onedrive.status(),
  'onedrive.connect': () => onedrive.authenticate(settings, openExternal),
  'onedrive.disconnect': () => onedrive.disconnect(),
  'dropbox.status': () => dropbox.status(),
  'dropbox.connect': () => dropbox.authenticate(settings, openExternal),
  'dropbox.disconnect': () => dropbox.disconnect(),

  // RSS
  'rss.list': () => rss.list(),
  'rss.add': (p) => rss.add(p),
  'rss.remove': (p) => rss.remove(p.id),
  'rss.toggle': (p) => rss.toggle(p.id, p.enabled),
  'rss.checkNow': (p) => rss.checkNow(p.id),

  // integração / app
  'integration.info': () => uc.integrationInfo(),
  'integration.set': (p) => uc.setIntegrationEnabled(p.enabled),
  'integration.media': () => uc.listMedia(),
  'integration.clearMedia': () => uc.clearMedia(),
  'integration.setToken': (p) => uc.setIntegrationToken(p.token),

  'realdebrid.status': async () => {
    const rd = require('../main/protocols/realdebrid');
    return rd.status(settings.realDebridToken || '');
  },
  'realdebrid.test': async (p) => {
    const rd = require('../main/protocols/realdebrid');
    const t = String((p && p.token) || settings.realDebridToken || '').trim();
    if (!t) return { ok: false, error: 'Informe o API token' };
    try {
      const st = await rd.status(t);
      return { ok: st.connected, ...st };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  },
  'realdebrid.hosts': async () => {
    const rd = require('../main/protocols/realdebrid');
    const token = settings.realDebridToken || '';
    if (!token) return { domains: [], count: 0 };
    const domains = await rd.getHostDomains(token);
    return { domains, count: domains.length };
  },

  // identificação de links
  'links.sniff': (p) => uc.sniff(p),
  'links.classify': (p) => uc.classify(p.url),
  'links.parse': (p) => uc.parseLinks(p.text),
  'links.probe': (p) => uc.probeLinks(p.links),
  'transfers.addMany': (p) => uc.addMany(p.items || []),

  'app.about': () => ({ version: APP_VERSION, name: 'Downloads Heaven', node: process.versions.node, platform: process.platform }),
  'app.checkUpdate': () => checkForUpdate(),
  'app.pathFor': (p) => { const t = manager.get(p.id); return t ? { destPath: t.destPath, destDir: t.destDir } : null; },
  'app.readList': (p) => { try { return fs.readFileSync(p.path, 'utf8'); } catch (_) { return null; } },

  // encerramento limpo pedido pelo host (fechar a janela / sair do aplicativo)
  'app.shutdown': () => {
    try { manager.shutdown(); rss.stop(); integration.stop(); } catch (_) { /* segue para a saída */ }
    setTimeout(() => process.exit(0), 50);
    return { ok: true };
  },

  // handoff de URL vinda do host (protocolo/instância única)
  'app.handoff': (p) => uc.handoff(p),
  'ping': () => ({ ok: true, version: APP_VERSION })
};

// ------------------------------------------------------------ loop stdio

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch (_) { return; }
  const { id, method, params } = msg;
  const fn = METHODS[method];
  if (!fn) {
    if (id != null) send({ id, error: toWire(appError('app.method_unknown', { detail: method })) });
    return;
  }
  try {
    const result = await fn(params || {});
    if (id != null) send({ id, result: result == null ? null : result });
  } catch (err) {
    // erro estruturado: o texto transportado carrega código, categoria e se
    // vale nova tentativa; a ponte do frontend o reconstrói do outro lado
    if (id != null) send({ id, error: toWire(err) });
  }
});

process.on('SIGTERM', () => { try { manager.shutdown(); rss.stop(); integration.stop(); } catch (_) {} process.exit(0); });
process.on('SIGINT', () => process.exit(0));

// anuncia que está pronto
send({ event: 'ready', data: { version: APP_VERSION, userData: USERDATA } });
