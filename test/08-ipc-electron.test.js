'use strict';
// Testa o PROCESSO PRINCIPAL real (main.js) com um stub do módulo 'electron'.
// Captura os handlers IPC registrados e os invoca contra o TransferManager real,
// validando: carregamento/gravação de settings com criptografia, turbo, limites,
// estatísticas, e o roteamento add-download → progresso.

const APP_ROOT = require('path').join(__dirname, '..');

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const Module = require('module');

const ROOT = APP_ROOT;
const USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-userdata-'));

// ---- stub do módulo 'electron' ----
const ipcHandlers = new Map();
const ipcListeners = new Map();
const fakeElectron = {
  app: {
    _ready: null,
    whenReady() { return Promise.resolve(); },
    getPath() { return USERDATA; },
    getVersion() { return '1.0.0'; },
    requestSingleInstanceLock() { return true; },
    setAsDefaultProtocolClient() { return true; },
    on() {}, quit() {}
  },
  BrowserWindow: class {
    constructor() { this.webContents = { send() {} }; }
    static getAllWindows() { return [{}]; }
    loadFile() {} on() {} hide() {} show() {} focus() {}
    isDestroyed() { return false; } isMaximized() { return false; }
    minimize() {} maximize() {} unmaximize() {} close() {} destroy() {}
    setProgressBar() {}
  },
  ipcMain: {
    handle(ch, fn) { ipcHandlers.set(ch, fn); },
    on(ch, fn) { ipcListeners.set(ch, fn); }
  },
  dialog: { showOpenDialog: async () => ({ canceled: true }) },
  shell: { showItemInFolder() {}, openPath() {} },
  Tray: class { setToolTip() {} setContextMenu() {} on() {} },
  Menu: { buildFromTemplate: (x) => x, setApplicationMenu() {} },
  Notification: Object.assign(class { constructor(o) { this.o = o; } show() { fakeElectron._notifs.push(this.o); } }, { isSupported: () => true }),
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false }),
    createFromPath: () => ({ isEmpty: () => false }),
    createEmpty: () => ({ isEmpty: () => true })
  },
  clipboard: { readText: () => '' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    // "criptografia" reversível de brincadeira só p/ validar o roundtrip do main
    encryptString: (s) => Buffer.from('E|' + s, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^E\|/, '')
  },
  _notifs: []
};

// intercepta require('electron')
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'electron') return 'electron';
  return origResolve.call(this, request, ...rest);
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, ...rest);
};

async function invoke(ch, arg) {
  const fn = ipcHandlers.get(ch);
  if (!fn) throw new Error('handler ausente: ' + ch);
  return fn({}, arg);
}

// servidor de teste
const SIZE = 2 * 1024 * 1024;
const buf = crypto.randomBytes(SIZE);
const server = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    const s = +m[1], e = m[2] ? +m[2] : SIZE - 1;
    res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${SIZE}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="viacli.bin"' });
    res.end(buf.subarray(s, e + 1));
  } else { res.writeHead(200, { 'content-length': SIZE, 'accept-ranges': 'bytes' }); res.end(buf); }
});

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

(async () => {
  // carrega o main real → registra IPC e roda app.whenReady()
  require(path.join(ROOT, 'src/main/main.js'));
  await new Promise(r => setTimeout(r, 300)); // deixa o whenReady().then() rodar

  if (ipcHandlers.size < 15) throw new Error('poucos handlers registrados: ' + ipcHandlers.size);
  ok(`main.js registrou ${ipcHandlers.size} handlers IPC + ${ipcListeners.size} listeners`);

  // settings padrão
  let s = await invoke('settings:get');
  if (!s.downloadDir) throw new Error('settings sem downloadDir');
  ok('settings:get devolve configuração padrão (dir=' + path.basename(s.downloadDir) + ')');

  // grava credenciais sensíveis e confere criptografia no disco
  await invoke('settings:set', { googleClientSecret: 'super-secreto-xyz', downloadLimit: 500 * 1024 });
  const raw = fs.readFileSync(path.join(USERDATA, 'settings.json'), 'utf8');
  if (raw.includes('super-secreto-xyz')) throw new Error('segredo gravado em TEXTO PURO no disco!');
  if (!raw.includes('enc:v1:')) throw new Error('segredo não foi cifrado (sem prefixo enc:v1:)');
  ok('settings:set cifra o Client Secret no disco (enc:v1:…, texto puro ausente)');

  // e relê decifrando em memória
  const s2 = await invoke('settings:get');
  if (s2.googleClientSecret !== 'super-secreto-xyz') throw new Error('segredo não decifrou em memória: ' + s2.googleClientSecret);
  ok('settings:get relê o segredo decifrado em memória');

  // turbo
  const turbo = await invoke('transfers:set-turbo', true);
  if (turbo !== true) throw new Error('turbo não ligou');
  if (await invoke('transfers:get-turbo') !== true) throw new Error('get-turbo divergente');
  await invoke('transfers:set-turbo', false);
  ok('transfers:set-turbo / get-turbo funcionam');

  // download de ponta a ponta via IPC
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/viacli.bin`;
  const dest = path.join(USERDATA, 'dl');
  const t = await invoke('transfers:add-download', { url, destDir: dest });
  // aguarda concluir consultando transfers:list
  const okDone = await new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(async () => {
      const list = await invoke('transfers:list');
      const cur = list.find(x => x.id === t.id);
      if (cur && cur.status === 'completed') { clearInterval(iv); resolve(true); }
      else if (Date.now() - t0 > 20000) { clearInterval(iv); resolve(false); }
    }, 150);
  });
  if (!okDone) throw new Error('download via IPC não concluiu');
  const got = fs.readFileSync(path.join(dest, 'viacli.bin'));
  if (crypto.createHash('sha256').update(got).digest('hex') !== crypto.createHash('sha256').update(buf).digest('hex')) throw new Error('arquivo íntegro? não');
  ok('transfers:add-download baixou e concluiu íntegro via camada IPC real');

  // estatísticas refletem o download
  const st = await invoke('transfers:stats');
  if (st.totals.down < SIZE) throw new Error('stats não somou');
  ok('transfers:stats acumulou o download (' + (st.totals.down / 1048576).toFixed(1) + ' MB)');

  // notificação de conclusão foi disparada
  if (!fakeElectron._notifs.some(n => /conclu/i.test(n.title))) throw new Error('sem notificação de conclusão');
  ok('notificação de conclusão foi emitida (onEvent → Notification)');

  server.close();
  console.log(`\n${pass} verificações do processo principal passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); process.exit(1); });
