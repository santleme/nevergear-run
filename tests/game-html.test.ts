import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url);
const read = (relativePath: string) => readFileSync(fileURLToPath(new URL(relativePath, root)), 'utf8');

describe('game.html', () => {
  it('defines every required element id queried by src/game.ts without duplicates', () => {
    const html = read('game.html');
    const source = read('src/game.ts');

    const htmlIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
    const uniqueHtmlIds = new Set(htmlIds);
    expect(htmlIds).toHaveLength(uniqueHtmlIds.size);

    const requiredIds = new Set([
      ...[...source.matchAll(/\belement(?:<[^>]+>)?\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
      ...[...source.matchAll(/\bdocument\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
    ]);

    expect(requiredIds.size).toBeGreaterThan(0);

    const missing = [...requiredIds].filter((id) => !uniqueHtmlIds.has(id));
    expect(missing).toEqual([]);
  });

  it('includes the start screen overlay hidden on initial load and start button', () => {
    const html = read('game.html');
    expect(html).toMatch(/<div id="start-screen"[^>]*\bhidden\b[^>]*>/);
    expect(html).toMatch(/<button id="start-button"[^>]*\bdisabled\b[^>]*>/);
  });

  it('includes the finish button disabled until assets load', () => {
    const html = read('game.html');
    expect(html).toMatch(/<button id="finish-button"[^>]*\bdisabled\b[^>]*>/);
  });
});
