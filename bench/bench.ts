// Measures render time per surface size, a batch drawn one at a time vs in
// parallel, the cost of finding damage, and what skipping unchanged pixels
// saves. Run: `pnpm bench`. Times are medians of repeated runs.
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Console, Effect, Layer, Queue, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Renderer } from 'effect/ui';
import { bounds, damage, type Frame } from '../src/Image.ts';
import { Raster } from '../src/Raster.ts';
import { Surfaces } from '../src/Surfaces.ts';
import { css as deckCss, Deck } from '../src/testing/Deck.ts';

const now = Effect.map(Clock.currentTimeNanos, (ns) => Number(ns) / 1e6);
const median = (values: ReadonlyArray<number>) =>
  values.toSorted((a, b) => a - b)[values.length >> 1] ?? 0;
const time = <A, E, R>(runs: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* effect; // warm up
    const samples: Array<number> = [];
    for (let run = 0; run < runs; run++) {
      const start = yield* now;
      yield* effect;
      samples.push((yield* now) - start);
    }
    return median(samples);
  });
const ms = (value: number) => `${value.toFixed(2)} ms`;

const key = (n: number) =>
  `<div class="k"><svg viewBox="0 0 36 36" width="72" height="72"><circle class="track" cx="18" cy="18" r="15"/><circle class="ring" cx="18" cy="18" r="15" stroke-dasharray="${n % 94} 94"/></svg><span>${n}%</span></div>`;
const css = `.k{display:flex;flex-direction:column;width:100%;height:100%;align-items:center;justify-content:center;background:#0f172a;color:#fff;font-size:20px}
.track{fill:none;stroke:#334155;stroke-width:4}.ring{fill:none;stroke:#38bdf8;stroke-width:4}`;

const program = Effect.gen(function* () {
  const raster = yield* Raster;
  yield* Console.log('## Render time per surface (median of 50)\n');
  yield* Console.log('| surface | size | time |\n|---|---|---|');
  for (const [name, width, height] of [
    ['Stream Deck MK.2 key', 72, 72],
    ['Stream Deck XL/+ key', 112, 112],
    ['Stream Deck + strip', 800, 100],
    ['Open Graph card', 1200, 630],
  ] as const) {
    let n = 0;
    const median = yield* time(
      50,
      Effect.suspend(() => raster.rgba(key(n++), { width, height }, css)),
    );
    yield* Console.log(`| ${name} | ${width}×${height} | ${ms(median)} |`);
  }

  yield* Console.log('\n## A batch of 16 keys of 112 px (median of 30)\n');
  const batch = Array.from({ length: 16 }, (_, n) => key(n * 7));
  const draw = (html: string) => raster.rgba(html, { width: 112, height: 112 }, css);
  const one = yield* time(30, Effect.forEach(batch, draw, { concurrency: 1 }));
  const all = yield* time(30, Effect.forEach(batch, draw, { concurrency: 'unbounded' }));
  yield* Console.log(
    `| one at a time | in parallel | speed-up |\n|---|---|---|\n| ${ms(one)} | ${ms(all)} | ${(one / all).toFixed(1)}× |`,
  );

  yield* Console.log('\n## Finding damage (median of 200)\n');
  const before = yield* draw(key(10));
  const after = yield* draw(key(11));
  yield* Console.log(
    `| 112 px key, digits changed | ${ms(
      yield* time(
        200,
        Effect.sync(() => damage(before, after)),
      ),
    )} |`,
  );
  yield* Console.log(
    `| 112 px key, identical | ${ms(
      yield* time(
        200,
        Effect.sync(() => damage(before, before)),
      ),
    )} |`,
  );
  const strip = yield* raster.rgba(key(10), { width: 800, height: 100 }, css);
  yield* Console.log(
    `| 800×100 strip, identical | ${ms(
      yield* time(
        200,
        Effect.sync(() => damage(strip, strip)),
      ),
    )} |`,
  );
});

/** The whole pipeline: a press on one of 4 keys to its frame, and a restyle that changes only the strip. */
const pipeline = Effect.gen(function* () {
  const surfaces = yield* Surfaces;
  const frames = yield* Queue.unbounded<Frame>();
  yield* surfaces.frames.pipe(
    Stream.runForEach((frame) => Queue.offer(frames, frame)),
    Effect.forkScoped,
  );
  yield* Renderer.mount(Deck, {}, surfaces.root);
  for (let n = 0; n < 5; n++) yield* Queue.take(frames);

  yield* Console.log('\n## Through the pipeline (median of 50)\n');
  const press = yield* time(
    50,
    Effect.gen(function* () {
      surfaces.fire('key:2', 'pointerdown', {});
      // The key, then the strip's total: both come in one batch.
      yield* Queue.take(frames);
      yield* Queue.take(frames);
    }),
  );
  yield* Console.log(`| press → frames of the key and the strip | ${ms(press)} |`);

  let published = 0;
  let pixels = 0;
  let damaged = 0;
  for (let n = 0; n < 20; n++) {
    yield* surfaces.setCss(`${deckCss} .strip { color: rgb(0, ${100 + n * 5}, 0); }`);
    const frame = yield* Queue.take(frames);
    published += (yield* Queue.clear(frames)).length + 1;
    if (frame._tag === 'Removed') continue;
    pixels += frame.image.width * frame.image.height;
    damaged += (frame.damage ?? [bounds(frame.image)]).reduce(
      (sum, rect) => sum + rect.width * rect.height,
      0,
    );
  }
  yield* Console.log(
    `| 20 restyles touching only the strip: surfaces drawn | ${20 * 5} |\n| frames published | ${published} |\n| strip pixels written, with damage vs whole | ${damaged} vs ${pixels} (${((100 * damaged) / pixels).toFixed(0)}%) |`,
  );
});

const platform = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);
Effect.andThen(program, pipeline).pipe(
  Effect.scoped,
  Effect.provide(
    Layer.mergeAll(
      Raster.layer().pipe(Layer.provide(platform)),
      Surfaces.layer({ width: 48, height: 48, css: deckCss }).pipe(Layer.provide(platform)),
    ),
  ),
  NodeRuntime.runMain,
);
