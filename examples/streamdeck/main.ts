// Drives a real Elgato Stream Deck: each key is a surface counting its presses,
// and a Plus's touch strip shows a live clock, written as damage rectangles only.
import { listStreamDecks, openStreamDeck } from '@elgato-stream-deck/node';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, DateTime, Effect, Layer, Schema, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Renderer, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { crop } from '../../src/Image.ts';
import { Surfaces } from '../../src/Surfaces.ts';

const css = `
.key { display: flex; width: 100%; height: 100%; align-items: center; justify-content: center;
  background: #0f172a; color: #f8fafc; font-size: 40px; font-weight: 700; }
.key.lit { background: #2563eb; }
.strip { display: flex; width: 100%; height: 100%; align-items: center; justify-content: center;
  background: #000; color: #38bdf8; font-size: 56px; }`;

const program = Effect.gen(function* () {
  const [info] = yield* Effect.promise(() => listStreamDecks());
  if (!info) return yield* Effect.logError('No Stream Deck found');
  const deck = yield* Effect.acquireRelease(
    Effect.promise(() => openStreamDeck(info.path)),
    (deck) => Effect.promise(() => deck.close()),
  );
  const keys = deck.CONTROLS.flatMap((c) =>
    c.type === 'button' && c.feedbackType === 'lcd' ? [c] : [],
  );
  const strip = deck.CONTROLS.find((c) => c.type === 'lcd-segment');
  const Message = UiSchema.TaggedEnum({
    Pressed: { index: Schema.Int },
    Ticked: { now: Schema.Number },
  });
  const Deck = Html.component({
    name: 'Deck',
    model: Schema.Struct({ counts: Schema.Array(Schema.Int), now: Schema.Number }),
    message: Message,
  }).make({
    init: () => ({ counts: keys.map(() => 0), now: 0 }),
    update: {
      Pressed: ($, { index }) =>
        $.evolve({ counts: (all) => all.map((n, at) => (at === index ? n + 1 : n)) }),
      Ticked: ($, { now }) => $.evolve({ now: () => now }),
    },
    subscriptions: () => [
      Subscription.make(
        'clock',
        Stream.tick('1 second').pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) => Message.Ticked({ now })),
        ),
      ),
    ],
    view: (h, { counts, now }) =>
      h.div.children(
        ...keys.map((key, at) =>
          h.div
            .class(counts[at] ? 'key lit' : 'key')
            .attr('data-surface', `key:${key.index}`)
            .attr('data-width', String(key.pixelSize.width))
            .attr('data-height', String(key.pixelSize.height))
            .on('pointerdown', Message.Pressed({ index: at }))
            .children(String(counts[at] ?? 0)),
        ),
        ...(strip
          ? [
              h.div
                .class('strip')
                .attr('data-surface', 'strip')
                .attr('data-width', String(strip.pixelSize.width))
                .attr('data-height', String(strip.pixelSize.height))
                .children(DateTime.formatIso(DateTime.makeUnsafe(now)).slice(11, 19)),
            ]
          : []),
      ),
  });
  const surfaces = yield* Surfaces;
  deck.on('down', (control) => void surfaces.fire(`key:${control.index}`, 'pointerdown', {}));
  yield* Renderer.mount(Deck, {}, surfaces.root);
  yield* surfaces.frames.pipe(
    Stream.runForEach((frame) =>
      Effect.promise(() => {
        if (frame.surface !== 'strip')
          return deck.fillKeyBuffer(Number(frame.surface.slice(4)), frame.image.data, {
            format: 'rgba',
          });
        // The strip takes any rectangle: only the pixels that changed travel over USB.
        const rect = frame.damage ?? {
          x: 0,
          y: 0,
          width: frame.image.width,
          height: frame.image.height,
        };
        const { data, width, height } = crop(frame.image, rect);
        return deck.fillLcdRegion(0, rect.x, rect.y, data, { format: 'rgba', width, height });
      }),
    ),
  );
});

program.pipe(
  Effect.scoped,
  Effect.provide(
    Surfaces.layer({ width: 72, height: 72, css }).pipe(
      Layer.provide([NodeServices.layer, FetchHttpClient.layer]),
    ),
  ),
  NodeRuntime.runMain,
);
