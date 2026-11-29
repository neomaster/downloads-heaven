'use strict';

/**
 * Constrói um agente HTTP(S) a partir de uma URL de proxy.
 * Suporta: http://, https://, socks://, socks4://, socks5://, socks5h://
 * (com usuário:senha opcionais). Retorna null quando não há proxy.
 *
 * O agente é reutilizável e cacheado por (proxyUrl + tls).
 */

const cache = new Map();

function agentFor(proxyUrl, isTls) {
  proxyUrl = String(proxyUrl || '').trim();
  if (!proxyUrl) return null;
  const key = proxyUrl + '|' + (isTls ? 's' : 'p');
  if (cache.has(key)) return cache.get(key);

  let agent = null;
  try {
    const scheme = proxyUrl.split(':', 1)[0].toLowerCase();
    if (scheme.startsWith('socks')) {
      const { SocksProxyAgent } = require('socks-proxy-agent');
      agent = new SocksProxyAgent(proxyUrl);
    } else if (isTls) {
      const { HttpsProxyAgent } = require('https-proxy-agent');
      agent = new HttpsProxyAgent(proxyUrl);
    } else {
      const { HttpProxyAgent } = require('http-proxy-agent');
      agent = new HttpProxyAgent(proxyUrl);
    }
  } catch (err) {
    throw new Error('Proxy inválido (' + proxyUrl + '): ' + err.message);
  }
  cache.set(key, agent);
  return agent;
}

/** Retorna o proxy efetivo das configurações (respeita "sem proxy"). */
function proxyFromSettings(settings) {
  if (!settings || !settings.proxyEnabled) return '';
  return settings.proxyUrl || '';
}

module.exports = { agentFor, proxyFromSettings };
