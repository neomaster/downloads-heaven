'use strict';

/**
 * Abertura da janela de consentimento OAuth, desacoplada do host.
 *
 * - No Electron: abre uma BrowserWindow.
 * - Com um "opener" injetado (sidecar Tauri/headless): delega a abertura da URL
 *   (ex.: navegador padrão do sistema) e usa um timeout como salvaguarda.
 *
 * Em ambos os casos, a captura do código continua sendo feita pelo servidor
 * de loopback de cada módulo OAuth — só a janela muda.
 *
 * Também centraliza PKCE (S256) usado por Dropbox/OneDrive.
 */

const crypto = require('crypto');

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Gera verifier + challenge PKCE (S256). */
function makePkce() {
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** Resposta HTML padrão após o callback de consentimento no loopback. */
function writeConsentOk(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<h2>Downloads Heaven</h2><p>Autenticação concluída. Pode fechar esta janela.</p>');
}

function openConsent(url, opts = {}) {
  const opener = opts.opener;
  const title = opts.title || 'Autenticação';
  const timeoutMs = opts.timeoutMs || 180000;

  if (typeof opener === 'function') {
    const cbs = [];
    let timer = setTimeout(() => { for (const cb of cbs) cb(); }, timeoutMs);
    Promise.resolve(opener(url)).catch(() => {});
    return {
      onClosed(cb) { cbs.push(cb); },
      close() { if (timer) { clearTimeout(timer); timer = null; } }
    };
  }

  // Caminho Electron
  const { BrowserWindow } = require('electron');
  const win = new BrowserWindow({
    width: 520, height: 680, title, autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true }
  });
  win.loadURL(url);
  return {
    onClosed(cb) { win.on('closed', cb); },
    close() { try { if (!win.isDestroyed()) win.destroy(); } catch (_) {} }
  };
}

module.exports = { openConsent, makePkce, base64url, writeConsentOk };
