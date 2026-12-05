# Quaternius Standard no jogo

Foram integradas somente amostras dos downloads **Standard gratuitos** de [Universal Base Characters](https://quaternius.com/packs/universalbasecharacters.html) e [Universal Animation Library](https://quaternius.itch.io/universal-animation-library). As licenças CC0 1.0 incluídas nos dois ZIPs estão preservadas em `LICENSE-UBC-Standard.txt` e `LICENSE-UAL-Standard.txt`.

O ZIP UBC Standard contém dois corpos glTF (Superhero masculino e feminino), seis peças de cabelo/barba e duas sobrancelhas. O kit completo anuncia seis corpos e 20 cabelos, mas a página informa que parte do conteúdo fica na versão Source; o jogo expõe somente os arquivos que vieram no Standard gratuito. O ZIP UAL Standard contém 43 clips, incluindo idle, walk, jog e sprint; usamos a variante `UAL1_Standard.glb`, que não desloca o avatar com root motion.

Os arquivos foram baixados do [espelho público de integridade](https://github.com/WaviestSun/atelier-packs), que registra a origem e os hashes dos ZIPs Standard. Os hashes verificados antes da extração são:

- UBC Standard: `fdbf1804c90dfc1ea03e992bff7da2dfd1a79318e13270a660180f9308455f40`
- UAL Standard: `cc73fc4e495b82958207316596317a3f40b9fa38065bde1027937452da537724`
- UAL1 Standard GLB: `69591853d817488edaa8fd9bf8fc1d821eaeaf789f8627b3cd23b41c4ed67997`

Para caber melhor no navegador, as texturas de 2048×2048 foram reduzidas para 1024×1024; geometrias, rigs e animações foram preservados. Alguns GLTFs do Standard referenciam imagens com um sufixo `_png` que não existe no ZIP; as referências foram corrigidas para os arquivos equivalentes presentes no mesmo pacote. Os dois mapas de pele Standard (`dark` e `light`) também estão incluídos.

## Amostras embarcadas

- Corpos: `models/Superhero_Male_FullBody.gltf` e `models/Superhero_Female_FullBody.gltf`.
- Cabelo/barba: `models/Hair_*.gltf`.
- Sobrancelhas: `models/Eyebrows_*.gltf`.
- Locomoção: `animations/UAL1_Standard.glb` (43 clips).
- O jogo carrega `animations/UAL1_Locomotion.glb`: os 5 clips usados, recortados por `scripts/trim-animations.mjs`.
