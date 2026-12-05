# IA da trilha

Só a lógica dos NPCs: sem mapa, desenho ou rede. O mapa entrega um `Course`
(comprimento da volta, inclinação e trechos estreitos) e desenha o que `TrailWorld` devolve.

```ts
const world = new TrailWorld({ course, goal: 1200, referenceSpeed: 3 });
const events = world.update(dt, { distance, lane, speed }); // a cada quadro
for (const npc of world.npcs) place(curve.getPointAt(npc.s / course.length), npc.lane);
```

O mapa do jogo está em `map.ts` e usa um grupo de 8 (2 rivais, 2 no mesmo sentido, 4 na contramão).

Por padrão são 65 NPCs: 15 rivais, 16 corredores no mesmo sentido, 10 na contramão e 24 na
torcida. Tudo é ajustável em `TrailOptions`.

- **Rivais:** disputam a prova. Cada um sobe, desce, larga e chega de um jeito; cansam e
  caminham em subida forte. Nunca são reciclados.
- **Figurantes:** corredores no mesmo sentido e na contramão, reciclados perto do jogador.
  Quando `generation` muda, o NPC pulou de lugar.
- **Torcida:** parada na beira, torce a menos de 25 m.
- Quem vem na contramão corre sempre na beirada (`lane` ±2,5, e até ±3,5 para desviar do jogador),
  inclusive nos trechos estreitos. O mapa precisa deixar esse espaço dos dois lados.
- O jogador nunca é bloqueado. Em trilha estreita, rivais fazem fila entre si.

Balanceamento: `node --experimental-transform-types scripts/simulate-trail.ts`
