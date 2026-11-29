'use strict';
/**
 * Conferência estática da fiação: extensões (manifesto x APIs usadas x CSP),
 * paridade entre preload (Electron) e bridge (Tauri), e cobertura dos métodos
 * no sidecar RPC. Pega quebras que só apareceriam em tempo de execução.
 */

const APP_ROOT = require('path').join(__dirname, '..');

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = APP_ROOT;
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// ------------------------------------------------------------- extensões

const mChrome = JSON.parse(read('integrations/chrome/manifest.json'));
const mFox = JSON.parse(read('integrations/firefox/manifest.json'));
const bg = read('integrations/chrome/background.js');

assert.strictEqual(mChrome.manifest_version, 3);
assert.strictEqual(mFox.manifest_version, 2);
assert.ok(mChrome.background.service_worker, 'MV3 precisa de service_worker');
assert.ok(Array.isArray(mFox.background.scripts), 'MV2 precisa de background.scripts');
ok('manifestos válidos: Chrome/Edge/Opera em MV3 (service worker) e Firefox em MV2');

// APIs realmente usadas no background precisam estar declaradas
const USED = {
  contextMenus: /B\.contextMenus\./,
  notifications: /B\.notifications\./,
  downloads: /B\.downloads\b/,
  cookies: /B\.cookies\./,
  storage: /B\.storage\./,
  tabs: /B\.tabs\./,
  webRequest: /B\.webRequest\./,
  scripting: /B\.scripting\b/
};
for (const [perm, re] of Object.entries(USED)) {
  assert.ok(re.test(bg), 'background.js não usa ' + perm + '?');
  assert.ok(mChrome.permissions.includes(perm), 'Chrome sem permissão ' + perm);
  if (perm !== 'scripting') assert.ok(mFox.permissions.includes(perm), 'Firefox sem permissão ' + perm);
}
ok('as 8 APIs usadas no background estão declaradas (scripting só no MV3, como manda o Firefox)');

for (const host of ['http://127.0.0.1/*', 'http://*/*', 'https://*/*']) {
  assert.ok(mChrome.host_permissions.includes(host), 'Chrome sem host ' + host);
  assert.ok(mFox.permissions.includes(host), 'Firefox sem host ' + host);
}
ok('permissões de host cobrem o app local (127.0.0.1) e as páginas observadas');

// a porta combinada entre app e extensão
const { DEFAULT_PORT } = require(path.join(ROOT, 'src/main/integration-server'));
const portInBg = /port:\s*(\d+)/.exec(bg);
assert.strictEqual(Number(portInBg[1]), DEFAULT_PORT);
assert.ok(read('integrations/chrome/options.js').includes(String(DEFAULT_PORT)));
ok(`porta padrão ${DEFAULT_PORT} igual no app, no background e nas opções da extensão`);

// CSP das extensões proíbe eval/new Function e script embutido
const semComentarios = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
for (const f of ['chrome/background.js', 'chrome/popup.js', 'chrome/options.js', 'firefox/background.js']) {
  const src = semComentarios(read('integrations/' + f));
  assert.ok(!/\bnew Function\b|\beval\(/.test(src), f + ' usa eval/new Function (proibido pela CSP)');
}
for (const f of ['chrome/popup.html', 'chrome/options.html']) {
  const src = read('integrations/' + f);
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(src), f + ' tem script embutido (proibido pela CSP)');
  assert.ok(!/\son\w+=/i.test(src), f + ' tem manipulador inline (onclick=…)');
}
ok('nenhuma extensão usa eval, new Function, script embutido ou onclick inline');

// os arquivos compartilhados são idênticos entre os dois navegadores
for (const f of ['background.js', 'popup.js', 'popup.html', 'options.js', 'options.html']) {
  assert.strictEqual(read('integrations/chrome/' + f), read('integrations/firefox/' + f), f + ' divergiu entre chrome/ e firefox/');
}
ok('background, popup e opções são o mesmo código nos dois navegadores (um só a manter)');

// o popup só fala com o background por mensagens declaradas
const popup = read('integrations/chrome/popup.js');
for (const cmd of ['status', 'media', 'download', 'download-all', 'grab', 'push-media', 'set-cfg']) {
  assert.ok(popup.includes(`'${cmd}'`) || popup.includes(`cmd: '${cmd}'`), 'popup não usa ' + cmd);
  assert.ok(bg.includes(`case '${cmd}':`), 'background não trata ' + cmd);
}
ok('os 7 comandos do popup têm tratamento correspondente no background');

// as rotas chamadas pela extensão existem no servidor do app
const server = read('src/main/integration-server.js');
for (const route of ['/add', '/add-batch', '/grab', '/media', '/ping']) {
  assert.ok(bg.includes(`'${route}'`), 'extensão não chama ' + route);
  assert.ok(server.includes(`'${route}'`), 'servidor não implementa ' + route);
}
ok('as 5 rotas usadas pela extensão existem no servidor de integração');

// ------------------------------------------- paridade preload x bridge x RPC

const preload = read('src/preload.js');
const bridge = read('src/renderer/bridge-tauri.js');
const app = read('src/renderer/app.js');
const rpc = read('src/core/server.js');

// pega tanto "nome: valor" quanto a forma abreviada "nome," do objeto exposto
const keysOf = (src) => new Set([
  ...Array.from(src.matchAll(/^\s{2,4}([a-zA-Z][\w]*)\s*:/gm)).map(m => m[1]),
  ...Array.from(src.matchAll(/^\s{2,4}([a-zA-Z][\w]*),\s*$/gm)).map(m => m[1])
]);
const pk = keysOf(preload);
const bk = keysOf(bridge);

const usadas = new Set(Array.from(app.matchAll(/window\.dh\.(\w+)/g)).map(m => m[1]));
const faltamPreload = Array.from(usadas).filter(k => !pk.has(k) && k !== 'platform');
const faltamBridge = Array.from(usadas).filter(k => !bk.has(k) && k !== 'platform');
assert.deepStrictEqual(faltamPreload, [], 'preload não expõe: ' + faltamPreload);
assert.deepStrictEqual(faltamBridge, [], 'bridge do Tauri não expõe: ' + faltamBridge);
ok(`as ${usadas.size} funções window.dh usadas pela interface existem no preload (Electron) e na ponte (Tauri)`);

const soPreload = Array.from(pk).filter(k => !bk.has(k));
const soBridge = Array.from(bk).filter(k => !pk.has(k) && k !== 'platform');
assert.deepStrictEqual(soPreload, [], 'existem no Electron mas faltam no Tauri: ' + soPreload);
assert.deepStrictEqual(soBridge, [], 'existem no Tauri mas faltam no Electron: ' + soBridge);
ok('preload e ponte do Tauri expõem exatamente a mesma API — o renderer roda igual nos dois hosts');

// todo método chamado pela ponte precisa existir no sidecar
const chamados = new Set(Array.from(bridge.matchAll(/call\('([\w.]+)'/g)).map(m => m[1]));
const semImpl = Array.from(chamados).filter(m => !new RegExp(`'${m.replace('.', '\\.')}'\\s*:`).test(rpc));
assert.deepStrictEqual(semImpl, [], 'o sidecar não implementa: ' + semImpl);
ok(`os ${chamados.size} métodos JSON-RPC chamados pela ponte estão implementados no sidecar`);

// os novos handlers existem também no processo principal do Electron
const main = read('src/main/main.js');
for (const ch of ['links:sniff', 'links:classify', 'links:parse', 'links:probe', 'transfers:add-many',
                  'integration:media', 'integration:clear-media', 'integration:set-token',
                  'dialog:pick-torrents']) {
  assert.ok(main.includes(`'${ch}'`), 'main.js sem o handler ' + ch);
  assert.ok(preload.includes(`'${ch}'`) || preload.includes('pickTorrents'), 'preload sem a ponte para ' + ch);
}
assert.ok(preload.includes('getPathForFile'), 'preload sem getPathForFile (drag-drop de .torrent)');
assert.ok(preload.includes('webUtils'), 'preload não usa webUtils para path de File');
assert.ok(app.includes('getPathForFile') || app.includes('pathFromDroppedFile'), 'app.js sem resolução de path no drop');
assert.ok(app.includes('TORRENT_FILE_RE') || app.includes('enqueueTorrentPaths'), 'app.js sem detecção de .torrent no drop');
assert.ok(app.includes('pickTorrents') || app.includes('pickTorrentFiles'), 'app.js sem Abrir .torrent');
assert.ok(app.includes('TRANSFER_CLICK') || app.includes('handleDroppedFiles'), 'app.js sem wiring unificado de transferências');
assert.ok(!/addEventListener\('click'[\s\S]*addEventListener\('click'[\s\S]*#btn-download/.test(app) || app.includes('TRANSFER_CLICK'),
  'wiring de Novo Download deve ser único (mapa TRANSFER_CLICK)');
ok('canais IPC + drop de .torrent + pickTorrents/getPathForFile estão ligados');

// eventos do app para a interface — hoje emitidos pela camada de casos de uso
const usecases = read('src/core/usecases.js');
for (const ev of ['links:found', 'media:found', 'clipboard:link']) {
  assert.ok(usecases.includes(`'${ev}'`), 'os casos de uso não emitem ' + ev);
  assert.ok(preload.includes(`'${ev}'`), 'preload não escuta ' + ev);
  assert.ok(bridge.includes(`'${ev}'`), 'ponte do Tauri não escuta ' + ev);
}
// e os dois hosts injetam um emissor para eles
assert.ok(/emit:\s*toWindow/.test(main), 'main.js não injeta o emissor de eventos');
assert.ok(/emit,/.test(rpc), 'o sidecar não injeta o emissor de eventos');
ok('eventos links:found, media:found e clipboard:link saem dos casos de uso e chegam aos dois hosts');

// ordem dos scripts no HTML (a ponte precisa vir antes do app)
const htmlSrc = read('src/renderer/index.html');
const iBridge = htmlSrc.indexOf('bridge-tauri.js');
const iI18n = htmlSrc.indexOf('i18n.js');
const iApp = htmlSrc.indexOf('app.js');
assert.ok(iBridge > 0 && iBridge < iI18n && iI18n < iApp, 'ordem dos <script> errada');
assert.ok(htmlSrc.includes('dl-pick-torrent'), 'HTML sem botão Abrir .torrent');
assert.ok(/btn-download[\s\S]*btn-upload/.test(htmlSrc), 'toolbar sem Novo Download / Novo Upload');
ok('index.html carrega bridge-tauri.js → i18n.js → app.js, nessa ordem');

// toda chave de tradução usada no HTML existe nos três idiomas
const i18n = read('src/renderer/i18n.js');
const langBlocks = {};
for (const lang of ['pt', 'en', 'es']) {
  const m = new RegExp(`\\n  ${lang}: \\{([\\s\\S]*?)\\n  \\}`).exec(i18n);
  assert.ok(m, 'bloco de idioma ' + lang + ' não encontrado');
  langBlocks[lang] = new Set(Array.from(m[1].matchAll(/'([\w.]+)':/g)).map(x => x[1]));
}
const usadasHtml = new Set(Array.from(htmlSrc.matchAll(/data-i18n(?:-ph)?="([\w.]+)"/g)).map(m => m[1]));
const usadasJs = new Set(Array.from(app.matchAll(/i18n\.t\('([\w.]+)'\)/g)).map(m => m[1]));
for (const key of new Set([...usadasHtml, ...usadasJs])) {
  for (const lang of ['pt', 'en', 'es']) {
    assert.ok(langBlocks[lang].has(key), `chave "${key}" ausente no idioma ${lang}`);
  }
}
assert.strictEqual(langBlocks.pt.size, langBlocks.en.size);
assert.strictEqual(langBlocks.pt.size, langBlocks.es.size);
ok(`as ${usadasHtml.size + usadasJs.size} chaves de tradução usadas existem em PT/EN/ES (${langBlocks.pt.size} por idioma)`);

// o token da integração é tratado como segredo em repouso
const crypt = read('src/main/crypt.js');
assert.ok(/'integrationToken'/.test(crypt), 'integrationToken não está na lista de chaves sensíveis');
ok('integrationToken entra na lista de segredos cifrados em repouso');

console.log(`\n${pass} verificações de fiação passaram ✔`);
