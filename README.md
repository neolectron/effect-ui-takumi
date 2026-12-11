# effect-ui-takumi

Draw [effect/ui](https://github.com/Effect-TS/effect) components as images, in Node, without a browser.

You write ordinary `effect/ui/html` components: HTML elements, classes, inline `<svg>`, and a real CSS
stylesheet with selectors. [Takumi](https://github.com/kane50613/takumi) (native Rust) turns them into
RGBA pixels. Each change gives you only the images that changed, and the rectangle of pixels that moved.

It is made for small screens you push pixels to: a Stream Deck, an e-ink panel, a LED matrix, a
status card written to PNG.

![A status card drawn by examples/dashboard](docs/dashboard.png)

## Example

```ts
const Counter = Html.component({
  name: 'Counter',
  model: Schema.Struct({ count: Schema.Int }),
  message: Message,
}).make({
  init: () => ({ count: 0 }),
  update: { Pressed: ($) => $.evolve({ count: (n) => n + 1 }) },
  view: (h, { count }) =>
    h.div
      .class('key')
      .attr('data-surface', 'key')
      .on('pointerdown', Message.Pressed())
      .children(String(count)),
});

const program = Effect.gen(function* () {
  const surfaces = yield* Surfaces;
  yield* Renderer.mount(Counter, {}, surfaces.root);
  yield* surfaces.frames.pipe(
    Stream.runForEach((frame) => writeToDevice(frame.surface, frame.image, frame.damage)),
  );
});

program.pipe(
  Effect.scoped,
  Effect.provide(
    Surfaces.layer({ width: 96, height: 96, css }).pipe(
      Layer.provide([NodeServices.layer, FetchHttpClient.layer]),
    ),
  ),
  NodeRuntime.runMain,
);
```

The full file is [examples/counter/main.ts](examples/counter/main.ts). Input goes in the same way it
does in a browser: `surfaces.fire('key', 'pointerdown', {})` runs the innermost handler.

## API

`Surfaces.layer(options)` gives you `Surfaces` and the effect/ui `Renderer`. It needs a `FileSystem`
(fonts by path) and an `HttpClient` (remote images).

| Option                        | Meaning                                                                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `width`, `height`             | Size of a surface without `data-width`/`data-height`, and of the root surface.                                                                        |
| `attribute`                   | The attribute that marks a surface. Default `data-surface`.                                                                                           |
| `size(name)`                  | A size per surface name, as an alternative to `data-width`/`data-height`.                                                                             |
| `css`                         | The stylesheet. Change it later with `setCss`.                                                                                                        |
| `fonts`                       | `{ path }` or `{ data }`, with `name`, `weight`, `style`. In order, they are the fallback chain. Without any, Takumi's bundled font draws Latin text. |
| `imageCapacity`, `imageRetry` | Remote images kept downloaded (64), and how long a failed one is left out before a retry (1 minute).                                                  |

| `Surfaces`                                             |                                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `root`                                                 | Mount your component here.                                                                          |
| `frames`                                               | `Stream<Frame>`: every surface as drawn now, then each surface drawn again once its pixels changed. |
| `current`                                              | Every surface as last drawn.                                                                        |
| `fire(surface, event, payload)`                        | Sends input to the innermost element with a handler.                                                |
| `setCss(css)`, `css`                                   | Replace or read the stylesheet. Everything is drawn again; only changed surfaces come out.          |
| `invalidate`                                           | Your device lost its pixels (it was unplugged): every surface comes again, whole.                   |
| `encode(surface, 'png' \| 'jpeg' \| 'webp', quality?)` | A surface as it is now, encoded.                                                                    |

A `Frame` is `{ surface, image: { width, height, data }, damage }`. `damage` is the bounding rectangle of the
pixels that changed since that surface's previous frame, or `undefined` for a whole image. `Image.crop`
cuts that rectangle out of the image, and `Image.blit` writes it back.

Mark any element with `data-surface="<name>"` to draw it as its own image. If nothing is marked, the
whole view is one surface called `root`. Surfaces are not stretched for you: give them a size in CSS
(`[data-surface] { width: 100%; height: 100% }`).

## How damage tracking works

```
 component update ─▶ effect/ui patches only what changed
                          │ setAttr / setText / insertBefore / remove
                          ▼
 SurfaceHost        each call marks the nearest data-surface ancestor dirty
 (in-memory tree)         │ commit: rebuild the HTML of dirty surfaces only;
                          │ same HTML as before → dropped (touched but unchanged)
                          ▼
 painter            latest HTML per surface wins while a batch is drawing
                          │ the whole batch is drawn in parallel by one Takumi Renderer
                          ▼
 pixel compare      new pixels vs the surface's previous frame, one 32-bit word per pixel
                          │ identical → nothing is published
                          ▼
 Frame              { surface, image, damage = box around the changed pixels }
```

There are three filters, each cheaper than what it saves: the renderer's own diff (no host call), the
HTML comparison (no render), and the pixel comparison (no write to your device). A stylesheet change
renders every surface, and the pixel comparison throws away the ones it didn't change.

The tests check this end to end with an oracle: a fake device applies only the damage rectangles it
receives, over seeded random sequences of presses, typed digits, toggles, stylesheet swaps and
`invalidate`. After each sequence, every surface it shows must be byte-identical to a fresh full render
by a separate Takumi renderer. Shrinking the damage rectangle by one pixel makes that test fail.

## Measured

`pnpm bench` on an AMD Ryzen 5 3600 (6 cores, 12 threads), Node 24.11, Takumi 2.22.1. Each number is
the median of 30 to 200 runs after a warm-up. A key is an SVG ring and a label styled by a stylesheet.

| Surface                   | Size     | Render  |
| ------------------------- | -------- | ------- |
| Stream Deck MK.2 key      | 72×72    | 0.37 ms |
| Stream Deck XL / + key    | 112×112  | 0.59 ms |
| Stream Deck + touch strip | 800×100  | 1.03 ms |
| Open Graph card           | 1200×630 | 1.58 ms |

| 16 keys of 112 px                             |                       |
| --------------------------------------------- | --------------------- |
| one at a time                                 | 8.74 ms               |
| together (one Renderer, Takumi's thread pool) | 2.49 ms (3.5× faster) |

| Skipping what didn't change                                                     |                                         |
| ------------------------------------------------------------------------------- | --------------------------------------- |
| finding the damage of a 112 px key                                              | 0.03 ms (0.01 ms when identical)        |
| press → new frames of the key and the total it changes (48 px key, 96×24 strip) | 0.41 ms                                 |
| 20 stylesheet changes that only touch 1 of 5 surfaces                           | 100 surfaces drawn, 20 frames published |
| pixels of those 20 frames inside their damage                                   | 12% of the 96×24 strip                  |

So a stylesheet change costs one render per surface, but the device only receives the 1 surface in 5 that
changed, and only 12% of its pixels. The write you skip is usually the slow part: a Stream Deck key goes
over USB, an e-ink refresh takes hundreds of milliseconds.

## Examples

- [examples/dashboard](examples/dashboard/main.ts): a live status card written to `out/card-N.png` each
  second, printing each frame's damage. `pnpm dashboard`.
- [examples/streamdeck](examples/streamdeck/main.ts): a real Elgato Stream Deck with
  `@elgato-stream-deck/node`. Each key counts its presses; a Stream Deck +'s touch strip shows a clock and
  receives only damage rectangles (`fillLcdRegion`). `pnpm streamdeck`.
- [examples/counter](examples/counter/main.ts): the example above.

## Limitations

- **One damage rectangle per frame.** Two changes far apart (a clock in one corner, a counter in the
  other) give one large box: the dashboard's frames are 65–72% of the card. Splitting into a few
  rectangles, as Slint and LVGL do, would help; for now, make separate surfaces of things that change
  separately.
- **Takumi is not a browser.** It covers flexbox, a good part of CSS and inline SVG, not everything.
  `Html.Host` operations (`measure`, `focus`…) are stand-ins that do nothing.
- **Properties are ignored.** An input's live `value` or `checked` has no pixels; use attributes.
- **A remote image that fails is left out** and is tried again after `imageRetry`, but only when the
  surface is drawn again: nothing redraws on its own when the image becomes available.
- **`encode(surface)` draws the surface as it is now**, which may be newer than the last frame you received.
- **A removed surface sends no frame.** Its frames stop; `current` no longer lists it.
- Node only (Takumi's native binary). The library is not published on npm.

## Development

```sh
pnpm install
pnpm check   # lint, format, typecheck (Effect language service), tests
pnpm bench
```

MIT licensed. Liberation Sans fonts in `assets/fonts` are under the SIL Open Font License.
