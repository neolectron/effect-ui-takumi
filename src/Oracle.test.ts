import { assert, it } from '@effect/vitest';
import { Effect, Layer, Queue } from 'effect';
import { Renderer } from 'effect/ui';
import { SurfaceHost } from './Host.ts';
import { blit, crop, type Frame, type Image } from './Image.ts';
import { Raster } from './Raster.ts';
import { Surfaces } from './Surfaces.ts';
import { collect, css, Deck, fresh, layer, settle } from './testing/Deck.ts';

/** mulberry32: a seeded PRNG, so a failing sequence can be replayed. */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const sheets = [
  css,
  `${css} .key { background: #301; }`,
  `${css} .strip { color: #ff0; } .key.on { color: #000; }`,
];

let partial = 0;
let several = 0;
/** What a device that only ever writes damage rectangles shows. */
const apply = (screen: Map<string, Image>, frame: Frame) => {
  if (frame._tag === 'Removed') return void screen.delete(frame.surface);
  if (frame.damage === undefined)
    return void screen.set(frame.surface, { ...frame.image, data: frame.image.data.slice() });
  const shown = screen.get(frame.surface);
  if (shown === undefined) return assert.fail(`${frame.surface}: damage for a surface never drawn`);
  if (frame.surface !== 'strip') partial++;
  if (frame.damage.length > 1) several++;
  for (const rect of frame.damage) blit(shown, crop(frame.image, rect), rect.x, rect.y);
};

it.live(
  'a consumer applying only damage rectangles ends pixel-identical to a fresh full render',
  () =>
    Effect.gen(function* () {
      const surfaces = yield* Surfaces;
      const host = yield* SurfaceHost;
      // A renderer of its own, sharing nothing with the one that drew the frames.
      const raster = yield* Raster;
      const frames = yield* collect;
      yield* Renderer.mount(Deck, {}, surfaces.root);
      const screen = new Map<string, Image>();

      let stamp = 0;
      const catchUp = Effect.gen(function* () {
        for (const frame of yield* settle(surfaces, frames, ++stamp)) apply(screen, frame);
      });

      for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const random = prng(seed);
        const pick = (n: number) => Math.floor(random() * n);
        for (let step = 0; step < 60; step++) {
          const index = pick(4);
          const key = `key:${index}`;
          const roll = pick(44);
          if (roll < 14) surfaces.fire(key, 'pointerdown', {});
          else if (roll < 20) surfaces.fire(key, 'keydown', { key: String(pick(10)) });
          else if (roll < 26) surfaces.fire(key, 'contextmenu', {});
          else if (roll < 29) yield* surfaces.setCss(sheets[pick(sheets.length)] ?? css);
          else if (roll < 30) yield* surfaces.invalidate;
          // A key goes, or comes back.
          else if (roll < 34) surfaces.fire('strip', 'keydown', { key: `h${index}` });
          // Let the painter catch up, so batches of every size happen.
          else yield* catchUp;
        }
        yield* catchUp;

        assert.deepStrictEqual(
          [...screen.keys()].toSorted(),
          host
            .current()
            .map((markup) => markup.surface)
            .toSorted(),
          `seed ${seed}: the surfaces shown`,
        );
        const style = yield* surfaces.css;
        for (const markup of host.current()) {
          const fresh = yield* raster.rgba(markup.html, markup.size, style);
          const shown = screen.get(markup.surface);
          assert.isTrue(
            shown !== undefined && Buffer.compare(shown.data, fresh.data) === 0,
            `seed ${seed}: ${markup.surface} differs from a full render`,
          );
        }
      }
      // The sequences did exercise partial updates, not only whole frames.
      assert.isAbove(partial, 30);
      // …and frames of several rectangles.
      assert.isAbove(several, 5);
    }).pipe(Effect.provide(Layer.mergeAll(layer, fresh))),
  60_000,
);
