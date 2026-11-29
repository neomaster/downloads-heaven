'use strict';

/**
 * Ações executadas após um download concluir com sucesso.
 * Configuráveis em settings.postActions:
 *   { autoExtract, openOnDone, runCommand }
 *
 * - autoExtract: extrai .zip/.tar(.gz)/.7z/.rar usando a ferramenta do sistema
 *   (unzip/tar/7z/unrar) quando disponível; silencioso se nenhuma existir.
 * - runCommand: executa um comando com placeholders {path} {dir} {name}.
 * (openOnDone é tratado no main via shell.openPath.)
 */

const path = require('path');
const { spawn, spawnSync } = require('child_process');

function has(bin) {
  try {
    const probe = process.platform === 'win32'
      ? spawnSync('where', [bin]) : spawnSync('which', [bin]);
    return probe.status === 0;
  } catch (_) { return false; }
}

function extractorFor(file) {
  const f = file.toLowerCase();
  if (f.endsWith('.zip') && has('unzip')) return ['unzip', ['-o', file, '-d', path.dirname(file)]];
  if ((f.endsWith('.tar.gz') || f.endsWith('.tgz') || f.endsWith('.tar') || f.endsWith('.tar.xz') || f.endsWith('.tar.bz2')) && has('tar'))
    return ['tar', ['-xf', file, '-C', path.dirname(file)]];
  if (f.endsWith('.7z') && has('7z')) return ['7z', ['x', '-y', file, '-o' + path.dirname(file)]];
  if (f.endsWith('.rar') && has('unrar')) return ['unrar', ['x', '-o+', file, path.dirname(file)]];
  if ((f.endsWith('.zip') || f.endsWith('.7z') || f.endsWith('.rar')) && has('7z'))
    return ['7z', ['x', '-y', file, '-o' + path.dirname(file)]];
  return null;
}

function autoExtract(filePath) {
  return new Promise((resolve) => {
    const cmd = extractorFor(filePath);
    if (!cmd) return resolve({ extracted: false, reason: 'sem extrator disponível' });
    const child = spawn(cmd[0], cmd[1], { stdio: 'ignore' });
    child.on('close', (code) => resolve({ extracted: code === 0 }));
    child.on('error', () => resolve({ extracted: false, reason: 'falha ao executar ' + cmd[0] }));
  });
}

// Escapa um valor para uso seguro dentro de um comando de shell, impedindo
// que nomes de arquivo maliciosos (vindos do servidor) injetem comandos.
function shellQuote(v) {
  const s = String(v == null ? '' : v);
  if (process.platform === 'win32') {
    // aspas duplas + escape de " e neutralização de % (variáveis do cmd)
    return '"' + s.replace(/"/g, '""').replace(/%/g, '') + '"';
  }
  // POSIX: aspas simples, fechando/reabrindo para escapar a própria aspa
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

function runCommand(template, transfer) {
  return new Promise((resolve) => {
    if (!template) return resolve({ ran: false });
    const filePath = transfer.destPath || '';
    // {name} sem aspas extras (echo no Windows); path/dir com quote
    const rawName = String(transfer.filename || path.basename(filePath || '') || '')
      .replace(/["&|<>^%]/g, '');
    const rendered = template
      .replace(/\{path\}/g, shellQuote(filePath))
      .replace(/\{dir\}/g, shellQuote(path.dirname(filePath || transfer.destDir || '.')))
      .replace(/\{name\}/g, rawName);
    const child = spawn(rendered, { shell: true, windowsHide: true, stdio: 'ignore' });
    child.on('close', (code) => resolve({ ran: true, code: code == null ? 1 : code }));
    child.on('error', () => resolve({ ran: false }));
  });
}

async function run(transfer, postActions) {
  const pa = postActions || {};
  const results = {};
  if (pa.autoExtract && transfer.destPath && /\.(zip|rar|7z|tar|tgz|gz|xz|bz2)$/i.test(transfer.destPath)) {
    results.extract = await autoExtract(transfer.destPath);
  }
  if (pa.runCommand) results.command = await runCommand(pa.runCommand, transfer);
  return results;
}

module.exports = { run, autoExtract, runCommand, extractorFor };
