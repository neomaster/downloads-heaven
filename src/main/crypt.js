'use strict';

/**
 * Criptografia de credenciais em repouso.
 *
 * Ordem de preferência:
 *   1. Electron safeStorage (DPAPI/Keychain/libsecret) — prefixo enc:v1:
 *   2. Fallback AES-256-GCM com chave local (0600) — prefixo enc:v2:
 *      usado pelo sidecar Node (Tauri) e por qualquer ambiente sem Electron.
 *
 * Assim a cifragem em repouso continua funcionando na migração para Tauri,
 * sem depender do Electron. Os campos sensíveis são cifrados só na
 * serialização para disco; em memória permanecem em texto para uso.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SENSITIVE_KEYS = new Set([
  'password', 'secretAccessKey', 'googleClientSecret', 'clientSecret', 'privateKey',
  'apiKey', 'token', 'accessKeyId', 'integrationToken', 'realDebridToken', 'realDebridPassword'
]);
const PREFIX = 'enc:v1:';      // safeStorage (Electron)
const PREFIX2 = 'enc:v2:';     // AES-256-GCM local (fallback)

// Caminho do arquivo de chave local; configurável pelo host (main/sidecar).
let keyFile = null;
function setKeyFile(p) { keyFile = p; }

function getSafeStorage() {
  try {
    const { safeStorage } = require('electron');
    if (safeStorage && safeStorage.isEncryptionAvailable()) return safeStorage;
  } catch (_) { /* fora do Electron */ }
  return null;
}

// ------------------------------------------------------------ chave local AES

let _localKey;
function localKey() {
  if (_localKey) return _localKey;
  const file = keyFile || path.join(require('os').homedir(), '.downloads-heaven-key');
  try {
    _localKey = fs.readFileSync(file);
    if (_localKey.length === 32) return _localKey;
  } catch (_) { /* gera abaixo */ }
  _localKey = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, _localKey, { mode: 0o600 });
  } catch (_) { /* em memória se não puder gravar */ }
  return _localKey;
}

function aesEncrypt(v) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', localKey(), iv);
  const ct = Buffer.concat([cipher.update(v, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX2 + Buffer.concat([iv, tag, ct]).toString('base64');
}

function aesDecrypt(v) {
  const raw = Buffer.from(v.slice(PREFIX2.length), 'base64');
  const iv = raw.subarray(0, 12), tag = raw.subarray(12, 28), ct = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', localKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

// ------------------------------------------------------------ valor

function encryptValue(v) {
  if (typeof v !== 'string' || !v || v.startsWith(PREFIX) || v.startsWith(PREFIX2)) return v;
  const ss = getSafeStorage();
  if (ss) {
    try { return PREFIX + ss.encryptString(v).toString('base64'); } catch (_) { /* tenta AES */ }
  }
  try { return aesEncrypt(v); } catch (_) { return v; }
}

function decryptValue(v) {
  if (typeof v !== 'string') return v;
  if (v.startsWith(PREFIX)) {
    const ss = getSafeStorage();
    if (!ss) return v; // cifrado por safeStorage noutra máquina: não há como abrir aqui
    try { return ss.decryptString(Buffer.from(v.slice(PREFIX.length), 'base64')); } catch (_) { return v; }
  }
  if (v.startsWith(PREFIX2)) {
    try { return aesDecrypt(v); } catch (_) { return v; }
  }
  return v;
}

/** Percorre o objeto cifrando/decifrando os campos sensíveis (retorna cópia). */
function walk(obj, fn) {
  if (Array.isArray(obj)) return obj.map(x => walk(x, fn));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = (SENSITIVE_KEYS.has(k) && typeof v === 'string') ? fn(v) : walk(v, fn);
    }
    return out;
  }
  return obj;
}

const sealObject = (obj) => walk(obj, encryptValue);
const openObject = (obj) => walk(obj, decryptValue);

module.exports = { sealObject, openObject, encryptValue, decryptValue, setKeyFile, PREFIX, PREFIX2 };
