import { assert, describe, it } from '@effect/vitest';
import { Effect, PubSub, Queue } from 'effect';
import { Renderer } from 'effect/ui';
import { SurfaceHost } from './Host.ts';
import type { Frame } from './Image.ts';
import { Surfaces } from './Surfaces.ts';
import { collect, css, Deck, layer, take } from './testing/Deck.ts';

const names = (frames: ReadonlyArray<Frame>) => frames.map((frame) => frame.surface).toSorted();
const keys = ['key:0', 'key:1', 'key:2', 'key:3'];

/** Changes the strip's stamp and returns the next frame: every frame of earlier changes came before it. */
const sentinel = (surfaces: Surfaces['Service'], queue: Queue.Queue<Frame>, stamp: number) =>
  Effect.gen(function* () {
    surfaces.fire('strip', 'keydown', { key: String(stamp) });
    return yield* Queue.take(queue);
  });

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
      const damage = pressed?.damage;
      assert.isDefined(damage);
      assert.isAbove(damage?.x ?? 0, 5);
      assert.isBelow((damage?.x ?? 0) + (damage?.width ?? 0), 43);

      // A change nothing shows: no frame before the sentinel's.
      surfaces.fire('key:2', 'keydown', { key: 'n' });
      assert.strictEqual((yield* sentinel(surfaces, queue, 7)).surface, 'strip');
      assert.strictEqual(yield* Queue.size(queue), 0);

      // A typed digit equal to the current count: drawn again, same pixels, nothing published.
      surfaces.fire('key:1', 'keydown', { key: '1' });
      assert.strictEqual((yield* sentinel(surfaces, queue, 8)).surface, 'strip');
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
      assert.strictEqual((yield* sentinel(surfaces, queue, 3)).surface, 'strip');
      assert.strictEqual(yield* Queue.size(queue), 0);

      // The strip's colour changes, the keys' don't.
      yield* surfaces.setCss(`${css} .strip { color: #f0f; }`);
      const [restyled] = yield* take(queue, 1);
      assert.strictEqual(restyled?.surface, 'strip');
      surfaces.fire('key:3', 'contextmenu', {});
      assert.strictEqual((yield* Queue.take(queue)).surface, 'key:3');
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
      const current = yield* surfaces.current;
      assert.deepStrictEqual(names(current), [...keys, 'strip']);

      const png = yield* surfaces.encode('strip', 'png');
      assert.deepStrictEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
      const jpeg = yield* surfaces.encode('key:0', 'jpeg', 80);
      assert.deepStrictEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
      const missing = yield* Effect.flip(surfaces.encode('key:9', 'webp'));
      assert.strictEqual(missing._tag, 'RasterError');

      // A late subscriber starts from every surface as drawn now.
      const late = yield* collect;
      const snapshot = yield* take(late, 5);
      assert.deepStrictEqual(names(snapshot), [...keys, 'strip']);
    }).pipe(Effect.provide(layer)),
  );
});
