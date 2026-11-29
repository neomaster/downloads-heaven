'use strict';

/**
 * Diagnóstico do botão FECHAR (e dos controles de janela) em um projeto
 * Electron — este ou outro.
 *
 *   node scripts/diagnose-close.js                 # analisa este projeto
 *   node scripts/diagnose-close.js "C:\\caminho\\do\\projeto"
 *
 * Procura, em ordem de probabilidade, as causas de "o X não tem gatilho":
 *
 *   1. canal de IPC desencontrado (`send` para um `handle`, ou o contrário) —
 *      falha em SILÊNCIO, é a causa nº 1;
 *   2. o clique é engolido pela região de arrastar da barra de título;
 *   3. o clique cai no ícone SVG e não sobe até o botão;
 *   4. o botão está escondido por CSS esperando botões nativos que não existem;
 *   5. o controle mira sempre a janela principal, então em outras janelas nada
 *      acontece;
 *   6. `minimizeToTray` esconde a janela sem haver bandeja;
 *   7. um `win.on('close')` cancela o fechamento sem alternativa.
 *
 * Não altera nada: só lê e relata, com a correção sugerida em cada achado.
 */

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(process.argv[2] || path.join(__dirname, '..'));

const achados = [];
const notas = [];
const problema = (titulo, detalhe, correcao) => achados.push({ titulo, detalhe, correcao });
const nota = (t) => notas.push(t);

/** Procura arquivos por extensão, ignorando pastas pesadas. */
function varrer(dir, exts, limite = 4000, saida = []) {
  let itens = [];
  try { itens = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return saida; }
  for (const it of itens) {
    if (saida.length >= limite) return saida;
    const p = path.join(dir, it.name);
    if (it.isDirectory()) {
      if (/^(node_modules|\.git|dist|out|target|build\/sidecar|release|releases)$/i.test(it.name)) continue;
      varrer(p, exts, limite, saida);
    } else if (exts.some(e => it.name.toLowerCase().endsWith(e))) {
      saida.push(p);
    }
  }
  return saida;
}

const ler = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; } };
const rel = (p) => path.relative(RAIZ, p) || path.basename(p);

console.log(`\nDiagnóstico do botão fechar — ${RAIZ}\n`);

const arquivosJs = varrer(RAIZ, ['.js', '.mjs', '.cjs', '.ts']);
const arquivosCss = varrer(RAIZ, ['.css']);
const arquivosHtml = varrer(RAIZ, ['.html']);

if (!arquivosJs.length) {
  console.error('Nenhum arquivo JavaScript encontrado. Aponte para a pasta do CÓDIGO-FONTE');
  console.error('(a pasta instalada em Program Files contém apenas o app empacotado em app.asar).');
  console.error('Se só tiver o instalado, extraia com:  npx asar extract "…\\resources\\app.asar" .\\fonte');
  process.exit(1);
}
console.log(`${arquivosJs.length} arquivos JS · ${arquivosCss.length} CSS · ${arquivosHtml.length} HTML\n`);

// ------------------------------------------------------------ 1. contrato IPC

const enviados = new Map();   // canal -> arquivo
const invocados = new Map();
const ouvidos = new Map();
const tratados = new Map();

for (const f of arquivosJs) {
  const src = ler(f);
  for (const m of src.matchAll(/ipcRenderer\.send(?:Sync)?\(\s*['"]([^'"]+)['"]/g)) enviados.set(m[1], f);
  for (const m of src.matchAll(/ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)) invocados.set(m[1], f);
  for (const m of src.matchAll(/ipcMain\.on(?:ce)?\(\s*['"]([^'"]+)['"]/g)) ouvidos.set(m[1], f);
  for (const m of src.matchAll(/ipcMain\.handle(?:Once)?\(\s*['"]([^'"]+)['"]/g)) tratados.set(m[1], f);
}

for (const [canal, f] of enviados) {
  if (!ouvidos.has(canal)) {
    if (tratados.has(canal)) {
      problema(
        `canal "${canal}": o renderer usa send, mas o processo principal só tem handle`,
        `${rel(f)} chama ipcRenderer.send('${canal}') e ${rel(tratados.get(canal))} registra ipcMain.handle('${canal}').\n` +
        '    send e handle NÃO se falam: a mensagem é descartada sem erro nenhum.',
        `troque para ipcRenderer.invoke('${canal}') no preload, ou registre ipcMain.on('${canal}', …) no main`
      );
    } else {
      problema(`canal "${canal}" não tem ouvinte no processo principal`,
        `${rel(f)} envia, mas não há ipcMain.on('${canal}')`,
        `adicione ipcMain.on('${canal}', (e) => { … }) no processo principal`);
    }
  }
}
for (const [canal, f] of invocados) {
  if (!tratados.has(canal)) {
    if (ouvidos.has(canal)) {
      problema(
        `canal "${canal}": o renderer usa invoke, mas o processo principal só tem ipcMain.on`,
        `${rel(f)} chama ipcRenderer.invoke('${canal}') e ${rel(ouvidos.get(canal))} registra ipcMain.on('${canal}').\n` +
        '    invoke espera um handle; com apenas o on, a promessa é REJEITADA e, se ninguém tratar, o clique não faz nada.',
        `registre ipcMain.handle('${canal}', …) — ou use send no preload`
      );
    } else {
      problema(`canal "${canal}" não tem handler`, `${rel(f)} invoca, mas não há ipcMain.handle('${canal}')`,
        `adicione ipcMain.handle('${canal}', …)`);
    }
  }
}

// O canal pode não estar escrito direto no send/invoke (é comum um helper do
// tipo `janela('win:close')`). Então também procuramos, no lado do renderer,
// qualquer texto com cara de canal de fechamento e conferimos se o processo
// principal o registra.
const ladoRenderer = arquivosJs.filter(f => /preload|renderer|bridge|app\.js/i.test(f) || !/main|background/i.test(path.basename(f)));
const candidatos = new Map();
for (const f of ladoRenderer) {
  for (const m of ler(f).matchAll(/['"]([\w-]+[:/][\w-]*(?:close|fechar|quit)[\w-]*)['"]/gi)) candidatos.set(m[1], f);
}
for (const [canal, f] of candidatos) {
  if (enviados.has(canal) || invocados.has(canal)) continue;      // já conferido acima
  if (ouvidos.has(canal) || tratados.has(canal)) continue;        // registrado: tudo bem
  problema(`o canal "${canal}" é usado no renderer mas não existe no processo principal`,
    `aparece em ${rel(f)} (provavelmente através de uma função auxiliar), e não há ipcMain.on nem ipcMain.handle para ele`,
    `registre ipcMain.on('${canal}', (e) => { const w = BrowserWindow.fromWebContents(e.sender); w && w.close(); })`);
}

const canaisJanela = [...enviados.keys(), ...invocados.keys(), ...candidatos.keys()]
  .filter(c => /close|fechar|quit|sair/i.test(c));
if (!canaisJanela.length) {
  nota('nenhum canal de IPC com nome de "fechar" encontrado — se o botão chama window.close() direto, veja o item de frame/decoração');
} else {
  nota('canais de fechamento detectados: ' + canaisJanela.join(', '));
}

// --------------------------------------------- 2 e 3. clique chega ao botão?

const cssTudo = arquivosCss.map(f => ({ f, src: ler(f) }));
const temDrag = cssTudo.some(({ src }) => /-webkit-app-region:\s*drag/.test(src));
const temNoDrag = cssTudo.some(({ src }) => /-webkit-app-region:\s*no-drag/.test(src));
const temPointerEvents = cssTudo.some(({ src }) => /svg[^{]*\{[^}]*pointer-events:\s*none/.test(src));

if (temDrag && !temNoDrag) {
  problema('a barra de título é área de arrastar e NENHUM elemento tem no-drag',
    'com -webkit-app-region: drag, a região inteira vira "puxador" da janela e os cliques não chegam aos botões',
    'acrescente:  .titlebar button { -webkit-app-region: no-drag; }');
}
if (temDrag && !temPointerEvents) {
  problema('ícones SVG dentro dos botões podem estar capturando o clique',
    'sem pointer-events:none, event.target é o <svg>/<path>, e um listener preso ao <button> não dispara',
    'acrescente:  .titlebar button svg, .titlebar button svg * { pointer-events: none; }\n' +
    '    (ou use event.target.closest("button") no listener)');
}

// --------------------------------------- 4. o botão está escondido por CSS?

for (const { f, src } of cssTudo) {
  const re = /\[data-platform\s*=\s*["'](win32|darwin)["']\][^{]*(#btn-close|\.close|#close)[^{]*\{[^}]*display:\s*none/gi;
  let m;
  while ((m = re.exec(src))) {
    problema(`o botão de fechar é escondido por plataforma em ${rel(f)}`,
      `a regra assume que o sistema desenha os botões nativos (${m[1]}). Se o Window Controls Overlay\n` +
      '    não estiver ativo (titleBarOverlay ausente, frame:false puro, Windows antigo), a janela fica SEM nenhum botão de fechar.',
      'esconda só quando os nativos existirem de fato: marque <body data-chrome="wco|mac|custom">\n' +
      '    a partir do processo principal e use [data-chrome="wco"] no CSS');
  }
}

// ------------------------------------ 5. os controles miram a janela certa?

const arquivosMain = arquivosJs.filter(f => /main|background|index/i.test(path.basename(f)) && ler(f).includes('BrowserWindow'));
let viuFromWebContents = false;
for (const f of arquivosMain) {
  const src = ler(f);
  if (/fromWebContents/.test(src)) viuFromWebContents = true;
  for (const m of src.matchAll(/ipcMain\.(?:on|handle)\(\s*['"]([^'"]*(?:close|fechar)[^'"]*)['"]\s*,\s*(?:async\s*)?\(?([^)]*)\)?\s*=>\s*([^\n]*)/gi)) {
    const corpo = m[3] || '';
    if (/\b(win|mainWindow|janela)\b\s*[.?]/.test(corpo) && !/fromWebContents/.test(corpo)) {
      problema(`"${m[1]}" fecha sempre a mesma janela (${rel(f)})`,
        'o handler usa a variável global da janela principal. Em qualquer OUTRA janela (configurações,\n' +
        '    popup, segunda instância), o botão não fecha nada — o sintoma de "não funciona em nenhuma janela".',
        'use a janela de quem pediu:\n' +
        '    const w = BrowserWindow.fromWebContents(e.sender); if (w && !w.isDestroyed()) w.close();');
    }
  }
}
if (arquivosMain.length && !viuFromWebContents) {
  nota('nenhum uso de BrowserWindow.fromWebContents — considere adotá-lo nos controles de janela');
}

// ------------------------------- 6 e 7. o fechamento é cancelado em algum lugar?

for (const f of arquivosMain) {
  const src = ler(f);
  const i = src.search(/\.on\(\s*['"]close['"]/);
  if (i < 0) continue;
  const trecho = src.slice(i, i + 700);
  if (!/preventDefault/.test(trecho)) continue;

  const temGuardaSaida = /quitting|isQuitting|forceQuit|app\.isQuiting/i.test(trecho);
  const temGuardaBandeja = /\btray\b/.test(trecho);
  if (!temGuardaSaida) {
    problema(`o evento 'close' cancela o fechamento sem uma saída (${rel(f)})`,
      'há e.preventDefault() no close sem checar uma variável do tipo `quitting` — com isso a janela\n' +
      '    nunca fecha, nem pelo X, nem pelo menu, nem pelo Alt+F4.',
      "guarde um sinalizador:  app.on('before-quit', () => { quitting = true; })  e teste-o antes do preventDefault()");
  }
  if (!temGuardaBandeja && /hide\(\)/.test(trecho)) {
    problema(`o close esconde a janela sem confirmar que existe bandeja (${rel(f)})`,
      'se a bandeja não pôde ser criada (Linux sem suporte, sessão remota, ícone ausente), a janela some\n' +
      '    e o aplicativo fica inalcançável — o usuário lê isso como "o X quebrou".',
      'condicione:  if (!quitting && settings.minimizeToTray && tray) { e.preventDefault(); win.hide(); }');
  }
}

// ------------------------------------------------ 8. modais: X e Cancelar

for (const f of arquivosHtml) {
  const src = ler(f);
  const dialogos = Array.from(src.matchAll(/<dialog[^>]*id=["']([^"']+)["']/g)).map(m => m[1]);
  for (const id of dialogos) {
    const ini = src.indexOf(`id="${id}"`);
    const fim = src.indexOf('</dialog>', ini);
    const bloco = src.slice(ini, fim > 0 ? fim : ini + 4000);
    const temFechar = new RegExp(`data-close=["']${id}["']`).test(bloco) ||
      /onclick=|\.close\(/.test(bloco) ||
      /<form[^>]*method=["']dialog["']/.test(bloco);
    if (!temFechar) {
      problema(`o modal "${id}" não tem caminho de fechamento (${rel(f)})`,
        'não há botão com data-close, nem <form method="dialog">, nem chamada a close()',
        `garanta um X com data-close="${id}" e trate o clique por delegação em document`);
    }
  }
}

// ------------------------------------------------------------------ relatório

if (!achados.length) {
  console.log('Nenhum dos problemas conhecidos foi encontrado.\n');
  console.log('Se o botão ainda não responde, rode o aplicativo e abra o DevTools');
  console.log('(Ctrl+Shift+I; se estiver desativado, inicie com --remote-debugging-port=9222)');
  console.log('e cole no console:\n');
  console.log("  const b = document.querySelector('#btn-close');");
  console.log("  console.log('existe:', !!b, '| visível:', b && getComputedStyle(b).display,");
  console.log("              '| região:', b && getComputedStyle(b).webkitAppRegion,");
  console.log("              '| ponte:', Object.keys(window.dh || {}).filter(k => /win/i.test(k)));");
  console.log("  b && b.addEventListener('click', () => console.log('CLIQUE CHEGOU'), true);\n");
  console.log('  · "existe: false"            → o HTML mudou de id');
  console.log('  · "visível: none"            → CSS escondeu (item 4 acima)');
  console.log('  · "região: drag"             → a barra engole o clique (item 2)');
  console.log('  · CLIQUE CHEGOU mas nada acontece → o problema está no IPC (item 1)');
  console.log('  · ponte vazia                → o preload não carregou (veja o console do processo principal)\n');
} else {
  console.log(`${achados.length} possível(is) causa(s):\n`);
  achados.forEach((a, i) => {
    console.log(`${i + 1}. ${a.titulo}`);
    console.log(`    ${a.detalhe}`);
    console.log(`    → ${a.correcao}\n`);
  });
}

if (notas.length) {
  console.log('Observações:');
  for (const n of notas) console.log('  · ' + n);
  console.log('');
}

process.exit(achados.length ? 1 : 0);
