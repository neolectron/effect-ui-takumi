import { assert, it } from '@effect/vitest';
import { Effect, Layer, Queue } from 'effect';
import { Renderer } from 'effect/ui';
import { SurfaceHost } from './Host.ts';
import { blit, crop, type Frame, type Image } from './Image.ts';
import { Raster } from './Raster.ts';
import { Surfaces } from './Surfaces.ts';
import { collect, css, Deck, fresh, layer } from './testing/Deck.ts';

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
/** What a device that only ever writes damage rectangles shows. */
const apply = (screen: Map<string, Image>, frame: Frame) => {
  const shown = screen.get(frame.surface);
  if (
    frame.damage &&
    frame.damage.width * frame.damage.height < frame.image.width * frame.image.height
  )
    partial += frame.surface === 'strip' ? 0 : 1;
  if (frame.damage === undefined || shown === undefined)
    return void screen.set(frame.surface, { ...frame.image, data: frame.image.data.slice() });
  blit(shown, crop(frame.image, frame.damage), frame.damage.x, frame.damage.y);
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
      // The strip's stamp changes last: once its frame is in, every earlier change's frame is too.
      const settle = Effect.gen(function* () {
        stamp++;
        surfaces.fire('strip', 'keydown', { key: String(stamp) });
        for (;;) {
          const frame = yield* Queue.take(frames);
          apply(screen, frame);
          const at = (12 * 96 + 6) * 4;
          const pixel = screen.get('strip')?.data.subarray(at, at + 3);
          if (frame.surface === 'strip' && pixel?.[0] === stamp % 256 && pixel[1] === stamp >> 8)
            return;
        }
      });

      for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const random = prng(seed);
        const pick = (n: number) => Math.floor(random() * n);
        for (let step = 0; step < 60; step++) {
          const key = `key:${pick(4)}`;
          const roll = pick(40);
          if (roll < 14) surfaces.fire(key, 'pointerdown', {});
          else if (roll < 20) surfaces.fire(key, 'keydown', { key: String(pick(10)) });
          else if (roll < 26) surfaces.fire(key, 'contextmenu', {});
          else if (roll < 29) yield* surfaces.setCss(sheets[pick(sheets.length)] ?? css);
          else if (roll < 30) yield* surfaces.invalidate;
          // Let the painter catch up, so batches of every size happen.
          else yield* settle;
        }
        yield* settle;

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
      assert.isAbove(partial, 50);
    }).pipe(Effect.provide(Layer.mergeAll(layer, fresh))),
  60_000,
);
