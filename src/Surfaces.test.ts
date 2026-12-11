import { assert, describe, it } from '@effect/vitest';
import { Effect, Latch, Layer, PubSub, Queue, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { Renderer, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { SurfaceHost } from './Host.ts';
import type { Frame } from './Image.ts';
import { Raster } from './Raster.ts';
import { Surfaces } from './Surfaces.ts';
import { collect, css, Deck, drawn, fakeHttp, fresh, layer, settle, take } from './testing/Deck.ts';
import { NodeServices } from '@effect/platform-node';

const names = (frames: ReadonlyArray<Frame>) => frames.map((frame) => frame.surface).toSorted();
const keys = ['key:0', 'key:1', 'key:2', 'key:3'];

describe('SurfaceHost', () => {
  it.live(
    'publishes only the surfaces a change lands on, and nothing for a change no surface shows',
    () =>
      Effect.gen(function* () {
        const host = yield* SurfaceHost;
        const batches = yield* host.subscribe;
        yield* Renderer.mount(Deck, {}, host.root);
        const first = yield* PubSub.take(batches);
        assert.deepStrictEqual(
          first.drawn.map((m) => m.surface),
          [...keys, 'strip'],
        );
        assert.deepStrictEqual(first.drawn[4]?.size, { width: 96, height: 24 });
        assert.deepStrictEqual(first.drawn[0]?.size, { width: 48, height: 48 });

        // Noted changes the model, not the view; holding a key twice in one flush ends where it began.
        host.fire('key:2', 'keydown', { key: 'n' });
        host.fire('key:0', 'contextmenu', {});
        host.fire('key:0', 'contextmenu', {});
        host.fire('key:1', 'pointerdown', {});
        const next = yield* PubSub.take(batches);
        assert.deepStrictEqual(
          next.drawn.map((m) => m.surface),
          ['key:1', 'strip'],
        );
        assert.include(next.drawn[0]?.html, '<span class="count">1</span>');

        // Hiding a key removes its surface.
        host.fire('strip', 'keydown', { key: 'h1' });
        const hidden = yield* PubSub.take(batches);
        assert.deepStrictEqual(hidden.removed, ['key:1']);
      }).pipe(Effect.provide(layer)),
  );

  it.live('publishes nothing for a surface touched but left as it was', () =>
    Effect.gen(function* () {
      const host = yield* SurfaceHost;
      const { host: renderer } = yield* Renderer.Renderer;
      const batches = yield* host.subscribe;
      yield* Renderer.mount(Deck, {}, host.root);
      yield* PubSub.take(batches);
      // The renderer never does this, but a host must survive it: a write of the value already there.
      const [, key] = host.current();
      type Tree = { readonly children: ReadonlyArray<Tree> };
      const element = (host.root as Tree).children[0]?.children[1];
      renderer.setAttr(element, 'class', 'key');
      renderer.commit?.();
      assert.strictEqual(key?.surface, 'key:1');
      assert.strictEqual(yield* PubSub.remaining(batches), 0);
      renderer.setAttr(element, 'class', 'key on');
      renderer.commit?.();
      const changed = yield* PubSub.take(batches);
      assert.deepStrictEqual(
        changed.drawn.map((m) => m.surface),
        ['key:1'],
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe('Surfaces', () => {
  it.live('input → message → a new frame of just that surface, damage inside what changed', () =>
    Effect.gen(function* () {
      const surfaces = yield* Surfaces;
      const queue = yield* collect;
      yield* Renderer.mount(Deck, {}, surfaces.root);
      const first = yield* take(queue, 5);
      assert.deepStrictEqual(names(first), [...keys, 'strip']);
      for (const frame of first) assert.isUndefined(frame.damage);

      assert.isTrue(surfaces.fire('key:1', 'pointerdown', {}));
      const [pressed, total] = yield* take(queue, 2);
      assert.strictEqual(pressed?.surface, 'key:1');
      assert.strictEqual(total?.surface, 'strip');
      // The digit changed, in the middle of the key; the background didn't.
      const [rect, ...more] = pressed?.damage ?? [];
      assert.isDefined(rect);
      assert.deepStrictEqual(more, []);
      assert.isAbove(rect?.x ?? 0, 5);
      assert.isBelow((rect?.x ?? 0) + (rect?.width ?? 0), 43);

      // A change nothing shows, and a digit equal to the count (drawn again, same pixels): no frame.
      surfaces.fire('key:2', 'keydown', { key: 'n' });
      surfaces.fire('key:1', 'keydown', { key: '1' });
      assert.deepStrictEqual(names(yield* settle(surfaces, queue, 7)), ['strip']);
    }).pipe(Effect.provide(layer)),
  );

  it.live('a new stylesheet publishes only the surfaces whose pixels it changes', () =>
    Effect.gen(function* () {
      const surfaces = yield* Surfaces;
      const queue = yield* collect;
      yield* Renderer.mount(Deck, {}, surfaces.root);
      yield* take(queue, 5);

      // No key is on, so restyling `.on` changes no pixel.
      yield* surfaces.setCss(`${css} .key.on { background: #f00; }`);
      assert.deepStrictEqual(names(yield* settle(surfaces, queue, 3)), ['strip']);

      // The strip's colour changes, the keys' don't.
      yield* surfaces.setCss(`${css} .strip { color: #f0f; }`);
      assert.deepStrictEqual(names(yield* take(queue, 1)), ['strip']);
      assert.deepStrictEqual(names(yield* settle(surfaces, queue, 4)), ['strip']);
      assert.strictEqual(yield* surfaces.css, `${css} .strip { color: #f0f; }`);
    }).pipe(Effect.provide(layer)),
  );

  it.live('invalidate draws every surface again, whole; current and encode show them now', () =>
    Effect.gen(function* () {
      const surfaces = yield* Surfaces;
      const queue = yield* collect;
      yield* Renderer.mount(Deck, {}, surfaces.root);
      const first = yield* take(queue, 5);
      yield* surfaces.invalidate;
      const again = yield* take(queue, 5);
      assert.deepStrictEqual(names(again), [...keys, 'strip']);
      for (const frame of again) {
        assert.isUndefined(frame.damage);
        const before = first.find((each) => each.surface === frame.surface);
        assert.deepStrictEqual(frame.image, before?.image);
      }
      assert.deepStrictEqual(names(yield* surfaces.current), [...keys, 'strip']);

      const png = yield* surfaces.encode('strip', 'png');
      assert.deepStrictEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
      const jpeg = yield* surfaces.encode('key:0', 'jpeg', 80);
      assert.deepStrictEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
      const missing = yield* Effect.flip(surfaces.encode('key:9', 'webp'));
      assert.strictEqual(missing._tag, 'RasterError');

      // A late subscriber starts from every surface as drawn now.
      const late = yield* collect;
      assert.deepStrictEqual(names(yield* take(late, 5)), [...keys, 'strip']);
    }).pipe(Effect.provide(layer)),
  );

  it.live('a hidden surface is removed, and drawn whole when it comes back', () =>
    Effect.gen(function* () {
      const surfaces = yield* Surfaces;
      const queue = yield* collect;
      yield* Renderer.mount(Deck, {}, surfaces.root);
      yield* take(queue, 5);
      surfaces.fire('key:2', 'pointerdown', {});
      yield* settle(surfaces, queue, 1);

      surfaces.fire('strip', 'keydown', { key: 'h2' });
      const gone = yield* settle(surfaces, queue, 2);
      assert.deepStrictEqual(gone[0], { _tag: 'Removed', surface: 'key:2' });
      assert.deepStrictEqual(names(gone), ['key:2', 'strip']);
      assert.deepStrictEqual(names(yield* surfaces.current), ['key:0', 'key:1', 'key:3', 'strip']);
      assert.isFalse(surfaces.fire('key:2', 'pointerdown', {}));

      // Back, with the same pixels as before it went: a consumer forgot it, so it comes whole.
      surfaces.fire('strip', 'keydown', { key: 'h2' });
      const [back] = yield* settle(surfaces, queue, 3);
      assert.strictEqual(back?.surface, 'key:2');
      assert.isUndefined(drawn(back).damage);
      assert.deepStrictEqual(names(yield* surfaces.current), [...keys, 'strip']);
    }).pipe(Effect.provide(layer)),
  );

  it.live('a surface removed while it is being drawn is not published afterwards', () => {
    const gate = Latch.makeUnsafe(true);
    const drawing = Latch.makeUnsafe(false);
    // The real rasteriser, held at a gate, so a removal can land while a draw is in flight.
    const gated = Layer.effect(
      Raster,
      Effect.gen(function* () {
        const real = yield* Raster;
        return Raster.of({
          ...real,
          rgba: (html, size, style) =>
            drawing.open.pipe(
              Effect.andThen(gate.await),
              Effect.andThen(real.rgba(html, size, style)),
            ),
        });
      }),
    ).pipe(Layer.provide(fresh));
    const held = Layer.effect(Surfaces, Surfaces.make({ css })).pipe(
      Layer.provideMerge(SurfaceHost.layer({ width: 48, height: 48 })),
      Layer.provide(gated),
    );
    return Effect.gen(function* () {
      const surfaces = yield* Surfaces;
      const queue = yield* collect;
      yield* Renderer.mount(Deck, {}, surfaces.root);
      yield* take(queue, 5);

      yield* gate.close;
      yield* drawing.close;
      surfaces.fire('key:2', 'pointerdown', {});
      yield* drawing.await; // key:2 is being drawn…
      surfaces.fire('strip', 'keydown', { key: 'h2' }); // …and removed meanwhile.
      assert.deepStrictEqual(yield* Queue.take(queue), { _tag: 'Removed', surface: 'key:2' });
      yield* gate.open;

      const after = yield* settle(surfaces, queue, 5);
      assert.notInclude(names(after), 'key:2');
      assert.notInclude(names(yield* surfaces.current), 'key:2');
    }).pipe(Effect.provide(held));
  });

  it.effect('a surface drawing a remote image that failed is drawn again once it downloads', () => {
    const requests: Array<string> = [];
    let art: Uint8Array | undefined;
    const Message = UiSchema.TaggedEnum({ Noted: {} });
    const Art = Html.component({ name: 'Art', model: Schema.Struct({}), message: Message }).make({
      init: () => ({}),
      update: { Noted: ($) => $ },
      view: (h) => h.div.class('art').style({ backgroundImage: 'url(http://art.test/a.png)' }),
    });
    const surfaces = Surfaces.layer({
      width: 16,
      height: 16,
      css: '.art { display: flex; width: 100%; height: 100%; background-color: #000; background-size: cover; }',
      imageRetry: '1 minute',
    }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          NodeServices.layer,
          fakeHttp({ 'http://art.test/a.png': () => art }, requests),
        ),
      ),
    );
    const middle = (frame: Frame | undefined) =>
      Array.from(drawn(frame).image.data.subarray((8 * 16 + 8) * 4, (8 * 16 + 8) * 4 + 3));
    return Effect.gen(function* () {
      const red = yield* Raster.use((_) =>
        _.encode(
          '<div style="display:flex;width:100%;height:100%;background:#f00"></div>',
          { width: 16, height: 16 },
          '',
          'png',
        ),
      ).pipe(Effect.provide(fresh));
      const ui = yield* Surfaces;
      const queue = yield* collect;
      yield* Renderer.mount(Art, {}, ui.root);
      const first = yield* Queue.take(queue);
      assert.strictEqual(first.surface, 'root');
      assert.deepStrictEqual(middle(first), [0, 0, 0]);
      assert.deepStrictEqual(requests, ['http://art.test/a.png']);

      // Still gone at the first retry: nothing to draw.
      yield* TestClock.adjust('1 minute');
      assert.strictEqual(requests.length, 2);
      art = red;
      yield* TestClock.adjust('1 minute');
      const recovered = yield* Queue.take(queue);
      assert.strictEqual(requests.length, 3);
      assert.deepStrictEqual(middle(recovered), [255, 0, 0]);
    }).pipe(Effect.provide(surfaces));
  });
});
