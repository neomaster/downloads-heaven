'use strict';

/**
 * Executa toda a suíte de verificação (`npm test`).
 *
 * Cada arquivo em `test/` é um programa independente: sobe servidores locais
 * de verdade, baixa arquivos, fala JSON-RPC com o núcleo, simula a interface.
 * Sai com código 0 apenas se todos passarem.
 *
 * Uso:
 *   node scripts/run-tests.js            # tudo
 *   node scripts/run-tests.js links      # só os arquivos cujo nome casa
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'test');
const filtro = process.argv.slice(2).filter(a => !a.startsWith('-'))[0] || '';

const arquivos = fs.readdirSync(DIR)
  .filter(f => f.endsWith('.test.js'))
  .filter(f => !filtro || f.includes(filtro))
  .sort();

if (!arquivos.length) {
  console.error('Nenhum teste encontrado' + (filtro ? ` para "${filtro}"` : '') + '.');
  process.exit(1);
}

/**
 * Checagem de carga: todo módulo precisa ao menos ser carregável. Os que só
 * existem dentro do Electron (main.js, preload.js) são conferidos apenas na
 * sintaxe, porque o `electron` não existe fora do aplicativo.
 */
function checarModulos() {
  const alvos = [];
  const varrer = (dir) => {
    for (const nome of fs.readdirSync(dir)) {
      const p = path.join(dir, nome);
      if (fs.statSync(p).isDirectory()) varrer(p);
      else if (nome.endsWith('.js')) alvos.push(p);
    }
  };
  varrer(path.join(ROOT, 'src'));

  const soElectron = (p) => (p.endsWith('main.js') && p.includes(path.sep + 'main' + path.sep)) || p.endsWith('preload.js');
  const soNavegador = (p) => p.includes(path.sep + 'renderer' + path.sep);
  // server.js é um programa (fica ouvindo stdio), não uma biblioteca: aqui só a
  // sintaxe; a carga real dele é exercitada pelos testes do sidecar.
  const ehPrograma = (p) => p.endsWith(path.join('core', 'server.js'));

  const soSintaxe = alvos.filter(p => soElectron(p) || soNavegador(p) || ehPrograma(p));
  const carregaveis = alvos.filter(p => !soSintaxe.includes(p));

  // um único processo carrega todos os módulos do núcleo (rápido)
  const r = spawnSync(process.execPath, ['-e', `
    const erros = [];
    for (const m of ${JSON.stringify(carregaveis)}) {
      try { require(m); } catch (e) { erros.push(m + ': ' + e.message.split('\\n')[0]); }
    }
    if (erros.length) { console.error(erros.join('\\n')); process.exit(1); }
  `], { cwd: ROOT, encoding: 'utf8' });

  const erros = r.status === 0 ? [] : [(r.stderr || '').trim()];
  for (const p of soSintaxe) {
    const c = spawnSync(process.execPath, ['--check', p], { cwd: ROOT, encoding: 'utf8' });
    if (c.status !== 0) erros.push(`${path.relative(ROOT, p)}: ${(c.stderr || '').trim().split('\n')[0]}`);
  }

  if (erros.length) {
    console.error('✘ módulos com problema:\n  ' + erros.join('\n  '));
    return false;
  }
  console.log(`✔ ${alvos.length} módulos verificados (${carregaveis.length} carregados de fato, ${soSintaxe.length} conferidos na sintaxe — exigem Electron/navegador ou são programas)`);
  return true;
}

console.log('Downloads Heaven — verificação\n');
const cargaOk = checarModulos();
console.log('');

let total = 0;
const falhas = [];
const t0 = Date.now();

for (const f of arquivos) {
  const inicio = Date.now();
  const r = spawnSync(process.execPath, [path.join(DIR, f)], { cwd: ROOT, encoding: 'utf8' });
  const seg = ((Date.now() - inicio) / 1000).toFixed(1);
  const saida = (r.stdout || '') + (r.stderr || '');
  const n = (saida.match(/^\s*(OK|TESTE \d+ OK|UPLOAD \d+ OK)\b/gm) || []).length;
  total += n;
  if (r.status === 0) {
    console.log(`✔ ${f.padEnd(34)} ${String(n).padStart(3)} verificações  ${seg}s`);
  } else {
    console.log(`✘ ${f.padEnd(34)} FALHOU  ${seg}s`);
    falhas.push({ f, saida });
  }
}

console.log(`\n${total} verificações em ${((Date.now() - t0) / 1000).toFixed(1)}s`);

if (falhas.length || !cargaOk) {
  for (const { f, saida } of falhas) {
    console.log(`\n───── ${f} ─────\n${saida.trim().split('\n').slice(-25).join('\n')}`);
  }
  console.log(`\n${falhas.length} arquivo(s) com falha.`);
  process.exit(1);
}

console.log('Tudo verde ✔');
