# Estimação contínua de velocidade virtual em corrida/marcha no lugar — viabilidade técnica e científica

Pesquisa sobre o algoritmo proposto de oito componentes (normalização, filtro passa-banda,
autocorrelação, freio por RMS, fórmula de velocidade, aceleração RMS, optical flow de ROI e
dinâmica assimétrica). Documento histórico de pesquisa; a implementação em produção posterior está
em `src/detector/continuousSpeed.ts`.

**Convenção de evidência**: cada afirmação é marcada como
[primária] (documentação oficial, artigo revisado por pares ou código-fonte),
[medição] (benchmark/simulação executada nesta pesquisa, metodologia descrita no texto),
[inferência] (raciocínio técnico a partir das fontes) ou
[heurística] (sem validação direta encontrada; exige calibração empírica).

---

## 1. Resumo executivo

1. **O algoritmo é implementável e computacionalmente trivial na parte de sinal** — filtros,
   autocorrelação e correlação cruzada de ROI custam microssegundos por frame em JavaScript
   [medição]. O gargalo do sistema continua sendo o próprio MediaPipe (7–15 ms/frame em desktop)
   [primária] e a câmera (30 fps típico).
2. **Não existe velocidade locomotora real em corrida no lugar**: velocidade = cadência ×
   comprimento de passada e a passada é zero por definição. O que se pode estimar é um
   *proxy de esforço* (cadência, amplitude vertical, trabalho vertical, balanço de braços).
   "Velocidade virtual" é um constructo de game design — mas com precedentes diretos na
   literatura de locomoção em RV, que usa exatamente cadência × amplitude ou cadência² × altura
   [primária].
3. **O achado mais importante da pesquisa**: o MediaPipe PoseLandmarker a partir da versão
   1.2.3 aplica automaticamente um filtro One Euro adaptativo (modo VIDEO/LIVE_STREAM com
   `numPoses: 1`) [primária, verificado no código-fonte do grafo e no binário wasm do projeto].
   Simulação com os parâmetros exatos do filtro mostra que ele **atenua a amplitude do bounce
   de forma dependente de amplitude e frequência**: uma oscilação pequena (0,5% da altura da
   imagem) a 3,5 Hz sobrevive com apenas ~51% da amplitude; a mesma oscilação grande (4%)
   sobrevive com ~96% [medição]. Isso corrói justamente o termo `RMS(y)` da fórmula de
   velocidade e comprime a faixa dinâmica no regime de marcha leve — é o argumento mais forte
   a favor do optical flow de ROI (item 7 da proposta) e contra depender só da amplitude de landmarks.
4. **A frequência (cadência), não a amplitude, é a grandeza mais confiável**: na literatura de
   vídeo, cadência é consistentemente o parâmetro mais robusto (erro ~1,6 passo/min, ICC até
   >0,97), enquanto parâmetros espaciais (comprimento de passo, velocidade) degradam com
   geometria de câmera [primária]. A autocorrelação é método clássico e validado para
   periodicidade de marcha (Moe-Nilssen 2003/2004) [primária].
5. **Os ICCs 0,74–0,95 são plausíveis mas NÃO transferíveis**: vêm de estudos em esteira, com
   corpo inteiro visível, filmagem lateral a 240 fps, medindo tempos de contato/voo/passo —
   não corrida no lugar, não webcam frontal de tronco [primária]. Não existe validação
   publicada de cadência/velocidade para corrida no lugar por webcam frontal só de tronco.
6. **Os limiares concretos (0,7–4,5 Hz, buffer 1,5 s, P>0,55/0,3, tau 0,25/0,5 s) são
   heurísticas sem lastro direto na literatura** e precisam de calibração nas gravações do
   projeto — com dois problemas estruturais identificados: o buffer de 1,5 s deixa só ~12
   pares de amostras no atraso máximo de 1,2 s (estimativa ruidosa), e a banda superior de
   4,5 Hz corta a frequência fundamental de bounce de tiros acima de 270 spm, enquanto o
   próprio projeto admite passos até ~340 spm [inferência a partir do código existente].
7. **Há ambiguidade física real entre frequência de passo e de passada**: o bounce vertical
   oscila na frequência de passo (spm/60 Hz), mas o sway lateral e a alternância dos braços
   oscilam na frequência de passada (metade) [primária]. Canais diferentes carregam fundamentais
   diferentes — a fusão precisa decidir explicitamente o que é passo e o que é passada, sob
   pena de travar na frequência errada.
8. **Recomendação de MVP**: cadência contínua por autocorrelação do bounce + RMS de velocidade
   vertical como freio + mapeamento cadência→velocidade com termo de amplitude *calibrado por
   pessoa* (como já faz a literatura de RV), dinâmica assimétrica simples. Optical flow de ROI
   como segunda fase, apenas se a atenuação do One Euro se confirmar nas gravações reais.

---

## 2. Evidências por tópico

### 2.1 Validação de cadência/velocidade por pose 2D — os ICCs 0,74–0,95 são plausíveis?

**Plausíveis como faixa publicada, mas o contexto é outro.** Os estudos relevantes:

- **Young et al. 2023** (*Sensors* 23(2):696): app de smartphone com BlazePose para análise de
  marcha de corrida, validado contra Vicon (padrão-ouro). ICC(2,1) > 0,75 ("bom") a > 0,90
  ("excelente") em todos os desfechos; erro médio temporal 0,01–0,014 s. **Contexto**: 31
  corredores em **esteira**, filmados a **240 fps** por iPhone 13, de **lado e de costas**,
  corpo inteiro, medindo tempo de contato, tempo de voo, tempo de passo, ângulo de joelho e
  local de pisada. O próprio estudo reporta discrepâncias no pé direito por oclusão [primária].
- **Molteni & Andreoni 2025** (*Bioengineering* 12(4):424, OpenPose vs. sistema optoeletrônico):
  cadência com ICC > 0,974 e erro absoluto de 1,63 passo/min; velocidade média com erro de
  0,16 m/s — em **caminhada** de 20 sujeitos, corpo inteiro, vista lateral [primária].
- **Ota et al. 2021** (*verification of OpenPose gait analysis*, PubMed 33636458): ICCs bons a
  excelentes para ângulos no plano sagital em esteira; frontais ruins [primária].
- **Estudo de geometria de câmera** (*Effects of viewing geometry…*, 2026): cadência mostrou
  viés pequeno e alta consistência em várias geometrias — "mais robusto que parâmetros
  espaciais"; comprimento de passo e velocidade foram sensíveis à perspectiva, com vistas
  diagonais e **frontais** reduzindo concordância [primária].
- **Estudo single-iPad frontal** (*PLOS ONE* 2025, comparação single vs. multi-câmera):
  correlações repetidas bem mais fracas — cadência r_rm = 0,446, velocidade r_rm = 0,588;
  confiabilidade teste-reteste ICC 0,499–0,862 [primária].

**Síntese**: (a) cadência é o parâmetro mais robusto em todos os estudos; (b) os ICCs altos
(0,74–0,95+) aparecem em condições ideais — corpo inteiro, vista sagital, alta taxa de quadros,
movimento translacional real; (c) **nenhum estudo publicado valida corrida no lugar filmada de
frente, só com tronco, por webcam comum** — que é o regime do projeto. Os números citados são
portanto transferíveis no máximo como *plausibilidade para a cadência*, não como evidência de
que amplitude ou velocidade sairão com essa qualidade [inferência].

Existe validação específica de corrida no lugar com wearables — e ela é um aviso: o Garmin
Running Dynamics Pod e um sistema MoCap **falharam** em medir tempo de contato correndo no
lugar (viés de 11,5 ms a −81,5 ms contra plataforma de força), porque os algoritmos foram
desenvolvidos para corrida translacional — "wearables desenvolvidos para corrida normal não
podem ser assumidos válidos para corrida no lugar" (*Sensors* 23(16):7155) [primária].

### 2.2 Limitações físicas: o que é impossível medir e o que é estimável

**Velocidade locomotora real é estruturalmente indefinida no lugar.** A relação fundamental é
v = f_passo × l_passo (frequência de passo vezes comprimento de passo) — usada explicitamente
como base dos sistemas de walking-in-place em RV (GUD-WIP) [primária]. Em corrida no lugar,
l = 0 por definição: não há grandeza física que conecte o movimento a uma velocidade de
translação. A biomeânica confirma que os dois movimentos são parentes mas distintos:

- A força horizontal é muito reduzida no lugar, mas o padrão de força vertical é similar, com
  picos verticais 4–6× maiores que os horizontais na locomoção normal (revisão no artigo de
  exergame de Ebert et al., CHI 2019) [primária].
- Corrida no lugar auto-selecionada em adultos de meia-idade sai a **~172 spm**; ultra-slow
  jogging prescrito a 180 spm — com estratégia de pouso mais fletida e demanda articular
  distinta da corrida convencional (Hsieh et al. 2026, BMC Sports Sci Med Rehabil) [primária].
- A oscilação vertical do centro de massa na corrida translacional é ~6–10 cm e **não é
  função fixa da velocidade** — varia com economia de corrida, cadência escolhida e indivíduo
  (síntese de biomeânica de van Oeveren et al. 2021; meta-análise de economia de corrida
  acha correlação moderada r = 0,35 entre oscilação vertical e custo energético) [primária].

**Consequência**: no lugar, cadência e amplitude vertical são graus de liberdade *voluntários e
independentes* — o jogador pode quicar muito devagar ou pouco rápido. Não há vínculo físico
(eixo de translação) que os acople. O que é estimável com honestidade [inferência]:

1. **Frequência de passo/passo** (cadência) — grandeza temporal, robusta, validável.
2. **Amplitude vertical e de braços** — proxy de esforço, dependente de enquadramento e de
   normalização, vulnerável à suavização adaptativa do MediaPipe (ver 2.5).
3. **Periodicidade/regularidade** — qualidade do ritmo, útil como porta de confiança
   (mesmo papel da step/stride regularity de Moe-Nilssen).
4. **Derivadas de esforço** (freio rápido por queda de RMS) — detecção de parada.

A "velocidade virtual" resultante é uma **função de utilidade de game design** que deve ser
monotônica em esforço e estável — não uma estimativa de uma grandeza física escondida
[inferência]. Isso não é um defeito: é exatamente o que os sistemas de locomoção em RV fazem
(ver 2.4).

### 2.3 Cadência × amplitude vs. cadência × passada fixa — e a literatura de walking-in-place

A pergunta "é melhor cadência × amplitude/energia que cadência × passada fixa?" tem resposta
empírica indireta na literatura de locomoção virtual, que há 15 anos resolve o mesmo problema
(como transformar passos no lugar em velocidade de avatar):

- **GUD-WIP** (Wendt et al.): usa a equação de Dean — v = (f/0,157 × h/1,72)² — velocidade
  proporcional ao *quadrado* da frequência de passo vezes altura do usuário. Ou seja, nem na
  caminhada real a passada é fixa: ela cresce com a cadência. Nota: a equação de Dean é para
  **caminhada**, não corrida [primária].
- **WIP com rastreamento posicional** (Lee, Ahn & Hwang 2018, *Sensors*): velocidade virtual inicial
  de cada passo interpolada linearmente a partir da **amplitude vertical do HMD** (pico alto −
  pico baixo) combinada ao intervalo entre passos — precedente direto de `f × (Lmin + k·amplitude)`
  [primária].
- **SHeF-WIP** (2022, arXiv 2205.04845): multiplica a velocidade de GUD-WIP pela **altura do
  passo** (step height) medida em tempo real — de novo amplitude modulando velocidade
  [primária].
- **Hanson et al. 2019** (IEEE VR): mostra que mapeamento quadrático cadência→velocidade
  melhora com **calibração individual** (medir 3 pares cadência/velocidade por pessoa)
  [primária].
- Ebert et al. (CHI 2019, exergame Jump&Run): reforça a necessidade de **calibração por
  usuário** da faixa cinemática (10 s de corrida no lugar do mínimo ao máximo) [primária].

Evidência fisiológica de que amplitude carrega informação de esforço: oscilação vertical maior
associa-se a maior custo energético (r = 0,35, evidência moderada, meta-análise de running
economy) [primária]; exergames de corrida estacionária (Wii Fit Free Run) usam a distância
virtual do jogo — essencialmente cadência medida por acelerômetro — como medida de intensidade,
classificada de moderada a vigorosa em METs [primária].

**Síntese**: cadência × amplitude tem mais precedente publicado do que cadência × passada fixa
para movimento no lugar — mas **nenhum dos trabalhos valida a fórmula como estimativa de
velocidade real**; validam como controle de locomoção virtual confortável/natural. A forma
v = G·f·(Lmin + k1·RMS(y) + k2·RMS(braços)) é uma heurística de desenho com precedentes
qualitativos, cujos coeficientes não existem na literatura: exigem calibração empírica e,
idealmente, por usuário [inferência/heurística].

### 2.4 Faixas de frequência, buffer e limiares — base ou calibração?

**Banda 0,7–4,5 Hz.** Em unidades de passo: a fundamental de bounce vertical ocorre na
frequência de passo (spm/60). Dados de referência: marcha/caminhada ~70–130 spm (1,2–2,2 Hz)
[primária — CADENCE-Adults: 100 spm ≈ intensidade moderada, 130 spm ≈ vigorosa, transição
andar→correr]; corrida no lugar auto-selecionada ~172 spm (2,9 Hz) e USJ 180 spm (3,0 Hz)
[primária — Hsieh 2026]; sprint no lugar no próprio projeto é admitido até ~340 spm
(5,7 Hz — `MIN_STEP_INTERVAL_MS = 175` em `bounce.ts`). Consequências [inferência]:

- A banda cobre com folga marcha e corrida moderada (até 270 spm = 4,5 Hz).
- **Sprint acima de 270 spm tem a fundamental de bounce fora da banda** — ou se aceita o corte
  (a amplitude útil cai mesmo) ou se sobe a borda para ~6 Hz. Como Nyquist a 30 fps é 15 Hz,
  não há problema de amostragem.
- Na borda inferior: marcha lenta a 80 spm tem fundamental de bounce em 1,33 Hz (dentro), mas
  os canais de sway/braços estão na frequência de **passada** (metade): 0,67 Hz — **abaixo do
  corte de 0,7 Hz**. O passa-alta de 0,7 Hz atenua justamente os canais laterais/braços na
  marcha lenta, que é onde eles mais importam (o README do projeto nota que marcha é percebida
  pelo balanço lateral). Considerar baixar o corte para ~0,5 Hz [inferência].
- O filtro causal Butterworth 2ª ordem HP+LP (0,7–4,5 Hz) introduz atraso de grupo calculado
  de ~80–115 ms na faixa de 2–3 Hz e ~300 ms em 1 Hz [medição própria — cálculo numérico da
  resposta em frequência via transformação bilinear]. Pequeno frente aos taus de dinâmica, mas
  soma-se à latência total na borda inferior da banda.

**Buffer de 1,5 s e atrasos 0,22–1,2 s.** Dois fatos de literatura: (a) para estimar frequência
de passo por autocorrelação/PSD a partir de acelerômetro de tronco, janelas maiores melhoram a
acurácia em velocidades baixas, recomendando-se **mínimo de 4 s** para caminhada lenta — em
cadências altas janelas curtas bastam (Punt et al., "Accuracy of Estimates of Step Frequency
From a Wearable Gait Monitor", J. Mobile Technology in Medicine 2015) [primária]; (b) o método clássico de Moe-Nilssen usa
janelas com muitos ciclos para extrair regularidade de passo/passada [primária]. Problema
estrutural da proposta [inferência]: na grade de 40 Hz, 1,5 s = 60 amostras; no atraso máximo
de 1,2 s restam apenas 0,3 s de sobreposição = **12 pares** para a correlação normalizada —
estimativa de variância alta. A 1,3 Hz (marcha lenta), 1,5 s cobre apenas ~2 ciclos. O projeto
já lida com isso em `periodicity.ts` com janela de 1,8 s, verificações de cobertura de pares
(mínimo de 35%) e estacionaridade por metades — evidência interna de que essas salvaguardas são
necessárias. Sugestão neutra: limitar o atraso máximo a ~50–60% da janela ou alongar o buffer
para 2–2,5 s aceitando mais latência de preenchimento [inferência].

**Limiares P > 0,55 / 0,3.** Não há limiar publicado para periodicidade de bounce derivado de
pose. Na acelerometria, regularidade de passo saudável costuma sair alta (coeficiente no primeiro
pico da autocorrelação frequentemente 0,5–0,9 dependendo de eixo e população — Moe-Nilssen &
Helbostad 2004) [primária quanto ao método; inferência quanto à transferência]. Os limiares são
portanto [heurística] — a calibração deve vir das gravações do projeto, como já acontece com
`minR1 = 0,65` em `periodicity.ts`. P serve bem como **porta multiplicativa suave** G(P)
(não como veredito binário), porque é estável dentro de uma corrida contínua [inferência].

### 2.5 MediaPipe PoseLandmarker: suavização temporal, jitter e latência — documentado

Esta é a parte com melhor evidência primária da pesquisa, verificada em três níveis:

1. **Documentação oficial**: modo VIDEO faz "synchronous tracking across decoded video frames";
   o tracking evita rodar o detector de pose a cada frame, reduzindo latência
   (developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker). Opções expostas:
   `minPoseDetectionConfidence`, `minPosePresenceConfidence`, `minTrackingConfidence` — esta
   última controla o limiar de similaridade (IoU de retângulos) para manter o tracking, não a
   suavização [primária].
2. **Código-fonte do grafo** (mediapipe master, `pose_landmarker.cc` + `pose_landmarker_graph.cc`
   + `pose_landmarks_detector_graph.cc`): `use_stream_mode` é ligado quando `running_mode != IMAGE`;
   com `num_poses == 1` isso ativa `smooth_landmarks`, que aplica `SmoothLandmarks` com
   **OneEuroFilter de parâmetros min_cutoff = 0,05, beta = 80, derivate_cutoff = 1,0** para
   landmarks normalizados (e 0,1/40/1,0 para world landmarks), mais suavização de visibilidade
   com passa-baixa α = 0,1. O comentário do código quantifica: alpha ~0,01 quando o landmark
   está parado (suavização pesadíssima), ~0,94 quando se move rápido [primária].
3. **Binário wasm do próprio projeto** (`@mediapipe/tasks-vision@1.2.3`, já em uso):
   contém `LandmarksSmoothingCalculator`, `OneEuroFilter`, `VelocityFilter` e os nomes de campo
   `min_cutoff`/`one_euro_filter` — a suavização está compilada no que o projeto roda hoje
   [primária — verificação por strings do binário].
   Contexto histórico: as versões tasks 0.10.x **não tinham** suavização e o jitter foi amplamente
   reportado (issues #4507, #4715); o mantenedor confirmou a reintrodução do filtro na 1.2.3,
   automática em VIDEO/LIVE_STREAM com numPoses=1 [primária — GitHub].

**Consequência quantificada para o algoritmo** [medição própria — implementação do One Euro com
os parâmetros exatos do grafo, senoides a 30 Hz]: o filtro adaptativo atenua a amplitude de uma
oscilação de forma **dependente de amplitude e frequência** — quanto menor e mais rápida a
oscilação, maior a atenuação:

| amplitude (norm.) | 1,5 Hz | 2,5 Hz | 3,5 Hz |
|---|---|---|---|
| 0,005 | ~96% | ~73% | **~51%** |
| 0,010 | ~101% | ~90% | ~74% |
| 0,020 | ~102% | ~98% | ~88% |
| 0,040 | ~102% | ~99% | ~96% |

(percentuais de amplitude preservada; ruído de jitter de ±0,002 não muda o quadro; world
landmarks se comportam parecido em metros: 1 cm a 2,5 Hz → ~90%, 6 cm → ~99,5%).

Três implicações [inferência]: (a) a compressão é **não-linear e regressiva** — o regime de
marcha leve/bounce pequeno é o mais esmagado, exatamente onde o termo `k1·RMS(y)` deveria
discriminar; (b) a atenuação cresce com a frequência, o que **inverte parcialmente** o efeito
esperado "mais rápido → mais esforço" na componente de amplitude; (c) como o filtro é adaptativo
ao movimento, a relação entrada→saída nem sequer é uma função fixa — calibração por gravação é
possível, mas a curva de resposta depende do comportamento do usuário. Isso não inviabiliza o
RMS de amplitude, mas limita sua resolução e reforça o caso do canal óptico (item 7) ou do uso
de worldLandmarks, que têm escala métrica e parâmetros de suavização diferentes [inferência].

**Jitter**: não há especificação oficial de jitter temporal. Medição independente em pipeline
RGB-D reporta jitter inter-frame médio de ~5 mm para BlazePose (jitter articular L2 após remover
trajetória do centro de massa) e latência de ~23 ms/frame numa Jetson Orin [primária —
annals-csis 2025]. Erro absoluto 2D de estimadores mononculares fica em dezenas de mm
(72–122 mm MPJPE numa avaliação clínica de 18 modelos, Sci. Rep. 2025) [primária].

**Latência/throughput**: o paper BlazePose GHUM (arXiv 2206.11678, Tabela 2) mede **no navegador**
(Chrome, MacBook Pro 2017): Lite 13 ms, Full 15 ms, Heavy 29 ms; desktop i9+GTX1070: 7–10 ms;
input dos modelos é 256×256. Ou seja: a 30 fps de câmera (33 ms/frame) o modelo Full consome
cerca de metade do orçamento de frame em hardware de 2017 — o pipeline roda a tempo, mas sem
folga para desperdiçar [primária]. A documentação recomenda parear VIDEO com
`requestAnimationFrame` processando só o frame mais recente [primária].

**worldLandmarks**: coordenadas 3D em **metros** com origem no ponto médio do quadril
[primária — documentação oficial]. Em princípio dispensam normalização por largura de ombro
para o eixo vertical — mas a escala é inferida pelo modelo (GHUM), com MAE 3D de 36–45 mm no
próprio paper, e o enquadramento de só-tronco pode degradar a estimativa de escala por falta de
referências de pernas [inferência]. A normalização por ombros do projeto continua sendo a opção
conservadora para coordenadas de imagem.

### 2.6 ROI 48×48/64×64 + correlação cruzada 1D subpixel no browser

**Custo de processamento: desprezível** [medição própria — Node 24, mesmo motor V8 do Chrome]:
conversão grayscale + projeção vertical de 64×64 + correlação cruzada com 17 atrasos +
busca de pico: **~8 µs/frame** (0,017 ms). Mesmo com overhead generoso de gerenciamento de
buffers, a matemática fica duas ordens de grandeza abaixo do orçamento de 0,5 ms. Não precisa
de WebAssembly nem WebGL/WebGPU para a matemática; JS puro basta [inferência].

**O custo real está na aquisição dos pixels, não na matemática.** Caminhos, com evidências:

- **`new VideoFrame(videoElement)` + `copyTo(buffer, {rect})`**: o construtor aceita
  `HTMLVideoElement` e é Baseline desde set/2024 (todos os motores); `copyTo` aceita retângulo
  arbitrário e formato RGBA — copia só o ROI direto para um ArrayBuffer, sem canvas
  [primária — MDN/WebCodecs]. Disponível também em workers. Ressalva: `format`/`colorSpace` do
  `copyTo` são partes "com suporte variável" segundo a própria MDN; e a conversão de formato do
  vídeo (tipicamente I420) para RGBA é custo pequeno para 16 KB de ROI [inferência].
  `MediaStreamTrackProcessor` **não** é caminho confiável cross-browser (Chrome expõe versão
  própria na main thread; spec exige worker; Safari 18+/Firefox seguem a spec) [primária — MDN
  e blog Mozilla].
- **Canvas 2D + `getImageData`**: universal. A armadilha documentada: em canvas acelerado por
  GPU, readback é síncrono e custa "vários ms" — tfjs mediu ~20 ms → 6–10 ms com
  `willReadFrequently: true` para imagens de 125–513 px; maplibre mediu ~8 ms → ~2 ms
  [primária — PRs tfjs#6445, maplibre#1808, ambos com medições]. Esses números são para canvas
  completos; para um canvas de trabalho de 64×64 CPU-backed (`willReadFrequently`), o readback
  é memcpy de 16 KB — sub-milissegundo com folga, mas o `drawImage` de escala/crop do vídeo
  pode envolver cópia GPU→CPU do frame dependendo do pipeline de decode [inferência]. Conclusão
  honesta: < 0,5 ms/frame é **plausível mas não garantido** — medir no hardware alvo; o projeto
  já tem infraestrutura de gravação que permite instrumentar isso [inferência].
- **OffscreenCanvas em worker**: amplamente disponível desde mar/2023, desacopla o trabalho da
  thread principal [primária — MDN]. Útil se a extração competir com o render do jogo, mas
  provavelmente desnecessário dado o custo medido.
- WebGL `readPixels`/WebGPU: mesma classe de problema de sincronização GPU→CPU, sem vantagem
  para ROIs minúsculos [inferência].

**Correlação cruzada 1D vertical**: técnica padrão de estimação de deslocamento por bloco.
Interpolação parabólica do pico é o método subpixel mais difundido, com resolução típica de
0,05–0,1 unidades de amostragem em condições boas — mas enviesada quando a razão taxa de
amostragem/frequência central é baixa (Lai & Torp, IEEE UFFC 1999; Céspedes et al. 1995)
[primária]. Para deslocamento *relativo* frame a frame (que é o uso aqui), o viés é
essencialmente monotônico e cancela em série temporal [inferência]. Deslocamentos esperados:
bounce de 3 cm a 2,5 Hz com escala típica de webcam (~400 px/m no tronco) dá velocidade de pico
~190 px/s ≈ **6 px/frame a 30 fps** — dentro de uma janela de busca de ±8–16 px, e ordens de
grandeza acima do jitter residual subpixel da correlação [inferência].

**Riscos específicos do canal óptico** [inferência]: (a) os braços cruzam o tronco durante o
movimento — um ROI de peito/ombros contaminado por antebraços quebra a rigidez assumida pela
correlação; convém ROI alto (ombros/base do pescoço) ou máscara; (b) depende de textura/iluminação
(camisa lisa escura em fundo estático pouco texturizado degrada a correlação); (c) mede movimento
de imagem verdadeiro — o que é justamente a vantagem: não passa pelo filtro adaptativo do
MediaPipe nem pela quantização de 256×256 do modelo; (d) o ROI precisa ser ancorado a cada
frame (posição dos ombros do pose, aceitando seu jitter de posição absoluta — que é menor que o
erro de pequenas oscilações porque erros lentos de centro não entram na correlação de
deslocamento curto).

### 2.7 Custo computacional total da matemática de sinal — estimativa de operações/frame

Medições diretas em V8 (Node 24.x, mesma engine JIT do Chrome) [medição]:

| componente | operações teóricas | medido |
|---|---|---|
| Passa-banda Butterworth 2ª ordem (HP+LP em cascata, 2 biquads) × 3 canais | ~30 mult-adds/frame total | ~0,23 µs/frame |
| Autocorrelação normalizada, 1 canal: janela 60 amostras × 40 atrasos | ~1.100 mult-adds × 3 canais | ~1,2 µs/canal |
| RMS janelas 0,3 s, derivadas, dinâmica assimétrica | dezenas de ops | < 0,1 µs |
| ROI 64×64: grayscale + projeção + xcorr 17 atrasos | ~6.000 ops | ~8,4 µs |

Total da matemática proposta: **ordem de 15–20 µs/frame** — irrelevante mesmo a 60 fps.
Conclusão: o custo computacional é de fato "baixo" como a proposta assume; o orçamento de frame
é dominado pelo MediaPipe (7–15 ms) e pela aquisição de pixels se o canal óptico for adotado
[medição/inferência]. Não há justificativa de desempenho para WebAssembly neste pipeline — a
complexidade de build superaria o ganho [inferência].

### 2.8 Dinâmica assimétrica (tau_up 0,25 s, tau_down 0,5 s, parada rápida)

Heurística de game feel sem literatura direta [heurística] — mas consistente com o que o projeto
já faz (`COAST_HALF_LIFE_MS = 150`, holds de 300 ms em `bounce.ts`/`cadenceTracker.ts`) e com a
física do problema: subir rápido demais falsifica aceleração por ruído; descer rápido demais
corta a corrida em solavancos naturais de ritmo irregular [inferência]. Três observações
temporais [inferência, com medição própria do atraso de grupo]: (a) o passa-banda causal soma
~80–115 ms de atraso de grupo em 2–3 Hz antes de qualquer dinâmica — a resposta efetiva de
subida é tau_up + atraso do filtro + latência de janela da autocorrelação (que precisa de ~1
ciclo novo para mover o pico); (b) o freio por RMS em janela de 0,3 s (item 4 da proposta) é o
único elemento com banda temporal compatível com "parada rápida" — a autocorrelação nunca será
rápida (precisa de ciclos para morrer); (c) `a_rms ≈ 2πf·v_y_rms` é **exata** para senoide pura
(demonstração algébrica direta: y = A·sin ωt ⇒ v_rms = Aω/√2, a_rms = Aω²/√2) e **subestima** a
aceleração quando há harmônicos (cada harmônico n contribui com peso n² maior na aceleração que
na velocidade) — porém, como o passa-banda 0,7–4,5 Hz já remove os harmônicos da fundamental de
corrida (5–9 Hz ficam fora da banda), dentro do pipeline o sinal é quase senoidal e a
aproximação é boa; o objetivo de evitar segunda derivada de dados ruidosos é correto e padrão
em processamento de sinais biomédicos [inferência].

---

## 3. Viabilidade de implementação no projeto nevergear-run

O que já existe e se encaixa:

- `periodicity.ts` já implementa autocorrelação normalizada em grade uniforme de 40 Hz com
  tolerância a buracos de frames — é exatamente o motor do item 3 da proposta, com salvaguardas
  mais sofisticadas que as propostas (cobertura de pares, verificação de harmônico e de
  estacionaridade). Reusar, não reescrever [inferência a partir do código].
- `cadenceTracker.ts` já produz `cadenceSpm` contínuo e `speed01` com fontes de medição
  rotuladas — a proposta é essencialmente **trocar o mapa escada/degrau atual por um mapa
  contínuo** f × amplitude. Os pontos de ancoragem atuais vêm de CADENCE-Adults (100 spm
  moderado; transição ~135–140 spm), medidos em locomoção translacional — a transição para
  valores contínuos é mudança pequena e localizada [inferência].
- `createLandmarker.ts` usa tasks-vision **1.2.3** com `runningMode: 'VIDEO'` e `numPoses: 1` —
  ou seja, **a suavização One Euro está ativa hoje** no pipeline (seção 2.5). Toda amplitude
  medida no projeto já é a amplitude pós-filtro. Como os limiares existentes foram calibrados
  nas mesmas condições, isso é consistente — mas qualquer ganho novo (k1) herda a compressão
  não-linear documentada [primária/inferência].
- O projeto roda o landmarker em GPU com fallback CPU e gravações replayáveis — infraestrutura
  ideal para calibrar limiares e validar o efeito da suavização em dados reais [inferência].

Lacunas/conflitos com a proposta:

1. **Enquadramento só-tronco**: a proposta usa "oscilação alternada dos braços" — punhos e
   cotovelos entram e saem do frame e têm visibilidade instável num enquadramento de webcam de
   laptop; o README já documenta que o tronco não distingue pernas. Braços como canal de
   amplitude devem ser tratados como opcionais/degradáveis, não como termo sempre presente
   [inferência].
2. **Ambiguidade passo/passada**: bounce na frequência de passo; sway e braços na de passada.
   Na marcha lenta, o fundamental lateral pode cair abaixo de 0,7 Hz (seção 2.4). Se a
   autocorrelação rodar por canal com a mesma faixa de atrasos, os canais podem travar em
   frequências diferentes entre si — a fusão precisa de uma regra explícita (ex.: a cadência
   final é sempre a frequência de passo; canais a metade da frequência confirmam, não comandam)
   [inferência].
3. **worldLandmarks como alternativa à normalização por ombros**: escala métrica real, mas
   estimada por modelo 3D com MAE 36–45 mm e possivelmente degradada sem pernas visíveis.
   Vale um experimento comparativo barato nas gravações, não uma aposta [inferência].
4. **Optical flow de ROI** é a única parte genuinamente nova de infraestrutura (acesso a pixels
   crus — hoje o projeto aparentemente não lê pixels, só landmarks). Viável, barato em CPU,
   mas é a peça com mais incerteza de integração (caminho VideoFrame vs. canvas, comportamento
   cross-browser) e deveria ser validado por um spike medido antes de entrar no design
   [inferência].

---

## 4. Riscos e limitações

1. **Risco de validade (o maior)**: a fórmula v = G·f·(Lmin + k1·RMS(y) + k2·RMS(braços)) não
   mede nenhuma grandeza física real; dois usuários com esforços metabólicos idênticos podem
   produzir sinais muito diferentes (quica muito vs. quica pouco). Não há validação publicada
   possível contra velocidade real — no máximo contra cadência cronometrada e contra esforço
   percebido/FC. Aceitar isso explicitamente no design (velocidade = score de esforço
   monotônico), ou o projeto afunda em calibração sem critério de verdade [inferência].
2. **Compressão não-linear de amplitude pelo One Euro** (seção 2.5): atenuação de até ~49% em
   bounce pequeno e rápido; dependente de amplitude/frequência; pode gerar curvas de velocidade
   virtual contraintuitivas (andar rápido com bounce baixo sair mais lento que marchar quicando).
   Mitigações: calibrar k1 sobre sinal pós-filtro (status quo), usar worldLandmarks, ou canal
   óptico [medição/inferência].
3. **Exploit/variabilidade comportamental**: como cadência e amplitude são voluntários e
   independentes no lugar, o jogador pode "fazer speed" quicando exageradamente devagar ou
   batendo pé rapidíssimo quase parado. G(P) e o freio por RMS mitigam trapaça acidental, mas
   o sistema mede o que mede — decidir se isso é feature (modos de corrida válidos) ou bug
   [inferência/heurística].
4. **Limiares sem lastro**: P>0,55/0,3, Lmin, k1, k2, taus — todos precisam de calibração por
   gravações multiusuário; hoje os limiares do projeto vêm de um único jogador (README). O
   maior risco de calibração é overfitting a um corpo/enquadramento [heurística — confirmado
   pelo README do projeto].
5. **Borda de banda em sprint (>270 spm)** e **corte de 0,7 Hz na marcha lenta** para canais de
   passada — parâmetros provavelmente errados nas bordas, fáceis de ajustar (seção 2.4)
   [inferência].
6. **Latência de parada**: a autocorrelação precisa de 1,5–2 ciclos para perder o pico — parada
   confiável vem só do RMS/filtro, reforçando a necessidade do freio rápido do item 4 da
   proposta [inferência].
7. **Cross-browser do canal óptico**: `new VideoFrame(video)` é Baseline-2024 mas ainda "newly
   available"; fallback canvas 2D funciona em todo lugar porém com características de custo
   dependentes de GPU/driver [primária/inferência].
8. **Gaze stabilization**: o jogador olhando para a tela estabiliza a cabeça/olhos e reduz o
   bounce do tronco — o projeto já observou isso ("a player watching the screen stabilizes
   their upper body", comentário em `cadenceTracker.ts`). Amplitude de tronco subestima esforço
   de forma dependente da atenção do jogador — mais um argumento para cadência como espinha
   dorsal e amplitude como modulador secundário [primária interna/inferência].

---

## 5. Recomendação de MVP

Sequência em passos pequenos, cada um validável nas gravações existentes (replay):

1. **MVP-1 — velocidade contínua por cadência com modulação de amplitude, sem canal óptico.**
   - Reusar `periodicity.ts` como está (janela 1,8 s, grade 40 Hz) para f contínuo e P.
   - G(P) suave (ex.: rampa linear entre 0,3 e 0,55 em vez de degraus — decisão de design,
     não física [heurística]).
   - v = G(P) · f · (Lmin + k1·RMS(y_filtrado)) **sem braços inicialmente** (canal instável
     no enquadramento) e sem passa-banda novo — avaliar primeiro se o filtro é necessário,
     dado que o pipeline já opera sobre janelas com detrend; a hipótese nula é que o passa-banda
     Butterworth é redundante com o pipeline existente e só adiciona atraso de grupo
     [inferência/heurística].
   - Dinâmica assimétrica igual à proposta (tau_up 0,25 / tau_down 0,5) + freio RMS 0,3 s —
     barato, alinhado com o coast/hold já existente.
   - Calibração de Lmin/k1 por gravação e, se possível, modo de calibração por usuário (10–20 s
     de corrida fraca e forte, como fazem os sistemas de RV) [primária quanto ao precedente].
2. **MVP-2 — experimento de dados (não-produção)**: medir nas gravações a atenuação real do
   One Euro comparando amplitude de bounce em landmarks vs. amplitude estimada por ROI óptico
   offline; medir também worldLandmarks vs. normalização por ombros. O resultado decide se o
   canal óptico entra no design ou é descartado [inferência].
3. **MVP-3 — canal óptico** (somente se MVP-2 mostrar compressão grande): ROI de 64×64 sobre
   ombros/base do pescoço via `new VideoFrame(video)` + `copyTo(rect)` com fallback canvas 2D
   `willReadFrequently`; projeção vertical + xcorr ±8 px + interpolação parabólica; usar como
   fonte alternativa do sinal y (mesmo downstream de filtro/autocorrelação — o resto do
   pipeline não muda) [inferência].
4. **Não fazer no MVP**: WebAssembly/WebGL para matemática (desnecessário — custos medidos em
   µs), segunda derivada para aceleração (ruim em ruído), limiares universais de amplitude
   sem calibração por pessoa [inferência].

Critério de suporte empírico por trás dessa ordem: a cadência é a única grandeza com validação
externa robusta (seção 2.1); amplitude é válida como modulador mas comprimida pelo filtro
(seção 2.5); a parte óptica é a de maior incerteza de integração com menor risco de CPU
(seções 2.6–2.7).

---

## 6. Referências

**MediaPipe / pose estimation (fontes primárias)**

1. Pose Landmarker — Google AI Edge for Developers (modos VIDEO/LIVE_STREAM, opções, world landmarks em metros):
   https://developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker
2. Pose landmark detection guide for Web:
   https://developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker/web_js
3. Código-fonte do grafo — suavização automática em stream mode com num_poses==1
   (`pose_landmarker_graph.cc`, linhas ~318–326): https://github.com/google-ai-edge/mediapipe/blob/master/mediapipe/tasks/cc/vision/pose_landmarker/pose_landmarker_graph.cc
4. Código-fonte — parâmetros do OneEuroFilter (min_cutoff 0,05, beta 80, derivate_cutoff 1,0;
   world 0,1/40/1,0) e SmoothLandmarksVisibility α=0,1 (`pose_landmarks_detector_graph.cc`, linhas ~770–817):
   https://github.com/google-ai-edge/mediapipe/blob/master/mediapipe/tasks/cc/vision/pose_landmarker/pose_landmarks_detector_graph.cc
5. `use_stream_mode = running_mode != IMAGE` (`pose_landmarker.cc`, linhas ~114–115):
   https://github.com/google-ai-edge/mediapipe/blob/master/mediapipe/tasks/cc/vision/pose_landmarker/pose_landmarker.cc
6. Issue #4507 — jitter das versões tasks 0.10.x, ausência de smoothing e confirmação do
   mantenedor de reintrodução na 1.2.3: https://github.com/google-ai-edge/mediapipe/issues/4507
7. Issue #4715 — jitter no PoseLandmarker e orientação de usar timestamps de frame:
   https://github.com/google-ai-edge/mediapipe/issues/4715
8. Bazarevsky et al. 2020 — BlazePose: On-device Real-time Body Pose tracking (>30 fps Pixel 2):
   https://arxiv.org/abs/2006.10204
9. Grishchenko et al. 2022 — BlazePose GHUM Holistic (Tabela 2: 13/15/29 ms Lite/Full/Heavy no
   Chrome; 7–10 ms desktop; input 256×256; MAE 3D 36–45 mm): https://arxiv.org/abs/2206.11678
10. Jitter/latência medidos de BlazePose em pipeline RGB-D (~5 mm jitter inter-frame, ~23 ms/frame
    Jetson Orin): https://doi.org/10.15439/2025f6822
11. Avaliação clínica de estimadores mononculares (2D MPJPE 72–122 mm; 25–200 fps):
    https://doi.org/10.1038/s41598-025-22626-7

**Validação de marcha/corrida por vídeo**

12. Young et al. 2023 — IoT-enabled markerless running gait assessment (BlazePose vs. Vicon;
    ICC(2,1) 0,75–0,90+, esteira, 240 fps, lateral/traseira): https://pmc.ncbi.nlm.nih.gov/articles/PMC9866353/
    (DOI: https://doi.org/10.3390/s23020696)
13. Comparação OpenPose vs. optoeletrônico (cadência ICC > 0,974, AE 1,63 passo/min):
    https://www.mdpi.com/2306-5354/12/4/424
14. Ota et al. 2021 — validade de OpenPose em esteira (ICCs sagitais bons/excellentes):
    https://pubmed.ncbi.nlm.nih.gov/33636458/
15. Efeito da geometria de câmera na validade de parâmetros espaço-temporais (cadência robusto;
    espaciais sensíveis; frontal/diagonal piores): https://doi.org/10.1016/j.jbmo.2026.100010
16. Single iPad vs. multi-câmera (correlações fracas-frontais; ICC teste-reteste 0,499–0,862):
    https://doi.org/10.1371/journal.pone.0363369
17. Validação de MoCap/Garmin pod para tempo de contato **correndo no lugar** — falhou (viés
    11,5/−81,5 ms): https://www.mdpi.com/1424-8220/23/16/7155

**Biomecânica de corrida no lugar, oscilação vertical e energia**

18. Hsieh, Liang & Chen 2026 — corrida no lugar auto-selecionada ~172 spm vs. USJ-180;
    biomecânica distinta da corrida convencional: https://link.springer.com/article/10.1186/s13102-026-02126-5
19. van Oeveren et al. 2021 — síntese de biomecânica da corrida (oscilação vertical do BCoM
    6–10 cm; diminui quando cadência sobe): https://www.tandfonline.com/doi/full/10.1080/14763141.2021.1873411
20. Meta-análise de running economy (oscilação vertical × custo energético, r = 0,35):
    https://pmc.ncbi.nlm.nih.gov/articles/PMC11127892/
21. Ebert et al. 2019 — exergame Jump&Run imersivo (forças verticais dominantes no lugar;
    calibração por usuário): https://dl.acm.org/doi/10.1145/3290605.3300388
22. Mini-trampolim/exergame de corrida estacionária (Wii Free Run; intensidade moderada-vigorosa):
    https://pmc.ncbi.nlm.nih.gov/articles/PMC6358523/
23. Tudor-Locke et al. 2019 — CADENCE-Adults (100 spm ≈ 3 METs; 130 spm ≈ 6 METs):
    https://pmc.ncbi.nlm.nih.gov/articles/PMC6337834/

**Locomoção virtual walking-in-place (precedentes de mapeamento cadência/amplitude → velocidade)**

24. GUD-WIP (equação de Dean v = (f/0,157 × h/1,72)²; v = f × l): https://pmc.ncbi.nlm.nih.gov/articles/PMC4303911/
25. Lee, Ahn & Hwang 2018 — WIP com rastreamento posicional (velocidade virtual ∝ amplitude vertical
    do HMD × intervalo de passo): https://pmc.ncbi.nlm.nih.gov/articles/PMC6165345/
26. SHeF-WIP 2022 (velocidade × step height): https://arxiv.org/pdf/2205.04845
27. Hanson et al. 2019 — individualização do mapeamento quadrático cadência→velocidade:
    https://haleyscommit.dev/docs/2019_Hanson_IEEEVR_Walking_In_Place.pdf

**Autocorrelação e frequência de passo**

28. Moe-Nilssen & Helbostad 2004 — estimação de características do ciclo de marcha por
    acelerometria de tronco (método clássico de autocorrelação; step/stride regularity):
    https://doi.org/10.1016/s0021-9290(03)00233-1
29. Accuracy of estimates of step frequency from a wearable gait monitor (janela mínima 4 s em
    velocidades baixas; janelas curtas bastam em cadências altas):
    https://www.journalmtm.com/2015/accuracy-of-estimates-of-step-frequency-from-a-wearable-gait-monitor/

**Coordenação braços/pernas (frequência de passo vs. passada)**

30. Control and function of arm swing in human walking and running (JEB 2009; braços como
    mass dampers passivos): https://journals.biologists.com/jeb/article/212/4/523/18953/
31. Resonant frequencies of arms and legs (arms lock to stride frequency acima de 0,8 m/s;
    in-phase/step frequency em caminhada muito lenta): https://pubmed.ncbi.nlm.nih.gov/10831760/
32. Biomechanical mechanism for transitions in phase and frequency of arm and leg swing
    (componentes de aceleração do ombro nas frequências de passo — em fase — e de passada — em
    antifase): https://doi.org/10.1007/s00422-004-0503-5

**Web platform / performance**

33. MDN — CanvasRenderingContext2D.getImageData(): https://developer.mozilla.org/en-US/docs/Web/API/CanvasRenderingContext2D/getImageData
34. MDN — VideoFrame.copyTo() (Baseline 2024; copia retângulo para ArrayBuffer):
    https://developer.mozilla.org/en-US/docs/Web/API/VideoFrame/copyTo
35. MDN — VideoFrame()/VideoFrame constructor (aceita HTMLVideoElement; Baseline 2024):
    https://developer.mozilla.org/en-US/docs/Web/API/VideoFrame/VideoFrame
36. MDN — MediaStreamTrackProcessor (disponibilidade limitada/fragmentada):
    https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrackProcessor
37. MDN — OffscreenCanvas (Baseline mar/2023; workers):
    https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas
38. tfjs PR #6445 — medições getImageData ~20 ms → 6–10 ms com willReadFrequently:
    https://github.com/tensorflow/tfjs/pull/6445
39. maplibre PR #1808 — medição ~8 ms → ~2 ms com willReadFrequently:
    https://github.com/maplibre/maplibre-gl-js/pull/1808
40. WebKit bug 235196 — contexto: GPU readback síncrono caro; heurísticas CPU/GPU sendo removidas:
    https://bugs.webkit.org/show_bug.cgi?id=235196
41. Blog Mozilla — estado de MediaStreamTrackProcessor cross-browser:
    https://blog.mozilla.org/webrtc/unbundling-mediastreamtrackprocessor-and-videotrackgenerator/

**Interpolação subpixel de pico de correlação**

42. Lai & Torp 1999 — métodos de interpolação para estimação de atraso por correlação cruzada
    (parabólica enviesada em baixa razão amostragem/frequência; alternativas):
    https://htorp.folk.ntnu.no/publ/Paper/96-00/InterpXlUffc99.pdf
43. Céspedes et al. 1995 — comparação de interpolação parabólica/coseno/reconstrutiva:
    https://journals.sagepub.com/doi/10.1177/016173469501700204

**Medições e simulações desta pesquisa** (scripts temporários em /tmp/research-bench, não fazem
parte do repositório): benchmark V8 de biquads/autocorrelação/xcorr de ROI (`bench.mjs`);
cálculo de magnitude e atraso de grupo do passa-banda Butterworth 0,7–4,5 Hz (`butter.mjs`);
simulação do OneEuroFilter com parâmetros do grafo MediaPipe sobre senoides (`oneeuro.mjs`).
Verificação do binário: strings de `LandmarksSmoothingCalculator`/`OneEuroFilter` presentes em
`node_modules/@mediapipe/tasks-vision@1.2.3/wasm/vision_wasm_internal.wasm`.

---

## 7. Adendo de implementação do MVP (2026-12-04)

Após a conclusão desta pesquisa, um MVP foi implementado em `src/detector/continuousSpeed.ts` e
integrado como canal paralelo em `RunPipeline` (`result.continuous`). O escopo deste branch é o
núcleo do estimador e sua exposição no pipeline; a integração visual com a cena 3D pertence ao
trabalho separado do jogo, que ainda não existe em `main`.

A primeira versão usava um par de biquads causais por amostra. A revisão do PR mostrou que esse
arranjo era frágil justamente nos casos de webcam CPU que o projeto precisa suportar: a 10 fps o
passa-baixa de 7 Hz ficava acima de Nyquist, e o reset/descarte após buracos de frame apagava uma
corrida estável. A implementação foi então simplificada em torno de timestamps explícitos:

1. **Sem filtro IIR dependente de taxa instantânea**: o sinal de deslocamento vertical entra
   diretamente na autocorrelação irregular de `analyzePeriodicity`. Buracos curtos são mascarados,
   não interpolados; buracos longos continuam quebrando a evidência, exceto durante a ponte
   explicitamente controlada de um pulo reconhecido.
2. **Baseline antes da escala**: o ponto médio dos ombros tem uma baseline lenta subtraída ainda
   em unidades de imagem, e só o deslocamento relativo é dividido pela largura dos ombros. Assim,
   girar em pé e estreitar a projeção dos ombros não vira bounce vertical.
3. **Amplitude por ajuste harmônico**: seno, cosseno e intercepto são ajustados por mínimos
   quadrados nos timestamps reais, numa janela de aproximadamente um ciclo da cadência. O ajuste é
   rejeitado quando a matriz fica mal condicionada (por exemplo, cadência perto de Nyquist numa
   câmera de 10 fps), evitando amplificação espúria de amplitude.
4. **Freio por evidência coerente recente**: o gate de deslocamento usa a amplitude da componente
   na cadência medida, não RMS broadband nem a derivada frame a frame. `verticalVelocityRms`
   continua exposto apenas como diagnóstico. Isso preserva parada rápida sob jitter de webcam.
5. **Periodicidade precisa ser válida e estacionária**: períodos fora de 175–1200 ms não produzem
   cadência nem velocidade, e as checagens de segundo harmônico/estacionariedade impedem que uma
   sequência curta de jitter vire uma cadência nova após a parada.
6. **Pulos não são passos**: `RunPipeline` passa o estado de supressão do `JumpDetector` ao
   estimador. Como a detecção é causal, os poucos frames de subida já ingeridos são descartados
   retroativamente. Uma corrida previamente estabelecida é preservada por uma ponte limitada e uma
   memória curta de frequência; uma série contínua de pulos não renova essa ponte nem inicia
   propulsão a partir do repouso.
7. **Regra explícita passo × passada**: o bounce vertical comanda a cadência; o canal de braços
   só modula amplitude/comprimento efetivo. Assim a frequência de passada dos braços não compete
   com a frequência de passo do tronco.

Validação local deste branch: suíte completa passando, `npm run build` passando e custo medido de
aproximadamente 0,007 ms/frame em benchmark sintético. Os testes cobrem 10 fps, intervalos
irregulares de 10–18 fps, buracos recorrentes de 160 ms, jitter em pixels em várias larguras de
ombro, giros em pé, cadência fora da banda, intensidade em fases distintas e séries de pulos.
Esses testes não substituem a validação com webcam real descrita na seção 5; em particular, os
ganhos de comprimento efetivo de passada, os limiares de amplitude e a necessidade do optical
flow continuam empíricos.
