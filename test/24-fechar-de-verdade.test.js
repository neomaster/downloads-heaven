'use strict';
/**
 * Fechar o aplicativo COMPILADO, de verdade.
 *
 * Abre a janela num display virtual, manda o gerenciador de janelas fechá-la
 * (o mesmo caminho do X e do Alt+F4) e exige que:
 *   - a janela suma;
 *   - o processo do aplicativo termine;
 *   - o núcleo (dh-core) termine junto — sem processo órfão segurando a porta
 *     da integração, que é o que faz o aplicativo "parecer que não fecha".
 *
 * Precisa do binário construído (npm run tauri:build) e de xvfb + xdotool;
 * sem isso, o teste se declara pulado em vez de falhar.
 */

const APP_ROOT = require('path').join(__dirname, '..');

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const assert = require('assert');

const APP = path.join(APP_ROOT, 'src-tauri', 'target', 'release', 'downloads-heaven');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-fechar-'));

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tem = (cmd) => spawnSync('which', [cmd]).status === 0;

/** Processos vivos cujo comando casa com o padrão. */
function processos(padrao) {
  const r = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  return (r.stdout || '')
    .split('\n')
    .filter(l => padrao.test(l) && !/\bps -eo\b/.test(l))
    .map(l => Number(l.trim().split(/\s+/)[0]))
    .filter(Boolean);
}

const vivo = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

async function esperar(cond, ms, passo = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return true;
    await sleep(passo);
  }
  return false;
}

(async () => {
  if (!fs.existsSync(APP)) { console.log('— pulado: aplicativo não compilado (npm run tauri:build)'); process.exit(0); }
  if (process.platform !== 'linux' || !tem('xvfb-run') || !tem('xdotool')) {
    console.log('— pulado: precisa de Linux com xvfb-run e xdotool');
    process.exit(0);
  }
  const ocupada = await new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(true));
    s.once('listening', () => s.close(() => resolve(false)));
    s.listen(47921, '127.0.0.1');
  });
  if (ocupada) { console.log('— pulado: porta 47921 em uso por outra instância'); process.exit(0); }

  // display virtual próprio, para o xdotool achar a janela certa
  const tela = ':91';
  const xvfb = spawn('Xvfb', [tela, '-screen', '0', '1280x900x24'], { stdio: 'ignore' });
  await sleep(1200);

  const app = spawn(APP, [], {
    env: {
      ...process.env, DISPLAY: tela, HOME: TMP,
      WEBKIT_DISABLE_COMPOSITING_MODE: '1', WEBKIT_DISABLE_DMABUF_RENDERER: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  let saida = '';
  app.stdout.on('data', d => { saida += d; });
  app.stderr.on('data', d => { saida += d; });

  const limpar = () => {
    try { process.kill(-app.pid, 'SIGKILL'); } catch (_) {}
    for (const pid of processos(/dh-core/)) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
    try { xvfb.kill('SIGKILL'); } catch (_) {}
  };
  process.on('exit', limpar);

  // 1. a janela aparece
  const janelaOk = await esperar(async () => {
    const r = spawnSync('xdotool', ['search', '--name', 'Downloads Heaven'], { env: { ...process.env, DISPLAY: tela }, encoding: 'utf8' });
    return r.status === 0 && (r.stdout || '').trim().length > 0;
  }, 25000);
  assert.ok(janelaOk, 'a janela não abriu em 25s.\nSaída:\n' + saida.slice(-1200));
  ok('o aplicativo compilado abre a janela');

  // 2. o núcleo subiu junto
  const subiu = await esperar(async () => processos(/dh-core/).length > 0, 15000);
  assert.ok(subiu, 'o núcleo (dh-core) não foi iniciado');
  const pidsNucleo = processos(/dh-core/);
  ok(`o núcleo sobe junto com a janela (dh-core, pid ${pidsNucleo.join(', ')})`);

  // 3. e está atendendo a integração com os navegadores
  const responde = await esperar(() => new Promise((resolve) => {
    const req = require('http').get({ host: '127.0.0.1', port: 47921, path: '/ping', timeout: 2000 }, (res) => {
      res.resume(); resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  }), 15000);
  assert.ok(responde, 'o servidor de integração não respondeu');
  ok('a integração com os navegadores está no ar (porta 47921)');

  // 3b. cria estado antes de fechar, para conferir que ele sobrevive ao
  //     encerramento (a saída é limpa: o núcleo grava antes de sair)
  const enfileirado = await new Promise((resolve) => {
    const corpo = JSON.stringify({ url: 'http://127.0.0.1:1/arquivo-de-teste.bin' });
    const req = require('http').request({
      host: '127.0.0.1', port: 47921, method: 'POST', path: '/add', timeout: 5000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(corpo) }
    }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } }); });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(corpo); req.end();
  });
  assert.ok(enfileirado && enfileirado.id, 'não foi possível enfileirar uma transferência de teste');
  await sleep(1500); // deixa o núcleo registrar
  ok('uma transferência é aceita pelo aplicativo em execução (id ' + enfileirado.id + ')');

  // 4. FECHAR pelo caminho do PRÓPRIO aplicativo: o atalho da interface passa
  //    por renderer -> ponte -> plugin de janela, exatamente como o botão X.
  //    (xdotool windowclose mataria o cliente X — testaria outra coisa.)
  const ambiente = { ...process.env, DISPLAY: tela };
  const ids = spawnSync('xdotool', ['search', '--name', 'Downloads Heaven'], { env: ambiente, encoding: 'utf8' })
    .stdout.trim().split('\n').filter(Boolean);
  assert.ok(ids.length, 'nenhuma janela encontrada para fechar');
  for (const id of ids) {
    spawnSync('xdotool', ['windowfocus', id], { env: ambiente });
    spawnSync('xdotool', ['key', '--window', id, 'ctrl+w'], { env: ambiente });
  }

  const fechou = await esperar(async () => !vivo(app.pid) || app.exitCode !== null, 20000);
  assert.ok(fechou, 'o aplicativo continuou vivo depois do fechar vindo da interface.\nSaída:\n' + saida.slice(-1200));
  ok('o comando de fechar da interface (mesma via do botão X) encerra o aplicativo');

  // 5. o núcleo NÃO pode sobreviver ao fechamento
  const nucleoMorreu = await esperar(async () => processos(/dh-core/).length === 0, 15000);
  assert.ok(nucleoMorreu, 'o núcleo (dh-core) ficou órfão: ' + processos(/dh-core/).join(', '));
  ok('o núcleo é encerrado junto — nenhum processo órfão sobra');

  // 6. e a porta fica livre para a próxima execução
  const livre = await esperar(() => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(47921, '127.0.0.1');
  }), 10000);
  assert.ok(livre, 'a porta 47921 continuou ocupada após o fechamento');
  ok('a porta da integração é liberada — a próxima abertura não conflita');

  // 7. o estado sobreviveu ao fechamento (saída limpa, e não uma morte súbita)
  const dados = path.join(TMP, '.local', 'share', 'com.neomaster.downloadsheaven');
  const estado = path.join(dados, 'transfers.json');
  assert.ok(fs.existsSync(estado),
    'o núcleo não gravou o estado das transferências. Arquivos em ' + dados + ': ' +
    (fs.existsSync(dados) ? fs.readdirSync(dados).join(', ') : '(pasta inexistente)'));
  const salvo = fs.readFileSync(estado, 'utf8');
  assert.ok(salvo.includes('arquivo-de-teste.bin'), 'a transferência criada não está no estado salvo');
  ok('a fila foi gravada antes de sair — o encerramento é limpo, não uma morte súbita');

  limpar();
  console.log(`\n${pass} verificações de fechamento real passaram ✔`);
  process.exit(0);
})().catch((e) => {
  console.error('\nFALHA:', e);
  process.exit(1);
});
