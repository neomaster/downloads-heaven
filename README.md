# ⇩ Downloads Heaven

Gerenciador profissional de **downloads e uploads** para desktop (Electron), com visual **Modern Blue** — concorrente direto de IDM + FileZilla + Cyberduck + qBittorrent.

## Capturas de tela

<p align="center">
  <img src="docs/screenshots/main.png" alt="Fila de transferências" width="860" />
</p>

<p align="center">
  <img src="docs/screenshots/download.png" alt="Novo Download" width="420" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/upload.png" alt="Novo Upload" width="420" />
</p>

<p align="center">
  <img src="docs/screenshots/settings.png" alt="Configurações" width="860" />
</p>

## Protocolos suportados

### Download
| Protocolo | Recursos |
|---|---|
| **HTTP/1.1 e HTTPS** | Download segmentado multi-conexão (até 32 conexões), retomada, redirects, detecção de nome via `Content-Disposition` |
| **HTTP/2** | Negociação automática via ALPN — múltiplos segmentos multiplexados em uma única sessão |
| **HTTP/3 (QUIC)** | Ativável nas configurações; usa `curl --http3` quando disponível no sistema, com fallback automático para HTTP/2/1.1 |
| **BitTorrent + Magnet** | WebTorrent com DHT, PEX e descoberta local de peers; seed opcional após concluir |
| **Metalink (.metalink/.meta4)** | Múltiplos espelhos simultâneos com failover automático e verificação de integridade (SHA-256/SHA-1/MD5) |
| **SFTP** | FTP sobre SSH com senha ou chave privada, transferência paralela em chunks |
| **FTP / FTPS** | Suporte legado com retomada (`REST`) e TLS explícito |
| **HLS (.m3u8)** | Captura de mídia de streams web: baixa e concatena os segmentos, descriptografa AES-128 e remuxa para `.mp4` (se houver ffmpeg) |
| **Mega.nz** | Download de links públicos (`mega.nz/file/…#chave`) com descriptografia ponta-a-ponta |

### Upload
| Protocolo | Recursos |
|---|---|
| **HTTP/HTTPS** | POST `multipart/form-data` em streaming ou PUT direto; HTTP/2 via ALPN |
| **SFTP** | `fastPut` paralelo com progresso |
| **FTP / FTPS** | Upload com criação automática de diretórios |
| **WebDAV** | Nextcloud, ownCloud, NAS Synology/QNAP, SharePoint |
| **S3 compatível** | AWS S3, MinIO, Cloudflare R2, Backblaze, Wasabi — **multipart upload paralelo** (divide o arquivo em partes e envia simultaneamente) |
| **BitTorrent Seed** | Compartilha qualquer arquivo via P2P e gera **magnet link** |
| **Google Drive** | OAuth 2.0 + **upload resumível oficial** (chunks com Content-Range, retomada de sessão) e download de links do Drive |
| **OneDrive** | OAuth 2.0 com **PKCE** (só Client ID, sem secret) + **upload resumível** via Microsoft Graph (chunks com Content-Range) |
| **Dropbox** | OAuth 2.0 com **PKCE** (só App key) + **upload em sessão** (start/append/finish) em chunks de 8 MB |
| **Mega.nz** | Upload para a conta (e-mail/senha, pasta opcional) com criptografia ponta-a-ponta |
| **MediaFire** | Upload via API oficial (sessão assinada, `upload/simple` + poll de processamento) |

## Google Drive

1. No [Google Cloud Console](https://console.cloud.google.com/), crie um projeto, ative a **Google Drive API** e crie credenciais **OAuth 2.0 → App para computador**.
2. Em **Configurações** no Downloads Heaven, informe o Client ID e o Client Secret e clique em **Conectar ao Drive** — a janela de consentimento do Google abre no próprio aplicativo.
3. Pronto: uploads para o Drive (pasta opcional por ID) e downloads de links `drive.google.com` passam a usar a API oficial, com retomada. Links públicos do Drive funcionam mesmo sem conectar.

## Recursos

- 🌍 **Multi-idioma** — Português, English e Español, com troca **ao vivo** nas Configurações
- 👋 **Onboarding/tour** na primeira execução (apresenta as principais funções)
- 🌗 **Temas claro e noturno** (botão ☀/🌙 na barra de título; preferência persistida)
- 📦 **Downloads em lote**: cole vários links (um por linha, protocolos misturados) ou importe uma lista `.txt`
- 🪞 **Espelhos manuais**: várias URLs na mesma linha = mesmo arquivo baixado de múltiplas fontes com failover
- 📦 **Uploads em lote**: selecione vários arquivos de uma vez — cada um vira uma transferência na fila
- ⚡ **Modo turbo** e **limitador de banda** global (download/upload em KB/s), com token bucket compartilhado
- ⏰ **Agendador**: início programado por data/hora e **horário silencioso** (não inicia novas transferências fora da janela)
- 🔁 **Retry automático** com backoff exponencial em falhas de rede (configurável)
- ✅ **Verificação de checksum** pós-download (SHA-256/SHA-1/MD5) informado no Novo Download
- 🗂 **Organização automática** em subpastas por categoria (Vídeos, Programas, Compactados…)
- 🔔 **Bandeja do sistema** + **notificações** nativas ao concluir/falhar + **progresso na barra de tarefas**
- 🔍 **Painel de detalhes** por transferência: mapa de blocos por segmento, sparkline de velocidade, magnet link
- 📊 **Estatísticas de histórico**: total baixado/enviado acumulado e por dia
- ⌨️ **Atalhos**: Ctrl+N (download), Ctrl+U (upload), Ctrl+F (buscar), Espaço (pausar/retomar), Del (remover)
- 🖱 **Arrastar e soltar**: solte arquivos para enviar ou um `.txt` de links para baixar em lote
- 🧱 **Erros com significado**: toda falha carrega um **código estável** (`net.timeout`, `disk.no_space`, `http.not_found`…), categoria e se vale nova tentativa — a interface mostra a mensagem no idioma escolhido, o motor decide sozinho o que repetir, e um lote informa **o que entrou e o que não entrou, com o motivo de cada item** (nada mais some em silêncio)
- 🧩 **Camada de casos de uso** compartilhada pelo Electron e pelo Tauri: uma só validação, um só lugar para corrigir — o mesmo comportamento nos dois hosts
- 🔔 **Avisos não-bloqueantes** (toasts) no lugar de caixas de diálogo
- 🔗 **Coletor de links**: informe (ou receba do navegador) o endereço de uma página e o app identifica **todos** os arquivos ligados a ela — âncoras, `<video>/<source>`, `srcset`, `og:`, `.m3u8` escondido no JavaScript e magnets — classificados em 13 categorias (vídeo, áudio, imagem, compactado, documento, programa, legenda, stream, torrent, magnet, metalink, página, outros), com filtros por tipo, regex, domínio e consulta de tamanho real. Atalho: **Ctrl+G**
- 🧩 **Integração com navegadores** (Chrome, Edge, Opera e Firefox): **captura os downloads** do navegador e os refaz segmentados com pausa/retomada; **fareja vídeos e streams HLS/DASH** por aba (contador no ícone); **coleta os links** da página já renderizada — tudo com **cookies, referer e User-Agent** da sessão, então funciona atrás de login. Também há **bookmarklets** (`add` e `grab`) para o **Internet Explorer**/qualquer navegador, via protocolo `downloadsheaven://`. Veja `integrations/`
- 📋 **Área de transferência inteligente**: copiou um link → abre o Novo Download; copiou vários → abre o Coletor com todos listados
- 📡 **Auto-downloader por RSS**: assine feeds (RSS/torrent), filtre por regex (incluir/excluir) e baixe automaticamente os itens novos, com deduplicação por GUID
- 🕑 **Agenda de banda por horário**: janelas com limites próprios (ex.: 500 KB/s de dia, ilimitado de madrugada), com prioridade sobre o limite global
- 🪟 **Integração nativa com o Windows**: Aero Snap + menu de contexto do sistema (Window Controls Overlay), **botões pausar/retomar na miniatura da barra de tarefas**, **Jump List** ("Novo download", "Colar URL"), associações `.torrent/.metalink` e menu de contexto do Explorer
- 🐌 **Limite de velocidade por transferência** (além do global), ajustável ao vivo
- 💾 **Verificação de espaço em disco** antes de baixar (aborta com aviso se faltar)
- 🌙 **Modo "Não perturbe"**: pausa tudo e silencia notificações (jogos/tela cheia)
- ℹ️ **Tela "Sobre"** com versão e **verificação de atualização** (GitHub Releases)
- 🔢 **Fila com prioridade** (Alta/Normal/Baixa) e **reordenação** (subir/descer/topo/fundo)
- 🎯 **Seleção de arquivos em torrents** multi-arquivo (baixe só o que quiser)
- 🌐 **Cabeçalhos, cookies, referer e autenticação (Basic/Bearer) por download** — destrava links que exigem sessão/headers
- 🛡 **Proxy HTTP/HTTPS/SOCKS5** global (com usuário:senha), aplicado a todos os downloads
- 🎬 **Captura de mídia HLS** (`.m3u8`) com descriptografia AES-128 e remux opcional para `.mp4`
- 📦 **Ações pós-download**: auto-extrair compactados, abrir ao concluir e executar comando (`{path}`/`{dir}`/`{name}`)
- 🔒 **Credenciais cifradas em repouso** via `safeStorage` (DPAPI/Keychain/libsecret) — settings **e** estado das transferências
- ⚡ Downloads segmentados: cada arquivo é dividido em N conexões paralelas (Range requests)
- ⏸ Pausa e retomada persistentes (metadados `.dh.json` por download)
- 🔁 Fila com limite configurável de transferências simultâneas
- 🧲 Torrents e magnet links com contagem de peers em tempo real
- 🪞 Metalink com espelhos rotativos e checksum
- 🎨 Interface Modern Blue: tema escuro azul-marinho com acentos em gradiente

## Como executar

```bash
npm ci        # dependências (+ correção de segurança via patch-package)
npm start     # abre o aplicativo (Electron)
```

## Verificação e diagnóstico

```bash
npm test      # suíte completa: servidores locais reais, downloads de verdade,
              # JSON-RPC com o núcleo e simulação da interface
npm run doctor  # o que já está pronto no ambiente e o que falta, com o comando de cada pendência

# Investiga por que um botão de janela não responde (neste projeto ou em outro):
npm run diagnose:close -- "C:\caminho\do\projeto"
```

A suíte fica em `test/` (21 arquivos, ~200 verificações) e roda em ~50 s.

## Instalação (usuário final)

**Windows:** baixe e execute **`Downloads Heaven-Setup-1.0.0.exe`**. O instalador
(NSIS) permite escolher a pasta de instalação, cria atalhos na Área de Trabalho
e no Menu Iniciar e abre o app ao finalizar. A desinstalação preserva seus
downloads e configurações.

**macOS:** abra o **`.dmg`** correspondente ao seu chip — Apple Silicon
(**arm64**) ou Intel (**x64**) — e arraste o **Downloads Heaven** para a pasta
Aplicativos. Na
primeira execução, como o app não é assinado por uma conta de desenvolvedor
Apple, use **clique-direito → Abrir** para autorizar. Integração nativa: botões
de trânsito (traffic lights), menu de aplicativo com atalhos **⌘N/⌘U/⌘,/⌘Q** e
copiar/colar, ícone no Dock e suporte a modo escuro.

**Linux:** use o **`.AppImage`** (dê permissão de execução e rode) ou instale o
pacote **`.deb`** (`sudo dpkg -i Downloads*.deb`).

## Como gerar os instaladores (desenvolvedor)

```bash
npm install          # instala deps e aplica o patch de segurança (postinstall)
npm run dist         # instalador para a plataforma atual
# ou por alvo:
npm run dist:win     # Windows  -> dist/Downloads Heaven-Setup-1.0.0.exe (NSIS)
npm run dist:linux   # Linux    -> dist/*.AppImage e *.deb
npm run dist:mac     # macOS    -> dist/*.dmg e *.zip (arm64 e x64)
npm run pack         # apenas empacota (sem instalador) para testes rápidos
```

Saídas em `dist/`. O ícone do app/instalador vem de `build/icon.png` e
`build/icon.ico` (regeneráveis com `node build/make-icons.js`).

### Build na nuvem (GitHub Actions) — gera o `.dmg` sem precisar de um Mac

O repositório inclui `.github/workflows/build.yml`, que compila os três
instaladores em runners nativos (macOS, Windows e Linux) — útil porque o `.dmg`
**só pode ser gerado no macOS**.

- **Sob demanda:** na aba **Actions** do GitHub → workflow **Build installers**
  → **Run workflow**. Ao terminar, baixe os artefatos (incl. o `.dmg`) na
  página da execução.
- **Por release:** crie uma tag `vX.Y.Z` (`git tag v1.0.0 && git push --tags`).
  Os instaladores são compilados e anexados automaticamente à **GitHub Release**.

Os builds são **sem assinatura** (sem certificado Apple/Windows); para assinar e
notarizar, adicione os secrets do certificado e ajuste o workflow.

> Observação: o primeiro build baixa o runtime do Electron e as ferramentas do
> `electron-builder` — requer acesso à internet. Para builds Windows a partir do
> Linux, o `electron-builder` usa Wine/Mono automaticamente quando disponíveis.

## Segurança

O projeto passou por auditoria white-box + testes de estresse/fuzzing — veja
[`SECURITY.md`](SECURITY.md). Correções incluem proteção contra path traversal,
injeção de comando, CSP/sandbox endurecidos e o patch da dependência `ip`
(aplicado automaticamente no `postinstall` via `patch-package`).

## Estrutura

```
src/
├── main/
│   ├── main.js                # Processo principal: IPC, bandeja, notificações, clipboard, safeStorage
│   ├── transfer-manager.js    # Fila, estados, agendador, limite de banda, retry, checksum, estatísticas
│   ├── throttle.js            # Token bucket (limite de velocidade) + stream throttled
│   ├── crypt.js               # Criptografia de credenciais em repouso (safeStorage)
│   ├── proxy.js               # Agentes de proxy HTTP/HTTPS/SOCKS
│   ├── post-actions.js        # Ações pós-download (extrair, abrir, executar)
│   ├── safe-path.js           # Sanitização de nomes (anti path-traversal)
│   ├── rss.js                 # Auto-downloader por RSS (parse, filtros, dedup)
│   ├── integration-server.js  # Servidor local + protocolo p/ navegadores (add, lote, sniff, grab, mídias)
│   ├── link-sniffer.js        # Identificação de links: classificação, extração de HTML, filtros, sondagem
│   ├── launch-args.js         # Parsing de argumentos (Jump List/Explorer)
│   └── protocols/
│       ├── http.js            # Motor HTTP/1.1, HTTPS, HTTP/2 (ALPN), HTTP/3 (curl), cabeçalhos, proxy, segmentado
│       ├── http-upload.js     # Upload HTTP multipart/PUT
│       ├── hls.js             # Captura de mídia HLS (m3u8) + AES-128 + remux
│       ├── ftp.js             # FTP/FTPS (download + upload)
│       ├── sftp.js            # SFTP (download + upload)
│       ├── torrent.js         # BitTorrent/Magnet (download + seed)
│       ├── metalink.js        # Metalink multi-fonte + checksum
│       ├── gdrive.js          # Google Drive (OAuth, upload resumível, download)
│       ├── mega.js            # Mega.nz (upload/download)
│       ├── mediafire.js       # MediaFire (upload via API)
│       ├── webdav.js          # Upload WebDAV
│       └── s3.js              # Multipart upload S3 compatível
├── core/                      # Núcleo compartilhado (Electron e Tauri)
│   ├── errors.js              # Erros estruturados: código, categoria, retry, transporte pela ponte
│   ├── usecases.js            # Casos de uso: validação, orquestração e resultado parcial dos lotes
│   ├── settings.js            # Configurações (padrões + E/S cifrada)
│   └── server.js              # Sidecar headless (JSON-RPC por stdio) usado pelo Tauri
├── preload.js                 # Ponte segura IPC (contextIsolation, sandbox)
└── renderer/
    ├── index.html             # Interface Modern Blue
    ├── styles.css
    ├── i18n.js                # Traduções PT/EN/ES
    ├── bridge-tauri.js        # Ponte window.dh quando roda no Tauri
    └── app.js                 # Interface: fila, modais, Coletor de links

test/                          # Suíte de verificação (npm test)
scripts/
├── run-tests.js               # Executor da suíte + checagem de carga dos módulos
├── doctor.js                  # Diagnóstico do ambiente
└── build-sidecar.js           # Compila o núcleo num executável (esbuild + SEA)

integrations/
├── chrome/                    # Extensão MV3 (Chrome, Edge, Opera): captura, farejador, coletor
├── firefox/                   # Extensão MV2 (mesmo código, manifesto próprio)
└── README.md                  # Instalação, opções e bookmarklets
```
