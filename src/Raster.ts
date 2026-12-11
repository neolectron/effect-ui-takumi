import {
  Cache,
  Context,
  Duration,
  Effect,
  Exit,
  FiberSet,
  FileSystem,
  Layer,
  PubSub,
  Schedule,
  Schema,
  type Scope,
} from 'effect';
import { HttpClient } from 'effect/http';
import type { Size } from './Host.ts';
import type { Image } from './Image.ts';

/** Takumi could not draw a surface, or a font could not be loaded. */
export class RasterError extends Schema.TaggedError<RasterError>()('RasterError', {
  message: Schema.String,
}) {}
const failure = (cause: unknown) =>
  new RasterError({ message: cause instanceof Error ? cause.message : String(cause) });

/** A font file, by path or as bytes, with the family name, weight and style to register it under. */
export type Font = ({ readonly path: string } | { readonly data: Uint8Array }) & {
  readonly name?: string | undefined;
  readonly weight?: number | undefined;
  readonly style?: 'normal' | 'italic' | undefined;
};

/** How the rasteriser loads fonts and remote images. */
export interface RasterOptions {
  /**
   * Fonts registered at start, in order: their families form the fallback
   * chain (a Latin font, then CJK, then emoji). Without any, Takumi's bundled
   * font draws Latin text.
   */
  readonly fonts?: ReadonlyArray<Font> | undefined;
  /** Remote images kept downloaded. Default 64. */
  readonly imageCapacity?: number | undefined;
  /** How long an image that failed to download stays left out before it is tried again. Default 1 minute. */
  readonly imageRetry?: Duration.Input | undefined;
}

/** An encoded image format Takumi writes. */
export type Format = 'png' | 'jpeg' | 'webp';

/**
 * The remote images an HTML surface draws, from `src` attributes and `url()`
 * values. `data:` URLs and inline SVG carry their own bytes.
 */
export const images = (html: string): ReadonlyArray<string> => [
  ...new Set(
    // Quotes inside an attribute (`style="background:url(&quot;…&quot;)"`) are escaped.
    [
      ...html.replaceAll('&quot;', '"').matchAll(/(?:src="|url\(\s*['"]?)(https?:\/\/[^'")\s]+)/gi),
    ].flatMap(([, url]) => (url === undefined ? [] : [url.replaceAll('&amp;', '&')])),
  ),
];

/**
 * Rasterises HTML with Takumi, natively, on Takumi's own thread pool.
 *
 * Surfaces are handed over as HTML strings, not as Takumi node trees: only
 * Takumi's HTML reader keeps an inline `<svg>` part of the page, so the
 * stylesheet's selectors reach its shapes (`.ring circle { stroke: … }`). A
 * node tree turns each `svg` into an isolated image, and draws no faster.
 *
 * One `Renderer` takes overlapping calls and draws them in parallel, so there
 * is no lock. Remote images are downloaded here, once, through `HttpClient`,
 * and passed as `images`: Takumi's `prepare` is not needed, and a render that
 * names an image it was not given simply leaves it out.
 */
export class Raster extends Context.Service<
  Raster,
  {
    /** Draws HTML at a size, styled by `css`, as RGBA. */
    readonly rgba: (html: string, size: Size, css: string) => Effect.Effect<Image, RasterError>;
    /** Draws HTML at a size, styled by `css`, encoded as PNG, JPEG or WebP. */
    readonly encode: (
      html: string,
      size: Size,
      css: string,
      format: Format,
      quality?: number,
    ) => Effect.Effect<Uint8Array, RasterError>;
    /**
     * Subscribes to remote images that failed and have now downloaded, by
     * URL: whatever draws them should be drawn again.
     */
    readonly available: Effect.Effect<PubSub.Subscription<string>, never, Scope.Scope>;
  }
>()('@neolectron/effect-ui-takumi/Raster') {
  static readonly layer = (options: RasterOptions = {}) =>
    Layer.effect(
      Raster,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
        const takumi = yield* Effect.tryPromise({
          try: () => import('@takumi-rs/core'),
          catch: failure,
        });
        const renderer = new takumi.Renderer();

        const families: Array<string> = [];
        for (const font of options.fonts ?? []) {
          const data = 'path' in font ? yield* fs.readFile(font.path) : font.data;
          const registered = yield* Effect.tryPromise({
            try: () =>
              renderer.registerFont({
                data,
                ...(font.name === undefined ? {} : { name: font.name }),
                ...(font.weight === undefined ? {} : { weight: font.weight }),
                ...(font.style === undefined ? {} : { style: font.style }),
              }),
            catch: failure,
          });
          for (const family of registered)
            if (!families.includes(family.name)) families.push(family.name);
        }

        // Each remote image is downloaded once and handed to every render that
        // draws it. One that can't be fetched is left out of the picture, and
        // tried again every `imageRetry` until it downloads; then `available`
        // says so, for the surfaces that draw it to be drawn again.
        const retry = options.imageRetry ?? '1 minute';
        const available = yield* PubSub.unbounded<string>();
        const retrying = new Set<string>();
        const retries = yield* FiberSet.make();
        const downloads = yield* Cache.makeWith(
          (url: string) =>
            http.get(url).pipe(
              Effect.flatMap((response) => response.arrayBuffer),
              Effect.map((buffer) => new Uint8Array(buffer)),
              Effect.timeout('10 seconds'),
              Effect.mapError(failure),
            ),
          {
            capacity: options.imageCapacity ?? 64,
            timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : retry),
          },
        );
        const retryLater = (src: string) =>
          retrying.has(src)
            ? Effect.void
            : Effect.andThen(
                Effect.sync(() => retrying.add(src)),
                FiberSet.run(
                  retries,
                  Effect.sleep(retry).pipe(
                    Effect.andThen(
                      // Forget the cached failure, then download it anew.
                      Cache.invalidate(downloads, src).pipe(
                        Effect.andThen(Cache.get(downloads, src)),
                        Effect.retry(Schedule.spaced(retry)),
                      ),
                    ),
                    Effect.andThen(
                      Effect.sync(() => {
                        retrying.delete(src);
                        PubSub.publishUnsafe(available, src);
                      }),
                    ),
                  ),
                ),
              );
        const fetched = (html: string) =>
          Effect.forEach(
            images(html),
            (src) =>
              Cache.get(downloads, src).pipe(
                Effect.map((data) => [{ src, data }]),
                Effect.catch(() => Effect.as(retryLater(src), [])),
              ),
            { concurrency: 'unbounded' },
          ).pipe(Effect.map((entries) => entries.flat()));

        const render = (
          html: string,
          size: Size,
          css: string,
          format: Format | 'raw',
          quality?: number,
        ) =>
          Effect.flatMap(fetched(html), (sources) =>
            Effect.tryPromise({
              try: () =>
                renderer.render(html, {
                  width: size.width,
                  height: size.height,
                  format,
                  css: [css],
                  images: sources,
                  ...(families.length > 0 ? { fontFamilies: families } : {}),
                  ...(quality === undefined ? {} : { quality }),
                }),
              catch: failure,
            }),
          );
        return Raster.of({
          available: PubSub.subscribe(available),
          rgba: (html, size, css) =>
            Effect.map(render(html, size, css, 'raw'), (data) => ({
              width: size.width,
              height: size.height,
              // Takumi hands back a Node Buffer; a plain, word-aligned copy compares fast.
              data: new Uint8Array(data),
            })),
          encode: (html, size, css, format, quality) =>
            Effect.map(render(html, size, css, format, quality), (data) => new Uint8Array(data)),
        });
      }),
    );
}
