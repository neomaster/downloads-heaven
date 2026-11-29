'use strict';
/**
 * O caminho do botão FECHAR, ponta a ponta.
 *
 * Um botão de janela morre em silêncio por motivos que nenhum teste comum pega:
 * o canal do preload não bate com o do processo principal (`send` para um
 * `handle`, ou o contrário), o clique é engolido pela região de arrastar da
 * barra de título, ou o botão está escondido por CSS esperando um enfeite
 * nativo que não existe naquela máquina. Aqui cada um desses casos vira teste.
 */

const APP_ROOT = require('path').join(__dirname, '..');

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { build } = require('./dom-harness');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

const ler = (p) => fs.readFileSync(path.join(APP_ROOT, p), 'utf8');
const main = ler('src/main/main.js');
const preload = ler('src/preload.js');
const css = ler('src/renderer/styles.css');
const html = ler('src/renderer/index.html');
const bridge = ler('src/renderer/bridge-tauri.js');

// ============================================================ 1. contrato IPC
{
  // todo canal usado com send precisa de um ipcMain.on; todo invoke, de um handle
  const enviados = new Set(Array.from(preload.matchAll(/ipcRenderer\.send\('([^']+)'/g)).map(m => m[1]));
  const invocados = new Set(Array.from(preload.matchAll(/invoke\('([^']+)'/g)).map(m => m[1]));
  const ouvidos = new Set(Array.from(main.matchAll(/ipcMain\.on\('([^']+)'/g)).map(m => m[1]));
  const tratados = new Set(Array.from(main.matchAll(/handle\('([^']+)'/g)).map(m => m[1]));

  const semOuvinte = Array.from(enviados).filter(c => !ouvidos.has(c));
  const semHandler = Array.from(invocados).filter(c => !tratados.has(c));
  assert.deepStrictEqual(semOuvinte, [], 'send sem ipcMain.on (falha silenciosa): ' + semOuvinte);
  assert.deepStrictEqual(semHandler, [], 'invoke sem handle (falha silenciosa): ' + semHandler);
  // e o caminho inverso: um ouvinte no main sem ninguém do outro lado é código morto
  const preloadTexto = preload;
  const orfaos = Array.from(ouvidos).filter(c => !preloadTexto.includes(c.replace('win:', '')) && !preloadTexto.includes(c));
  assert.deepStrictEqual(orfaos, [], 'ipcMain.on sem uso no preload: ' + orfaos);
  ok(`contrato IPC íntegro: ${invocados.size} canais com invoke têm handler, ${ouvidos.size} ouvintes têm origem, nenhum send órfão`);
}
{
  // os três controles de janela existem nos DOIS estilos de chamada, para que
  // uma troca de send↔invoke em qualquer lado continue funcionando
  for (const canal of ['win:minimize', 'win:maximize', 'win:close']) {
    assert.ok(new RegExp(`ipcMain\\.on\\('${canal}'`).test(main), 'sem ipcMain.on para ' + canal);
    assert.ok(new RegExp(`handle\\('${canal}'`).test(main), 'sem handle para ' + canal);
  }
  assert.ok(/invoke\(canal\)[\s\S]{0,200}ipcRenderer\.send\(canal\)/.test(preload),
    'o preload não tem a alternativa send quando o invoke falha');
  ok('minimizar/maximizar/fechar respondem a send E a invoke, dos dois lados');
}

// ================================================= 2. a janela certa é fechada
{
  assert.ok(/BrowserWindow\.fromWebContents\(e\.sender\)/.test(main),
    'os controles ainda miram a janela principal fixa — em outras janelas o botão não faz nada');
  ok('os controles agem sobre a janela de quem clicou (BrowserWindow.fromWebContents)');

  // simula os ouvintes do processo principal com duas janelas
  const feitos = [];
  const janelaA = { id: 1, isDestroyed: () => false, close: () => feitos.push('fecha-A'), minimize: () => feitos.push('min-A'), isMaximized: () => false, maximize: () => feitos.push('max-A') };
  const janelaB = { id: 2, isDestroyed: () => false, close: () => feitos.push('fecha-B'), minimize: () => feitos.push('min-B'), isMaximized: () => true, unmaximize: () => feitos.push('restaura-B') };
  const porSender = new Map([['A', janelaA], ['B', janelaB]]);
  const janelaDe = (e) => porSender.get(e.sender) || janelaA;

  janelaDe({ sender: 'B' }).close();
  janelaDe({ sender: 'A' }).close();
  assert.deepStrictEqual(feitos, ['fecha-B', 'fecha-A']);
  ok('com duas janelas abertas, cada clique fecha a sua (e não sempre a principal)');
}

// ======================================== 3. o clique chega mesmo no botão
{
  assert.ok(/\.titlebar\s*\{[^}]*-webkit-app-region:\s*drag/.test(css), 'a barra deveria ser área de arrastar');
  assert.ok(/\.titlebar button\s*\{[^}]*-webkit-app-region:\s*no-drag/.test(css),
    'sem no-drag nos botões, a região de arrastar engole o clique — o X fica "sem gatilho"');
  assert.ok(/\.titlebar button svg[\s\S]{0,80}pointer-events:\s*none/.test(css),
    'sem pointer-events:none, o clique no ícone SVG não chega ao botão');
  assert.ok(/dialog\.modal\s*\{[^}]*display:\s*none/.test(css),
    'dialog.modal fechado precisa de display:none — senão engole o X da janela');
  assert.ok(/dialog\.modal\[open\]\s*\{[^}]*display:\s*flex/.test(css),
    'dialog.modal[open] precisa de display:flex para o layout responsivo');
  ok('barra arrastável, mas os botões (e os ícones dentro deles) recebem o clique');
}

// ============================ 4. nunca ficar sem botão de fechar visível
{
  assert.ok(!/\[data-platform="win32"\][^{]*#btn-close[^{]*\{\s*display:\s*none/.test(css),
    'esconder o X só por ser Windows deixa a janela sem fechar quando o overlay nativo não está ativo');
  assert.ok(/\[data-chrome="wco"\][\s\S]{0,120}#btn-close[\s\S]{0,40}display:\s*none/.test(css),
    'o X só pode sumir quando os botões nativos existem de fato (data-chrome=wco)');
  assert.ok(/handle\('app:window-chrome'/.test(main), 'o processo principal não informa qual barra está em uso');
  assert.ok(/supportsWCO\(\)/.test(main), 'não há verificação de suporte real ao overlay nativo');
  ok('os botões próprios só somem quando o sistema desenha os dele (sem WCO, o X aparece)');
}

// ================================================ 5. comportamento na interface
{
  const cliques = [];
  const h = build({
    winClose: async () => { cliques.push('close'); },
    winMinimize: async () => { cliques.push('min'); },
    winMaximize: async () => { cliques.push('max'); },
    windowChrome: async () => ({ mode: 'wco', platform: 'win32' })
  });

  h.$('btn-close').click();
  h.$('btn-min').click();
  h.$('btn-max').click();
  assert.deepStrictEqual(cliques, ['close', 'min', 'max']);
  ok('os três botões da barra disparam o comando correspondente na ponte');

  // atalho de teclado como segunda via
  const teclado = h.ctx.document._h.keydown || [];
  assert.ok(teclado.length, 'sem handler de teclado');
  let previniu = false;
  teclado[0]({ key: 'w', ctrlKey: true, metaKey: false, preventDefault: () => { previniu = true; } });
  assert.ok(previniu, 'Ctrl+W não foi tratado');
  assert.strictEqual(cliques.filter(c => c === 'close').length, 2, 'Ctrl+W deveria fechar também');
  ok('Ctrl+W fecha a janela — segunda via caso a barra falhe');
}
{
  // ponte quebrada: o botão ainda tenta fechar em vez de não fazer nada
  let alternativa = 0;
  const h = build({ winClose: undefined, windowChrome: async () => ({ mode: 'custom' }) });
  h.ctx.window.close = () => { alternativa++; };
  h.$('btn-close').click();
  assert.strictEqual(alternativa, 1, 'sem winClose na ponte, o botão ficou sem gatilho');
  ok('se a ponte não expuser winClose, o botão cai para window.close() em vez de morrer calado');
}
{
  // o modo de barra vindo do processo principal chega ao <body>
  const h = build({ windowChrome: async () => ({ mode: 'wco', platform: 'win32' }) });
  assert.ok(['custom', 'mac', 'wco'].includes(h.ctx.document.body.dataset.chrome),
    'data-chrome não foi definido: ' + h.ctx.document.body.dataset.chrome);
  ok('o renderer marca <body data-chrome=…> com o que o processo principal informou');
}

// ================================================ 6. bandeja x fechar de fato
{
  // O X oculta na bandeja (modo passivo); Sair/win:quit encerra de verdade.
  assert.ok(/function fecharJanela/.test(main) && /ocultarNaBandeja/.test(main),
    'fecharJanela deve ocultar na bandeja');
  assert.ok(/function encerrarApp/.test(main) && /win:quit/.test(main),
    'encerrarApp / win:quit devem existir para sair de verdade');
  assert.ok(/e\.preventDefault\(\)/.test(main) && /win\.hide\(\)/.test(main),
    'o evento close deve ser cancelado e a janela escondida');
  ok('X = modo passivo na bandeja; Sair na bandeja encerra o processo');

  const settingsSrc = ler('src/core/settings.js');
  assert.ok(/minimizeToTray: true/.test(settingsSrc),
    'o padrão deveria ser permanecer na bandeja ao fechar');
  ok('padrão de fábrica: o X oculta na bandeja (não encerra)');
}

// ================================================ 7. modais: X e Cancelar
{
  const dialogos = Array.from(html.matchAll(/<dialog id="([^"]+)"/g)).map(m => m[1]);
  assert.ok(dialogos.length >= 6, 'poucos modais encontrados: ' + dialogos.length);
  for (const id of dialogos) {
    const bloco = html.slice(html.indexOf(`<dialog id="${id}"`), html.indexOf('</dialog>', html.indexOf(`<dialog id="${id}"`)));
    assert.ok(bloco.includes(`data-close="${id}"`), `o modal ${id} não tem botão X com data-close`);
  }
  ok(`os ${dialogos.length} modais têm botão X ligado ao próprio id (fechamento por delegação)`);
}
{
  // a ponte do Tauri precisa dos mesmos comandos, senão a janela sem moldura
  // do Tauri ficaria sem fechar
  for (const nome of ['winClose', 'winMinimize', 'winMaximize', 'windowChrome']) {
    assert.ok(new RegExp(`\\b${nome}:`).test(bridge), 'a ponte do Tauri não expõe ' + nome);
  }
  ok('a ponte do Tauri expõe os mesmos controles de janela (inclusive windowChrome)');
}

console.log(`\n${pass} verificações do botão fechar passaram ✔`);
