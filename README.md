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
    Stream.runForEach((frame) =>
      frame._tag === 'Drawn'
        ? writeToDevice(frame.surface, frame.image, frame.damage) // damage: Rect[] | undefined (whole)
        : clearOnDevice(frame.surface),
    ),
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

| Option                        | Meaning                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `width`, `height`             | Size of a surface without `data-width`/`data-height`, and of the root surface.                                                                          |
| `attribute`                   | The attribute that marks a surface. Default `data-surface`.                                                                                             |
| `size(name)`                  | A size per surface name, as an alternative to `data-width`/`data-height`.                                                                               |
| `css`                         | The stylesheet. Change it later with `setCss`.                                                                                                          |
| `fonts`                       | `{ path }` or `{ data }`, with `name`, `weight`, `style`. In order, they are the fallback chain. Without any, Takumi's bundled font draws Latin text.   |
| `imageCapacity`, `imageRetry` | Remote images kept downloaded (64), and how often a failed one is tried again (1 minute). Once it downloads, the surfaces that show it are drawn again. |

| `Surfaces`                                             |                                                                                                                 |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `root`                                                 | Mount your component here.                                                                                      |
| `frames`                                               | `Stream<Frame>`: every surface as drawn now, then each surface drawn again once its pixels changed, or removed. |
| `current`                                              | Every surface as last drawn.                                                                                    |
| `fire(surface, event, payload)`                        | Sends input to the innermost element with a handler.                                                            |
| `setCss(css)`, `css`                                   | Replace or read the stylesheet. Everything is drawn again; only changed surfaces come out.                      |
| `invalidate`                                           | Your device lost its pixels (it was unplugged): every surface comes again, whole.                               |
| `encode(surface, 'png' \| 'jpeg' \| 'webp', quality?)` | A surface as it is now, encoded.                                                                                |

A `Frame` is either:

- `Drawn { surface, image: { width, height, data }, damage }`. `damage` is a list of up to 3
  rectangles covering the pixels that changed since that surface's previous frame, or `undefined` for a
  whole image (first draw, new size, a surface that came back, after `invalidate`). Write each one:
  `Image.crop(image, rect)` cuts it out, `Image.blit` writes it into a copy you keep.
- `Removed { surface }`: the view no longer marks it. If it comes back, its next frame is whole.

The frames of one change come in the order their surfaces last changed.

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
 Frame              Drawn { surface, image, damage = up to 3 boxes around the changed pixels }
```

The boxes come from one pass over the rows. Each row is cut into spans of changed pixels; a span joins
the list as a box of its own, and when there are more than 3, the two whose union grows least are merged,
as in Slint's partial renderer. A span right under a box joins it for free, while a clock in one corner and
a counter in the other stay apart. At the end, two boxes become one when their union adds fewer than 256
pixels: each write has a fixed cost too.

```
 one box: 64–72% of the card        up to 3 boxes: 12–23%
 ┌──────────────────────────┐       ┌──────────────────────────┐
 │  ┏━━━━━━━━━━━━━━━━━━━━━┓ │       │             ┏━━━━━━━━━━┓ │  clock + sparkline
 │  ┃ ms     clock        ┃ │       │      ┏━┓    ┃          ┃ │
 │  ┃        sparkline    ┃ │       │      ┃ms┃   ┗━━━━━━━━━━┛ │  latencies
 │  ┃ footer              ┃ │       │  ┏━┓ ┗━┛                 │  footer
 │  ┗━━━━━━━━━━━━━━━━━━━━━┛ │       │  ┗━┛                     │
 └──────────────────────────┘       └──────────────────────────┘
```

There are three filters, each cheaper than what it saves: the renderer's own diff (no host call), the
HTML comparison (no render), and the pixel comparison (no write to your device). A stylesheet change
renders every surface, and the pixel comparison throws away the ones it didn't change.

The tests check this end to end with an oracle: a fake device applies only the frames it receives
(each damage rectangle, removals), over seeded random sequences of presses, typed digits, toggles, keys
hidden and shown again, stylesheet swaps and `invalidate`. After each sequence it must show exactly the
surfaces the view has, each byte-identical to a fresh full render by a separate Takumi renderer.
Shrinking one rectangle by a column, or dropping one of several, makes that test fail.

## Measured

`pnpm bench` on an AMD Ryzen 5 3600 (6 cores, 12 threads), Node 24.11, Takumi 2.22.1. Each number is
the median of 30 to 200 runs after a warm-up; the ranges are 3 runs of the whole bench on a machine doing
other work. A key is an SVG ring and a label styled by a stylesheet.

| Surface                   | Size     | Render       |
| ------------------------- | -------- | ------------ |
| Stream Deck MK.2 key      | 72×72    | 0.34–0.45 ms |
| Stream Deck XL / + key    | 112×112  | 0.37–0.60 ms |
| Stream Deck + touch strip | 800×100  | 0.69–1.16 ms |
| Open Graph card           | 1200×630 | 1.78–3.46 ms |

| 16 keys of 112 px                             |                                |
| --------------------------------------------- | ------------------------------ |
| one at a time                                 | 5.84–8.22 ms                   |
| together (one Renderer, Takumi's thread pool) | 1.99–2.28 ms (2.9–3.8× faster) |

| Skipping what didn't change                                                     |                                            |
| ------------------------------------------------------------------------------- | ------------------------------------------ |
| finding the damage of a 112 px key                                              | 0.04–0.08 ms (0.02–0.03 ms when identical) |
| finding that an 800×100 strip is identical                                      | 0.12–0.16 ms                               |
| press → new frames of the key and the total it changes (48 px key, 96×24 strip) | 0.47–0.54 ms                               |
| 20 stylesheet changes that only touch 1 of 5 surfaces                           | 100 surfaces drawn, 20 frames published    |
| pixels of those 20 frames inside their damage                                   | 12% of the 96×24 strip                     |
| dashboard card (600×315), frames 1–6, inside their damage                       | 12.6–23.4% (one bounding box: 64.5–71.8%)  |

So a stylesheet change costs one render per surface, but the device only receives the 1 surface in 5 that
changed, and only 12% of its pixels. The write you skip is usually the slow part: a Stream Deck key goes
over USB, an e-ink refresh takes hundreds of milliseconds. Finding several boxes costs a few hundredths of
a millisecond more per surface than finding one.

## Examples

- [examples/dashboard](examples/dashboard/main.ts): a live status card written to `out/card-N.png` each
  second, printing each frame's damage. `pnpm dashboard`.
- [examples/streamdeck](examples/streamdeck/main.ts): a real Elgato Stream Deck with
  `@elgato-stream-deck/node`. Each key counts its presses; a Stream Deck +'s touch strip shows a clock and
  receives only damage rectangles, one `fillLcdRegion` each. `pnpm streamdeck`. It typechecks but
  has not been run against a device yet.
- [examples/counter](examples/counter/main.ts): the example above.

## Limitations

- **At most 3 damage rectangles.** A fourth change far from the others merges into the nearest box.
- **Takumi is not a browser.** It covers flexbox, a good part of CSS and inline SVG, not everything.
  `Html.Host` operations (`measure`, `focus`…) are stand-ins that do nothing.
- **Properties are ignored.** An input's live `value` or `checked` has no pixels; use attributes.
- **A remote image that fails is left out** until it downloads; it is tried again every `imageRetry`,
  for as long as the layer lives, even if no surface shows it any more.
- **`encode(surface)` draws the surface as it is now**, which may be newer than the last frame you received.
- Node only (Takumi's native binary). The library is not published on npm.

## Development

```sh
pnpm install
pnpm check   # lint, format, typecheck (Effect language service), tests
pnpm bench
```

MIT licensed. Liberation Sans fonts in `assets/fonts` are under the SIL Open Font License.
