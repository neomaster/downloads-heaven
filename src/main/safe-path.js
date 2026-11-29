'use strict';

/**
 * Sanitização de nomes de arquivo vindos de fontes NÃO confiáveis
 * (Content-Disposition, XML de Metalink, API do Drive/Mega, caminhos remotos
 * de SFTP/FTP, playlists HLS…). Previne PATH TRAVERSAL — gravação fora da
 * pasta de download via "../", caminhos absolutos, bytes nulos etc.
 */

const path = require('path');

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const CONTROL = /[\x00-\x1f\x7f]/g;

/** Decodifica percent-encoding sem lançar exceção em sequências malformadas. */
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

/**
 * Reduz qualquer nome a um único componente de arquivo seguro.
 * - remove diretórios (pega só o último segmento, tratando / e \)
 * - elimina bytes de controle e nulos
 * - neutraliza ".", ".." e nomes vazios
 * - corta tamanho e nomes reservados do Windows
 */
function safeName(name, fallback = 'download') {
  let s = safeDecode(String(name == null ? '' : name));
  s = s.replace(CONTROL, '');            // bytes de controle e NUL
  s = s.split(/[\\/]/).pop();            // remove qualquer componente de diretório
  s = s.replace(/[<>:"|?*]/g, '_');      // caracteres inválidos no Windows
  s = s.trim();                          // apara espaços ANTES de tratar pontos
  s = s.replace(/^\.+/, '');             // pontos iniciais ("..", ".oculto" forjado)
  s = s.replace(/[. ]+$/, '');           // pontos/espaços finais (inválidos no Windows)
  // guarda final: vazio, "." ou ".." remanescentes -> fallback
  if (!s || s === '.' || s === '..' || WIN_RESERVED.test(s)) s = fallback;
  if (s.length > 200) {
    const ext = path.extname(s).slice(0, 20);
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

/**
 * path.join com defesa em profundidade: garante que o resultado permaneça
 * DENTRO de destDir mesmo que safeName falhe por algum motivo.
 */
function safeJoin(destDir, name) {
  const clean = safeName(name);
  const full = path.join(destDir, clean);
  const base = path.resolve(destDir);
  const resolved = path.resolve(full);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    return path.join(destDir, path.basename(clean) || 'download');
  }
  return full;
}

module.exports = { safeName, safeJoin, safeDecode };
