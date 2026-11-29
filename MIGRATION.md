# Migração para Tauri v2 — plano e estado

Esta migração preserva **toda a lógica já validada** (motor de transferências,
protocolos, RSS, integração — as ~100 verificações de teste) e adota o Tauri v2
como casca nativa, seguindo o padrão oficial de **sidecar**: o núcleo continua
em Node.js e roda como binário externo do Tauri, comunicando por JSON-RPC.

> Motivação: "manter a lógica estabelecida e a versatilidade da linguagem" — o
> código JS testado é reaproveitado 1:1, sem reescrever protocolos em Rust.

## Arquitetura

```
┌───────────────────────────┐        JSON-RPC (stdio)        ┌────────────────────────┐
│  Tauri (Rust)             │  ───────────────────────────▶ │  Sidecar Node          │
│  src-tauri/               │   {id,method,params}          │  src/core/server.js    │
│  - janela / bandeja       │  ◀─────────────────────────── │  - TransferManager     │
│  - deep-link / 1 instância│   {id,result} / {event,data}  │  - protocolos / RSS    │
│  - comando `core_call`    │                               │  - integração          │
└─────────────┬─────────────┘                               └────────────────────────┘
              │ window.__TAURI__ (invoke/listen) + plugins (dialog/opener/window)
      ┌───────▼────────┐
      │ Frontend (web) │  src/renderer/ — o MESMO renderer do Electron
      │ bridge-tauri.js│  recria window.dh usando o Tauri
      └────────────────┘
```

- **`src/core/server.js`** — núcleo headless. Expõe todos os métodos de dados
  por JSON-RPC. Sem dependência de GUI/Electron.
- **`src/core/settings.js`** — configurações compartilhadas (padrões + I/O com
  cifragem).
- **`src-tauri/`** — projeto Tauri v2 (Rust): inicia o sidecar, faz a ponte
  `core_call`, repassa eventos ao webview, registra bandeja/deep-link/instância
  única.
- **`src/renderer/bridge-tauri.js`** — recria `window.dh` no Tauri. O renderer
  roda **sem alterações** tanto no Electron (via `preload.js`) quanto no Tauri.

## Desacoplamento já feito (Fase 1 — concluída e testada)

- `crypt.js` ganhou **fallback AES-256-GCM** com chave local (0600) quando não
  há `safeStorage` do Electron — a cifragem em repouso funciona no sidecar.
- Os módulos OAuth (Google Drive, OneDrive, Dropbox) aceitam um **opener
  injetável** (`oauth-loopback.js`): janela do Electron **ou** navegador do
  sistema no sidecar. Sem `require('electron')` obrigatório.
- Servidor RPC (`server.js`) espelha todos os handlers IPC — inclusive a
  identificação de links (`links.sniff/classify/parse/probe`),
  `transfers.addMany` e a integração com navegadores, que emite os eventos
  `links:found` e `media:found` para a interface.
- Ponte do frontend (`bridge-tauri.js`) mapeia `window.dh` para o Tauri.
- Scaffold Tauri v2 completo (`src-tauri/`).

Validação: `core-rpc-test.js` sobe o sidecar de verdade e exercita cada método,
os eventos e a cifragem — **10/10**. A regressão do caminho Electron segue
verde (**94+**), garantindo que nada foi quebrado.

## Como rodar / empacotar no Tauri

Pré-requisitos: Node ≥ 20, Rust + `cargo`, e as bibliotecas de sistema do
WebView. Rode `npm run doctor` — ele lista exatamente o que falta na sua
máquina e o comando de cada pendência.

No Linux (Debian/Ubuntu):

```bash
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev \
                 librsvg2-dev libayatana-appindicator3-dev patchelf
```

```bash
npm ci                      # deps do núcleo (+ patch de segurança)
npm run build:sidecar       # gera src-tauri/binaries/dh-core-<triple>
npm run tauri:dev           # desenvolvimento
npm run tauri:build         # instaladores (deb/appimage/nsis/dmg)
```

### Como o núcleo vira um executável

`scripts/build-sidecar.js` faz tudo **offline**, sem baixar runtimes:

1. **esbuild** junta `src/core/server.js` e suas dependências num único
   CommonJS. Os pacotes com binário nativo (`ssh2`, `node-datachannel`,
   `utp-native`, `cpu-features`, `bufferutil`, `utf-8-validate`) ficam de fora e
   são copiados para uma pasta `node_modules` ao lado do executável — um plugin
   os carrega em tempo de execução via `createRequire(process.execPath)`, porque
   o `require` de um executável único só enxerga módulos embutidos do Node.
2. **SEA** (Single Executable Application, nativo do Node ≥ 20) injeta esse
   pacote numa cópia do próprio `node`, com o `postject`.

Uma ressalva honesta: no binário do sidecar, o `webrtc-polyfill` é substituído
por um stub (`scripts/shims/`), porque ele é ESM com *top-level await* e não
pode ser carregado de forma síncrona. Na prática isso desliga apenas os **peers
WebRTC** do WebTorrent; TCP, uTP e DHT — como um cliente de desktop se conecta —
seguem normais. O build Electron não tem essa limitação.

### Encerramento do aplicativo (corrigido)

O host Rust não encerrava o sidecar: fechar a janela deixava o `dh-core` vivo,
segurando a porta da integração — o aplicativo "não fechava de verdade". Agora,
em `RunEvent::ExitRequested`/`Exit`, o host manda `app.shutdown` ao núcleo (que
grava o estado), aguarda um instante e encerra o processo. Se o núcleo cair
sozinho, as chamadas pendentes são liberadas com erro estruturado e a interface
recebe `core:down`, em vez de ficar travada esperando resposta.

Verificado no binário real (`test/24-fechar-de-verdade.test.js`): a janela abre,
o núcleo sobe, uma transferência é enfileirada, o comando de fechar da interface
encerra o aplicativo, o núcleo morre junto, a porta é liberada e a fila aparece
gravada no disco.

### Estado da compilação (verificado)

Construído e executado de fato neste projeto, no Linux x86_64:

| Artefato | Tamanho |
|---|---|
| `src-tauri/target/release/downloads-heaven` (binário) | 10,5 MB — era 22,1 MB antes do perfil de release |
| `src-tauri/target/release/bundle/deb/…_amd64.deb` | 44 MB (era 47 MB) |
| `src-tauri/target/release/bundle/appimage/…_amd64.AppImage` | 114 MB |
| `dist/Downloads Heaven-Setup-1.0.0.deb` (Electron) | 78 MB |

O perfil `[profile.release]` do `Cargo.toml` (LTO, `opt-level="s"`, uma unidade
de compilação, símbolos removidos) reduziu o binário à metade; o custo é um
build mais demorado, que só acontece ao publicar.

O aplicativo Tauri foi iniciado num display virtual e verificado ponta a ponta:
sobe o núcleo, identifica links de uma página real, baixa arquivo íntegro em
disco, devolve erro estruturado e mantém o bloqueio de origem. Para Windows e
macOS, use a máquina alvo ou o workflow em `.github/workflows/build.yml`.

> `build.npmRebuild = false` no `package.json`: os módulos nativos usados são
> **opcionais** (têm implementação em JS puro), então o empacotamento não exige
> um compilador C++ na máquina de quem constrói.

## Camadas compartilhadas

Além do núcleo de transferências, os dois hosts compartilham:

- **`src/core/errors.js`** — catálogo de erros com código estável, categoria e
  política de nova tentativa; converte erros de sistema (ENOSPC, ECONNRESET…) e
  respostas HTTP em códigos tratáveis; transporta o erro pela ponte (IPC do
  Electron e comando do Tauri) sem perder informação.
- **`src/core/usecases.js`** — validação e orquestração: `addDownload`,
  `addMany` (com relatório de sucesso parcial), `sniff`/`grab`, `clipboard`,
  `handoff` do navegador, mídias, token e configurações. `main.js` e
  `server.js` viraram só a fiação de cada host.

## Fases seguintes (pendentes)

1. **Paridade nativa fina**: thumbar buttons, Jump List e WCO no Windows via
   plugins/APIs do Tauri (hoje o `main.js` do Electron os cobre; no Tauri, os
   controles de janela já saem pelo `bridge-tauri.js`, e o restante entra como
   plugins Rust).
2. **Bandeja e notificações** pelo `tauri-plugin-notification`/tray (o
   scaffold já inclui as permissões).
3. **Captura de clipboard** e **menu** — emitir `clipboard:link`/`menu:command`
   do lado Rust (o `bridge-tauri.js` já escuta esses eventos).
4. **Assinatura/notarização** e o workflow de CI para os alvos do Tauri.

Enquanto essas fases não terminam, o build **Electron continua 100% funcional**
— os dois hosts convivem sobre o mesmo núcleo e o mesmo renderer.
