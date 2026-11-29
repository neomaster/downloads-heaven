# Integração com navegadores — Downloads Heaven

A extensão faz o navegador e o app trabalharem juntos: ela **captura os
downloads**, **fareja os vídeos** que tocam na aba e **coleta os links** da
página, mandando tudo para o Downloads Heaven com os cookies e o referenciador
certos — por isso funciona atrás de login.

Funciona com o app **aberto**: ele mantém um servidor local em
`http://127.0.0.1:47921`, acessível só na sua máquina.

> Ative/desative em **Configurações → Integração com navegadores**.

## O que a extensão faz

| Recurso | Onde fica |
|---|---|
| Capturar os downloads do navegador (segmentado, com pausa/retomada) | Popup ou Opções → *Capturar os downloads* |
| Detectar **qualquer vídeo** e playlists **M3U/M3U8** (HLS/DASH) na aba | Popup → *Vídeos e M3U detectados* |
| Players de curso: **YouTube, Hotmart, Eduzz, Kiwify, Monetizze, Braip, Ticto, Cademi, MemberKit, Panda, Vimeo, Spalla…** | Popup → *Atualizar player* (dê play na aula) |
| Coletar todos os links da página, ou só vídeos/imagens | Popup, ou botão direito → *Coletar…* |
| Enviar um link, mídia, seleção ou a página | Botão direito → *Baixar … com Downloads Heaven* |

Os links coletados **não** entram na fila direto: abrem o **Coletor de links**
do app, onde você filtra por tipo, por expressão regular e escolhe o que baixar.

## Chrome, Edge e Opera

1. Abra `chrome://extensions` (ou `edge://extensions`, `opera://extensions`).
2. Ative o **Modo do desenvolvedor**.
3. **Carregar sem compactação** → selecione a pasta `integrations/chrome`.
4. Fixe o ícone na barra. O popup mostra o estado da conexão com o app.

## Firefox

1. Abra `about:debugging#/runtime/this-firefox`.
2. **Carregar extensão temporária…** → `integrations/firefox/manifest.json`.
3. Mesma interface do Chrome (o código é o mesmo; só o manifesto muda).

> Para instalação permanente, empacote e assine em `addons.mozilla.org` — a
> estrutura em `integrations/firefox` já está pronta para isso.

## Opções da extensão

| Opção | Para que serve |
|---|---|
| **Porta** | Igual à mostrada em Configurações → Integração (padrão 47921). |
| **Token** | Se preenchido no app, cole aqui o mesmo valor; sem ele, nada é aceito. |
| **Capturar downloads** | Cancela o download no navegador e entrega ao app. |
| **Tamanho mínimo (MB)** | Arquivos menores continuam no navegador. |
| **Somente estas extensões** | Ex.: `zip, rar, iso, mp4` — vazio = todas. |
| **Farejar vídeos e streams** | Liga a detecção de HLS/DASH por aba. |

## Internet Explorer (e qualquer navegador) — bookmarklets

O IE não suporta extensões modernas. Use os **bookmarklets**, que falam com o
app pelo protocolo `downloadsheaven://` (registrado na instalação).

**Baixar um link:**

```
javascript:(function(){var u=prompt('URL para baixar no Downloads Heaven:',location.href);if(u){location.href='downloadsheaven://add?url='+encodeURIComponent(u)+'&referer='+encodeURIComponent(location.href);}})();
```

**Coletar todos os links da página:**

```
javascript:(function(){location.href='downloadsheaven://grab?url='+encodeURIComponent(location.href);})();
```

O segundo abre o Coletor de links do app já com a página varrida.

## Como funciona (resumo técnico)

Rotas do servidor local (`127.0.0.1:47921`):

| Rota | Uso |
|---|---|
| `GET /ping` | Handshake: versão e capacidades do app. |
| `POST /add` | Um download, com `referer`, `cookie`, `userAgent`, `filename`. |
| `POST /add-batch` | Até 500 links de uma vez, herdando destino e cookie. |
| `POST /sniff` | Devolve os links classificados (sem enfileirar). |
| `POST /grab` | Idem, e abre o Coletor no app. |
| `POST /media` · `GET /media` | Mídias detectadas por aba (HLS/DASH/vídeo). |

Na coleta, a extensão envia o **HTML já renderizado** da aba — o app não precisa
rebaixar a página, então o conteúdo montado por JavaScript e o que está atrás de
login também são vistos.

### Segurança

- O servidor escuta **apenas em 127.0.0.1**; nada entra pela rede.
- Rotas que alteram estado **recusam requisições de páginas comuns** (origem
  `http(s)://`). Só passam extensões (`chrome-extension://`, `moz-extension://`),
  chamadas sem origem (bookmarklet) ou quem apresentar o token — um site aberto
  não consegue enfileirar downloads no seu computador.
- Token opcional em **Configurações → Integração**, guardado cifrado em repouso.
- Esquemas perigosos (`javascript:`, `data:`, `file:`, `blob:`) são descartados
  em qualquer caminho de entrada.
