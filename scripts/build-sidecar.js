'use strict';

/**
 * Gera o binário do núcleo (sidecar do Tauri):
 *
 *   src-tauri/binaries/dh-core-<target-triple>[.exe]
 *
 * Duas etapas, ambas offline (sem baixar runtimes de terceiros):
 *
 *   1. **esbuild** empacota `src/core/server.js` e tudo que ele importa num
 *      único CommonJS. Módulos com binário nativo ou que leem arquivos em
 *      tempo de execução ficam de fora (`external`) e são copiados para uma
 *      pasta `node_modules` ao lado do executável.
 *   2. **SEA** (Single Executable Application, nativo do Node ≥ 20) injeta esse
 *      pacote numa cópia do próprio `node` desta máquina, usando o postject.
 *
 * Assim o usuário final não precisa ter Node instalado, e a construção não
 * depende de baixar binários prontos (como o `pkg` faria).
 *
 * Uso:  node scripts/build-sidecar.js [--bundle-only]
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'src-tauri', 'binaries');
const WORK = path.join(ROOT, 'build', 'sidecar');

// Pacotes com binário nativo: não entram no pacote único. São copiados para
// uma pasta node_modules ao lado do executável e carregados em tempo de
// execução (ver o plugin `externosEmTempoDeExecucao`).
const EXTERNAL = ['ssh2', 'cpu-features', 'node-datachannel', 'utp-native', 'bufferutil', 'utf-8-validate'];

// Substituições de pacotes incompatíveis com o empacotamento (ver shims/).
const SHIMS = { 'webrtc-polyfill': path.join(__dirname, 'shims', 'webrtc-polyfill.js') };

function rustTriple() {
  const a = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'win32') return `${a}-pc-windows-msvc`;
  if (process.platform === 'darwin') return `${a}-apple-darwin`;
  return `${a}-unknown-linux-gnu`;
}

function run(cmd, args, opts) {
  return execFileSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
}

/**
 * Dentro de um executável único, o `require` do script principal só enxerga os
 * módulos embutidos do Node. Este plugin troca cada dependência nativa por um
 * pequeno módulo que a carrega em tempo de execução, a partir da pasta
 * node_modules que fica ao lado do binário.
 */
const externosEmTempoDeExecucao = {
  name: 'externos-em-tempo-de-execucao',
  setup(build) {
    const filtro = new RegExp('^(' + EXTERNAL.join('|') + ')(/.*)?$');
    build.onResolve({ filter: filtro }, (args) => ({ path: args.path, namespace: 'externo' }));
    build.onLoad({ filter: /.*/, namespace: 'externo' }, (args) => ({
      contents:
        "const { createRequire } = require('node:module');\n" +
        "module.exports = createRequire(process.execPath)(" + JSON.stringify(args.path) + ');\n',
      loader: 'js'
    }));
  }
};

/** Aplica os substitutos (shims) de pacotes incompatíveis. */
const substituicoes = {
  name: 'substituicoes',
  setup(build) {
    const nomes = Object.keys(SHIMS);
    if (!nomes.length) return;
    const filtro = new RegExp('^(' + nomes.join('|') + ')$');
    build.onResolve({ filter: filtro }, (args) => ({ path: SHIMS[args.path] }));
  }
};

async function bundle() {
  fs.mkdirSync(WORK, { recursive: true });
  const out = path.join(WORK, 'core.cjs');
  const esbuild = require('esbuild');
  const r = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/core/server.js')],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    plugins: [substituicoes, externosEmTempoDeExecucao],
    loader: { '.node': 'file' },
    logLevel: 'warning'
  });
  if (r.errors && r.errors.length) throw new Error(r.errors.map(e => e.text).join('\n'));
  const kb = (fs.statSync(out).size / 1024).toFixed(0);
  console.log(`pacote único: ${path.relative(ROOT, out)} (${kb} KB)`);
  return out;
}

/** Copia os módulos externos (e as dependências deles) para junto do binário. */
function copyExternals(destRoot) {
  const dest = path.join(destRoot, 'node_modules');
  const copied = [];
  const copyPkg = (name, seen = new Set()) => {
    if (seen.has(name)) return;
    seen.add(name);
    const from = path.join(ROOT, 'node_modules', name);
    if (!fs.existsSync(from)) return;
    fs.cpSync(from, path.join(dest, name), { recursive: true, dereference: true });
    copied.push(name);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8'));
      for (const dep of Object.keys(pkg.dependencies || {})) copyPkg(dep, seen);
    } catch (_) { /* sem package.json legível */ }
  };
  for (const m of EXTERNAL) copyPkg(m);
  if (copied.length) console.log('módulos externos ao lado do binário:', copied.join(', '));
  return copied;
}

function sea(bundlePath, outFile) {
  const cfg = path.join(WORK, 'sea-config.json');
  const blob = path.join(WORK, 'core.blob');
  fs.writeFileSync(cfg, JSON.stringify({
    main: bundlePath,
    output: blob,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false
  }, null, 2));

  run(process.execPath, ['--experimental-sea-config', cfg]);

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.copyFileSync(process.execPath, outFile);
  fs.chmodSync(outFile, 0o755);

  const postject = require.resolve('postject/dist/cli.js');
  const args = [postject, outFile, 'NODE_SEA_BLOB', blob,
    '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'];
  if (process.platform === 'darwin') args.push('--macho-segment-name', 'NODE_SEA');
  run(process.execPath, args);
}

async function main() {
  const bundleOnly = process.argv.includes('--bundle-only');
  const triple = rustTriple();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const outFile = path.join(OUT_DIR, `dh-core-${triple}${ext}`);

  console.log('Construindo o sidecar para', triple);
  const bundlePath = await bundle();
  if (bundleOnly) return;

  copyExternals(OUT_DIR);
  sea(bundlePath, outFile);

  const mb = (fs.statSync(outFile).size / 1048576).toFixed(1);
  console.log(`\nSidecar pronto: ${path.relative(ROOT, outFile)} (${mb} MB)`);
}

main().catch((err) => {
  console.error('\nFalha ao construir o sidecar:', err.message);
  console.error('Requisitos: Node >= 20 (SEA) e `npm i -D esbuild postject`.');
  process.exit(1);
});
