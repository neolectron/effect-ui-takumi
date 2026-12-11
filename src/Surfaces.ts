import { Context, Effect, Layer, PubSub, Queue, Stream } from 'effect';
import { SurfaceHost, type HostOptions, type Markup } from './Host.ts';
import { damage, type Drawn, type Frame, type Image } from './Image.ts';
import { images, Raster, RasterError, type Format, type RasterOptions } from './Raster.ts';

/**
 * Draws an effect/ui view as images. Mount a component on `root`; every
 * element marked `data-surface="<name>"` becomes an image of its own (or the
 * whole view one image, when none is marked), and each change shows up on
 * `frames` as just the surfaces it changed, with the rectangles of pixels
 * that moved, or as a surface removed.
 */
export class Surfaces extends Context.Service<
  Surfaces,
  {
    /** Where to mount the root component: `Renderer.mount(App, {}, surfaces.root)`. */
    readonly root: unknown;
    /**
     * Every surface as drawn now, whole, then each one drawn anew once its
     * pixels differ from its previous frame, with the rectangles that moved,
     * or removed once the view no longer marks it.
     */
    readonly frames: Stream.Stream<Frame>;
    /** Every surface as last drawn, whole (`damage` undefined). */
    readonly current: Effect.Effect<ReadonlyArray<Drawn>>;
    /** The stylesheet every surface is drawn with. */
    readonly css: Effect.Effect<string>;
    /** Replaces the stylesheet and redraws every surface; only those whose pixels change come out. */
    readonly setCss: (css: string) => Effect.Effect<void>;
    /** The consumer lost its pixels (a device replugged): every surface comes again, whole. */
    readonly invalidate: Effect.Effect<void>;
    /** Fires `event` at a surface, as a browser would at a click; false when nothing handles it. */
    readonly fire: (surface: string, event: string, payload?: unknown) => boolean;
    /** A surface as it is now, encoded as PNG, JPEG or WebP. */
    readonly encode: (
      surface: string,
      format: Format,
      quality?: number,
    ) => Effect.Effect<Uint8Array, RasterError>;
  }
>()('@neolectron/effect-ui-takumi/Surfaces') {
  static readonly make = Effect.fnUntraced(function* (options: {
    readonly css?: string | undefined;
  }) {
    const host = yield* SurfaceHost;
    const raster = yield* Raster;
    // Subscribed now, so a view mounted as soon as the layer is built loses no flush.
    const batches = yield* host.subscribe;
    let css = options.css ?? '';
    const frames = yield* PubSub.unbounded<Frame>();

    /** Each surface as last published, to find what moved and skip what didn't. */
    const shown = new Map<string, Image>();
    // Surfaces wait here to be drawn, the latest markup of each: one that
    // changes again while the painter is busy is drawn once, as it is now.
    const pending = new Map<string, Markup>();
    let forget = false;
    const wake = yield* Queue.sliding<void>(1);
    const schedule = (drawn: ReadonlyArray<Markup>, removed: ReadonlyArray<string> = []) =>
      Effect.andThen(
        Effect.sync(() => {
          for (const name of removed) {
            pending.delete(name);
            // A surface the consumer never got needs no removal.
            if (shown.delete(name))
              PubSub.publishUnsafe(frames, { _tag: 'Removed', surface: name });
          }
          // A batch comes out in the order its surfaces last changed.
          for (const markup of drawn) {
            pending.delete(markup.surface);
            pending.set(markup.surface, markup);
          }
        }),
        Queue.offer(wake, undefined),
      );
    const redraw = Effect.suspend(() => schedule(host.current()));

    const paint = Effect.gen(function* () {
      const batch = [...pending.values()];
      pending.clear();
      // After `invalidate`, every surface of this batch goes out whole.
      const whole = forget;
      forget = false;
      const style = css;
      // Rasterised together on Takumi's threads.
      const rendered = yield* Effect.forEach(
        batch,
        (markup) =>
          raster
            .rgba(markup.html, markup.size, style)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.as(
                  Effect.logWarning('Could not draw a surface', markup.surface, cause),
                  undefined,
                ),
              ),
            ),
        { concurrency: 'unbounded' },
      );
      // Recorded and published in one step, so a subscriber's snapshot and its frames never miss one.
      yield* Effect.sync(() => {
        // A surface removed while it was drawing stays removed.
        const live = new Set(host.current().map((markup) => markup.surface));
        batch.forEach(({ surface }, index) => {
          const image = rendered[index];
          if (image === undefined || !live.has(surface)) return;
          const before = whole ? undefined : shown.get(surface);
          shown.set(surface, image);
          if (before?.width !== image.width || before.height !== image.height)
            return void PubSub.publishUnsafe(frames, {
              _tag: 'Drawn',
              surface,
              image,
              damage: undefined,
            });
          const moved = damage(before, image);
          if (moved.length > 0)
            PubSub.publishUnsafe(frames, { _tag: 'Drawn', surface, image, damage: moved });
        });
      });
    });
    yield* Queue.take(wake).pipe(Effect.andThen(paint), Effect.forever, Effect.forkScoped);
    yield* PubSub.take(batches).pipe(
      Effect.flatMap((batch) => schedule(batch.drawn, batch.removed)),
      Effect.forever,
      Effect.forkScoped,
    );

    // A remote image that failed has downloaded: the surfaces that draw it are drawn again.
    const available = yield* raster.available;
    yield* PubSub.take(available).pipe(
      Effect.flatMap((url) =>
        schedule(host.current().filter((markup) => images(markup.html).includes(url))),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    const current = () =>
      [...shown].map(([surface, image]): Drawn => ({
        _tag: 'Drawn',
        surface,
        image,
        damage: undefined,
      }));

    return Surfaces.of({
      root: host.root,
      // Subscribed before the snapshot is read: a frame drawn in between comes
      // twice, which a consumer applies twice to the same pixels.
      frames: Stream.unwrap(
        Effect.map(PubSub.subscribe(frames), (subscription) =>
          Stream.concat(Stream.fromIterable(current()), Stream.fromSubscription(subscription)),
        ),
      ),
      current: Effect.sync(current),
      css: Effect.sync(() => css),
      setCss: (next) =>
        Effect.andThen(
          Effect.sync(() => {
            css = next;
          }),
          redraw,
        ),
      invalidate: Effect.andThen(
        Effect.sync(() => {
          forget = true;
        }),
        redraw,
      ),
      fire: host.fire,
      encode: (surface, format, quality) =>
        Effect.gen(function* () {
          const markup = host.current().find((each) => each.surface === surface);
          if (!markup) return yield* new RasterError({ message: `No surface named ${surface}` });
          return yield* raster.encode(markup.html, markup.size, css, format, quality);
        }),
    });
  });

  /**
   * Everything needed to draw a view: `Surfaces`, plus the effect/ui
   * `Renderer` to mount components with. Needs a `FileSystem` (fonts given
   * by path) and an `HttpClient` (remote images).
   */
  static readonly layer = (options: HostOptions & RasterOptions & { readonly css?: string }) =>
    Layer.effect(Surfaces, Surfaces.make(options)).pipe(
      Layer.provideMerge(SurfaceHost.layer(options)),
      Layer.provide(Raster.layer(options)),
    );
}
