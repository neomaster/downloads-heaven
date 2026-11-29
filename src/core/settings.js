'use strict';

/**
 * Configurações compartilhadas entre o host Electron e o sidecar Node (Tauri).
 * Centraliza os padrões e a leitura/gravação (com cifragem de credenciais).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sealObject, openObject, setKeyFile } = require('../main/crypt');

function defaultDownloadDir() {
  if (process.platform === 'win32') {
    try { if (fs.existsSync('H:\\')) return 'H:\\Neomaster'; } catch (_) {}
  }
  return path.join(os.homedir(), 'Neomaster');
}

/**
 * Cria a pasta de download. Se o disco sumiu (H:\ desconectado, etc.),
 * mkdirSync lança ENOENT e o boot não pode morrer antes do IPC — senão a
 * interface chama settings:get e o Electron responde "No handler registered".
 * Devolve o caminho que ficou usável.
 */
function ensureDownloadDir(dir) {
  const mk = (p) => {
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const wanted = String(dir || '').trim();
  if (wanted) {
    try { return mk(wanted); } catch (_) { /* disco ausente ou sem permissão */ }
  }
  const fallbacks = [
    path.join(os.homedir(), 'Neomaster'),
    path.join(os.tmpdir(), 'Neomaster')
  ];
  for (const f of fallbacks) {
    if (wanted && path.resolve(f) === path.resolve(wanted)) continue;
    try { return mk(f); } catch (_) {}
  }
  return path.join(os.tmpdir(), 'Neomaster');
}

function defaults() {
  return {
    downloadDir: defaultDownloadDir(),
    maxActive: 4,
    segments: 8,
    preferHttp3: false,
    seedAfterDone: true,
    theme: 'light',
    googleClientId: '',
    googleClientSecret: '',
    onedriveClientId: '',
    dropboxAppKey: '',
    language: 'pt',
    firstRun: true,
    browserIntegration: true,
    integrationToken: '',
    downloadLimit: 0,
    uploadLimit: 0,
    autoRetry: 3,
    organize: false,
    minimizeToTray: true,
    notifications: true,
    clipboardWatch: false,
    quietHours: { enabled: false, start: '00:00', end: '07:00' },
    proxyEnabled: false,
    proxyUrl: '',
    postActions: { autoExtract: false, openOnDone: false, runCommand: '' },
    speedSchedule: [],
    rssFeeds: [],
    checkDiskSpace: true,
    doNotDisturb: false,
    skipDuplicates: true,
    // Real-Debrid 1.5
    realDebridEnabled: false,
    realDebridToken: '',
    realDebridMagnets: true,
    realDebridSmart: true,       // só tenta hosters da lista RD
    realDebridPassword: ''       // senha opcional de links protegidos
  };
}

function load(file, keyFile) {
  if (keyFile) setKeyFile(keyFile);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...defaults(), ...openObject(raw) };
  } catch (_) {
    return defaults();
  }
}

function save(file, s) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(sealObject(s), null, 2));
}

module.exports = { defaults, load, save, defaultDownloadDir, ensureDownloadDir };
