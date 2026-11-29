'use strict';

/**
 * Interpreta os argumentos de linha de comando de um lançamento (usado pela
 * Jump List do Windows, associações de arquivo e um segundo lançamento que é
 * repassado à instância única).
 *
 * Reconhece:
 *   --new-download          -> abrir o modal de novo download
 *   --paste-url             -> baixar a URL da área de transferência
 *   downloadsheaven://…     -> handoff via protocolo (bookmarklet/IE)
 *   caminho .torrent/.metalink/.meta4 -> abrir o arquivo como download
 */
function parseLaunchArgs(argv) {
  const out = { newDownload: false, pasteUrl: false, protocolUrl: null, files: [] };
  for (const a of (argv || [])) {
    if (typeof a !== 'string') continue;
    if (a === '--new-download') out.newDownload = true;
    else if (a === '--paste-url') out.pasteUrl = true;
    else if (a.startsWith('downloadsheaven://')) out.protocolUrl = a;
    else if (!a.startsWith('-') && /\.(torrent|metalink|meta4)$/i.test(a)) out.files.push(a);
  }
  return out;
}

module.exports = { parseLaunchArgs };
