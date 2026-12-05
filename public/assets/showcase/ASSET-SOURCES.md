# Amostras 3D do showcase

Arquivos selecionados para comparar visualmente um personagem ou uma peça de cenário por família. O tamanho é o tamanho local no disco. Kenney Mini e Blocky usam também a textura listada abaixo; os outros modelos têm seus dados visuais embutidos.

## Personagens

| Pack | Arquivo local | Tamanho | Origem e licença |
| --- | --- | ---: | --- |
| Kenney Mini Characters v2.0 | `kenney-mini/character-male-a.glb` + `Textures/colormap.png` | 245.232 + 10.852 bytes | [Página oficial](https://kenney.nl/assets/mini-characters), CC0. Um personagem selecionado do pack; inclui as animações do modelo. |
| Kenney Blocky Characters v2.0 | `kenney-blocky/character-a.glb` + `Textures/texture-a.png` | 113.596 + 20.171 bytes | [Página oficial](https://kenney.nl/assets/blocky-characters), CC0. Um personagem selecionado do pack; inclui as animações do modelo. |
| KayKit Adventurers v1.0 | `kaykit-adventurers/Knight.glb` | 3.659.532 bytes | [Repositório oficial](https://github.com/KayKit-Game-Assets/KayKit-Character-Pack-Adventures-1.0), CC0 1.0. É a edição pública 1.0, não um lançamento posterior. |
| Polygonal Mind 100Avatars R1 | `100avatars/100Avatars_001_Crimsom.vrm` | 1.652.200 bytes | [Repositório e releases oficiais](https://github.com/PolygonalMind/100Avatars/releases), CC0. A amostra permanece em VRM; esta página a exibe para comparação visual, sem processar rig, expressões ou licença embutida. |

## Cenário

Os GLBs abaixo são modelos individuais sem dependências externas, com exceção da amostra KayKit que foi derivada de um GLB composto e já inclui sua textura.

| Pack | Arquivo local | Tamanho | Origem e licença |
| --- | --- | ---: | --- |
| Kenney Nature Kit | `kenney-nature/tree_oak.glb` | 14.644 bytes | [Página oficial](https://kenney.nl/assets/nature-kit), CC0. Extraído de `tree_oak.glb` no ZIP oficial. O CDN de Kenney respondeu 403; o ZIP foi obtido no [espelho](https://github.com/WaviestSun/atelier-packs/releases/download/packs-2/kenney_nature-kit.zip) e seu SHA-256 bate com o arquivo oficial conhecido (`fa7974a0d342bfe63c38664ba9f8ec1a4aab8ea25f099bdc56870e33588c4d9d`). A licença original está em `LICENSE_kenney_nature-kit.txt`. |
| KayKit Forest Nature | `kaykit-forest/Tree_1_A_Color1.glb` | 67.540 bytes | [Página oficial](https://kaylousberg.itch.io/kaykit-forest), CC0 1.0; o autor lista GLTF no pack grátis de 6,1 MB. Para evitar baixar o ZIP inteiro, esta amostra foi recortada do nó `Tree_1_A_Color1` do [GLB `forest.glb`](https://raw.githubusercontent.com/Station-Sciences/bot-crossing/main/public/assets/forest.glb), cujo [crédito](https://github.com/Station-Sciences/bot-crossing/blob/main/public/assets/CREDITS.md) identifica KayKit Forest Nature como origem CC0. A textura usada pelo nó está embutida. **É um recorte derivado, não o glTF bruto do ZIP do KayKit.** |
| Quaternius / Poly Pizza | `quaternius-nature/Tree.glb` | 2.479.888 bytes | [Modelo oficial no Poly Pizza](https://poly.pizza/m/aVOxaHRPWe), `Tree` de Quaternius, CC0 1.0; incluído em Stylized Nature MegaKit. Baixado do [GLB direto](https://static.poly.pizza/7bf2aa94-cc44-40d9-a93c-9489eb09e008.glb). Textura embutida, sem dependências externas. |
| Scitizia Nature 64 | `scitizia/pinheiro.glb` | 10.244 bytes | [Arquivo GLB no repositório do autor](https://raw.githubusercontent.com/kayquer/scitizia-natureza-64/main/modelos/pinheiro.glb), CC0; a licença está em `LICENSE_scitizia.txt`. |

SHA-256 dos quatro modelos:

- Kenney: `d7fd8773674928c50c11b66d12c636d49bdcc15a8b1c7fbb98e6f63a3439a3f3`
- KayKit: `52c24fd3ccf2602318fffff154fd447c24063ca89a11f8fb4fec3878bed9397d`
- Quaternius: `b591827c6aad32ec9fd964d878f3925c302d2a144597f1d5e84068df99b880ba`
- Scitizia: `3698c754cc147ca3506f548a832be165b7717223d4a64fdeac4d4ff5e3818f9e`

Os personagens Kenney e KayKit estão disponíveis em seus formatos publicados. A amostra 100Avatars é o arquivo VRM original da release R1. A página não carrega os ZIPs dos packs: usa somente estes arquivos escolhidos e mostra os links de origem nos cartões.
