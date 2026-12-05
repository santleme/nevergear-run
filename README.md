# nevergear-run

Detector de corrida no lugar com uma webcam comum, vendo só a parte de cima do corpo
(ombros obrigatórios; cabeça e quadril ajudam). Roda no navegador com MediaPipe Pose.

Requer **Node 24.x** (os scripts `.ts` usam type-stripping nativo).

```bash
npm install
npm run dev             # http://localhost:5173
npm run preview         # serve dist/ com o relay local de sala
npm run typecheck       # checa src/ (navegador) e server/tests/scripts (Node)
npm test
npm run validate        # checa os critérios geométricos da trilha, sem navegador
npm run build           # copia o runtime WASM, confere SHA256SUMS, typecheck e bundle
npm run replay -- gravacao.json
npm run simulate-trail  # balanceamento dos NPCs da trilha
```

`predev` e `prebuild` executam `scripts/copy-wasm.mjs`, que copia `vision_wasm_internal.{js,wasm}`
de `@mediapipe/tasks-vision` para `public/mediapipe/wasm/` e valida os modelos em
`public/mediapipe/models/SHA256SUMS`.

## Navegador e gravações

- Requer contexto seguro (`http://localhost` ou HTTPS) para `getUserMedia` e suporte a
  `HTMLVideoElement.requestVideoFrameCallback`.
- O MediaPipe tenta o delegate **GPU** primeiro e cai para **CPU** (com aviso no console) se a
  inicialização WebGL falhar.
- `?model=lite` usa o modelo menor (`pose_landmarker_lite`).
- Gravações longas são divididas em partes de uns 100 MB no formato
  `{ "label": string, "frames": [{ "snapshot": PoseSnapshot }] }`, cada uma com link para baixar
  e botão para remover da memória (elas somem se a página for fechada); o `replay` trata cada
  parte como uma gravação separada.
- O MediaPipe tenta enviar métricas de uso ao Google; a política `connect-src 'self'` em
  `index.html` (e `connect-src 'self' blob: data:` em `game.html` e `showcase.html`, para texturas
  embutidas nos arquivos GLB/GLTF locais) bloqueia envios externos.

## Trilha 3D (`/game.html`)

Volta fechada de 1300 m em escala real: praça, ponte vermelha, mata, túnel, mirante e descida
costeira. Levantar os dois braços faz o avatar comemorar; ao cruzar a volta (ou em "Encerrar
corrida") aparece o resumo, separando o medido do estimado.

- `?s=250` ou `?trailPreview=1`: inspeciona o mapa na câmera do jogador (1–6 zonas, `[` `]` 20 m).
- `?validate=1`: relatório PASS/FAIL completo no navegador, com draw calls e FPS.
- `npm run validate`: os critérios geométricos, sem navegador.

**Sala:** "Entrar na sala" usa um relay no próprio `npm run dev` / `npm run preview` (sala única,
nada é guardado). Cada um envia posição, velocidade, avatar e comemoração a 15 Hz. O relay só aceita
conexões com Host `localhost`, `127.0.0.1` ou `[::1]` (contra DNS rebinding), então outras máquinas
da rede não entram na sala; `npm run dev` só escuta em `localhost`. Não há largada sincronizada nem
hospedagem de produção do relay: a ordem de chegada entre jogadores é a ordem em que cada chegada
alcança o relay. Os rivais só largam quando você começa a correr.

**Voz por proximidade** (`src/voice/`): direto entre os navegadores (WebRTC, sem STUN/TURN). Na sala
você só ouve; "Ligar microfone" pede o microfone e "Desligar microfone" ou sair da sala o libera. O
relay só repassa sinais no formato de `VoiceSignal` (`src/voice/types.ts`) e a oferta de quem ainda
não tem posição é ignorada. A voz sai da cabeça de cada corredor e o ouvido segue a câmera. A
distância abafa os agudos. O microfone passa por um passa-altas, pela supressão de ruído RNNoise
(WASM em `AudioWorklet`) e por um compressor; a saída passa por um limitador. Corredores a mais de 22 m deixam de receber e de tocar áudio até voltarem a menos de 18 m,
sem fechar a conexão. Use fones para evitar microfonia.

## Comparador de assets (`/showcase.html`)

Palco 3D isolado para comparar amostras CC0 de corredores (`?mode=characters`) e árvores
(`?mode=environment`) sob a mesma iluminação e escala, sem webcam nem MediaPipe.

## Como decide

Os ombros sobem e descem juntos a cada passo. Essa oscilação, medida em larguras de ombro e
corroborada por cabeça ou quadril quando visíveis, separa corrida de parado ou de só mexer os
braços. Marcha é percebida pelo balanço lateral. `LocomotionAnalyzer` fornece o rótulo de marcha
(`parado`, `andando`, `correndo`); na trilha 3D (`/game.html`), a velocidade virtual contínua vem
de `ContinuousSpeedEstimator` (`src/detector/continuousSpeed.ts`).

A velocidade virtual é `cadência × comprimento de passada`: a passada vem da cadência sozinha
(curva calibrada de 0,55 m a 1,95 m entre 60 e 300 passos/min, como na corrida real, onde a
passada cresce com a velocidade) e o esforço — velocidade vertical coerente do quique e balanço
de braços — modula esse comprimento em no máximo ±20%. Assim, correr mais rápido vira andar
mais rápido de forma monotônica, e quicar alto devagar nunca ganha de quem corre rápido e
eficiente. O canal legado `sprintSpeed01` segue a mesma ideia: a curva por cadência agora vai
até 320 passos/min em vez de saturar em 200. Detalhes e limites em
[`docs/research/continuous-speed-estimation.md`](docs/research/continuous-speed-estimation.md).

## IA da trilha

`src/trail/` contém a simulação independente dos NPCs de corrida em trilha (rivais, figurantes e
torcida), sem camada de renderização; veja [`src/trail/README.md`](src/trail/README.md).

## Limites

- É corrida no lugar.
- Os limiares foram ajustados nas gravações de um único jogador.
- A margem para detectar marcha é estreita.
- O tronco não diz qual é a perna esquerda ou direita.

## Origem e licenças

`src/detector/` e boa parte dos testes vêm de
[santleme/nevergear](https://github.com/santleme/nevergear), commit `e41f735`, sem mudar limiares.
Aqui há correções que o original não tem: fim da corrida ao passar a andar rápido, pulo no meio
de uma corrida percebida pelos joelhos e marcha com a cabeça aparecendo de forma intermitente.
`src/pipeline.ts` é o trecho de locomoção do `ActionPipeline` de lá.
Os modelos em `public/mediapipe/models/` são do MediaPipe (Google, Apache-2.0 — cópia da licença
em [`public/mediapipe/models/LICENSE-APACHE-2.0`](public/mediapipe/models/LICENSE-APACHE-2.0)).

Personagens e cenário da trilha são da [Kenney](https://kenney.nl) (CC0); origens em
[`public/assets/kenney/`](public/assets/kenney/).
