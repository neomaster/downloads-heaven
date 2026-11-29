'use strict';

/**
 * Diagnóstico do ambiente (`npm run doctor`).
 *
 * Diz o que já está pronto e o que falta para cada forma de rodar/empacotar o
 * Downloads Heaven, com o comando exato para resolver cada pendência.
 */

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const OK = '  ✔ ';
const NO = '  ✘ ';
const WARN = '  ! ';

const existe = (p) => { try { return fs.existsSync(p); } catch (_) { return false; } };
function temComando(cmd) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  return r.status === 0 && String(r.stdout).trim().length > 0;
}
function versao(cmd, args = ['--version']) {
  try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim().split('\n')[0]; }
  catch (_) { return null; }
}
function temPkgConfig(nome) {
  return spawnSync('pkg-config', ['--exists', nome]).status === 0;
}

const pendencias = [];
function checar(condicao, textoOk, textoFalta, dica) {
  if (condicao) { console.log(OK + textoOk); return true; }
  console.log(NO + textoFalta);
  if (dica) pendencias.push(dica);
  return false;
}

console.log('\nDownloads Heaven — diagnóstico do ambiente\n');
console.log(`Sistema: ${os.type()} ${os.release()} (${process.arch})`);
console.log(`Node:    ${process.version}\n`);

// ---------------------------------------------------------------- básico
console.log('Base');
const major = Number(process.version.slice(1).split('.')[0]);
checar(major >= 18, `Node ${process.version} (mínimo 18)`, `Node ${process.version} é antigo — use 18 ou mais`, 'Instale o Node 20 LTS ou superior');
checar(existe(path.join(ROOT, 'node_modules')), 'dependências instaladas', 'dependências ausentes', 'npm ci');
checar(existe(path.join(ROOT, 'build', 'icon.png')), 'ícones gerados em build/', 'ícones ausentes', 'node build/make-icons.js');

// ---------------------------------------------------------------- Electron
console.log('\nAplicativo Electron  (npm start / npm run dist)');
const electronDist = path.join(ROOT, 'node_modules', 'electron', 'dist');
checar(existe(path.join(ROOT, 'node_modules', 'electron')), 'pacote electron presente', 'electron não instalado', 'npm i -D electron');
checar(existe(electronDist), 'binário do Electron baixado', 'binário do Electron ausente (o postinstall não conseguiu baixar)',
  'node node_modules/electron/install.js   (precisa de acesso a github.com)');
checar(existe(path.join(ROOT, 'node_modules', 'electron-builder')), 'electron-builder presente', 'electron-builder ausente', 'npm i -D electron-builder');

// ---------------------------------------------------------------- Tauri
console.log('\nAplicativo Tauri  (npm run tauri:build)');
const temCargo = temComando('cargo');
checar(temCargo, `Rust: ${versao('cargo') || 'presente'}`, 'Rust/cargo ausente', 'https://rustup.rs');
checar(existe(path.join(ROOT, 'node_modules', '@tauri-apps', 'cli')), 'CLI do Tauri presente', 'CLI do Tauri ausente', 'npm i -D @tauri-apps/cli');
checar(existe(path.join(ROOT, 'node_modules', 'esbuild')) && existe(path.join(ROOT, 'node_modules', 'postject')),
  'esbuild + postject (construção do núcleo)', 'esbuild/postject ausentes', 'npm i -D esbuild postject');

if (process.platform === 'linux') {
  const libs = ['webkit2gtk-4.1', 'javascriptcoregtk-4.1', 'gtk+-3.0', 'libsoup-3.0'];
  const faltando = temComando('pkg-config') ? libs.filter(l => !temPkgConfig(l)) : libs;
  checar(faltando.length === 0, 'bibliotecas de sistema do Tauri (WebKitGTK, GTK3, libsoup)',
    'faltam bibliotecas: ' + faltando.join(', '),
    'sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev libayatana-appindicator3-dev patchelf');
}

const triple = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') +
  (process.platform === 'win32' ? '-pc-windows-msvc' : process.platform === 'darwin' ? '-apple-darwin' : '-unknown-linux-gnu');
const sidecar = path.join(ROOT, 'src-tauri', 'binaries', `dh-core-${triple}${process.platform === 'win32' ? '.exe' : ''}`);
if (existe(sidecar)) {
  console.log(OK + `núcleo compilado: binaries/dh-core-${triple} (${(fs.statSync(sidecar).size / 1048576).toFixed(1)} MB)`);
} else {
  console.log(WARN + 'núcleo ainda não compilado (é gerado automaticamente pelo build)');
}

// -------------------------------------------------------------- artefatos
console.log('\nArtefatos já construídos');
const saidas = [
  ['dist', 'instaladores do Electron'],
  [path.join('src-tauri', 'target', 'release', 'bundle'), 'pacotes do Tauri']
];
let algum = false;
for (const [rel, rotulo] of saidas) {
  const dir = path.join(ROOT, rel);
  if (!existe(dir)) continue;
  const encontrados = [];
  const varrer = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) varrer(p);
      else if (/\.(deb|AppImage|exe|dmg|rpm|zip|msi)$/i.test(n)) encontrados.push(p);
    }
  };
  varrer(dir);
  for (const p of encontrados) {
    algum = true;
    console.log(OK + `${rotulo}: ${path.relative(ROOT, p)} (${(fs.statSync(p).size / 1048576).toFixed(0)} MB)`);
  }
}
if (!algum) console.log(WARN + 'nenhum instalador construído ainda');

// ------------------------------------------------------------------ resumo
console.log('\nResumo');
if (!pendencias.length) {
  console.log('  Tudo pronto. Comandos disponíveis:');
} else {
  console.log('  Para completar o ambiente:');
  for (const p of pendencias) console.log('    · ' + p);
  console.log('\n  Comandos disponíveis:');
}
console.log('    npm test              verificação completa (núcleo, sidecar, interface)');
console.log('    npm start             abre o app em Electron');
console.log('    npm run dist          instalador Electron da plataforma atual');
console.log('    npm run tauri:build   instalador Tauri (mais leve; usa o WebView do sistema)');
console.log('');
