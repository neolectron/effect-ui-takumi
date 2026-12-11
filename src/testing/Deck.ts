import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Queue, Schema, Stream } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { SurfaceHost } from '../Host.ts';
import type { Drawn, Frame } from '../Image.ts';
import { Raster } from '../Raster.ts';
import { Surfaces } from '../Surfaces.ts';

export const Message = UiSchema.TaggedEnum({
  /** A key was pressed: its count goes up. */
  Pressed: { index: Schema.Int },
  /** A digit was typed on a key: its count becomes that digit. */
  Typed: { index: Schema.Int, digit: Schema.Int },
  /** A key was held: it turns on or off. */
  Held: { index: Schema.Int },
  /** The strip was tapped: its colour stamp changes. Nothing else shows it. */
  Stamped: { stamp: Schema.Int },
  /** A note nobody shows. */
  Noted: {},
  /** A key was hidden or shown again: its surface goes or comes back. */
  Toggled: { index: Schema.Int },
});

/** Keys of 48 px showing a count each, plus a strip 96×24 showing their total and a stamp colour. */
export const Deck = Html.component({
  name: 'Deck',
  model: Schema.Struct({
    counts: Schema.Array(Schema.Int),
    on: Schema.Array(Schema.Boolean),
    hidden: Schema.Array(Schema.Boolean),
    stamp: Schema.Int,
    notes: Schema.Int,
  }),
  message: Message,
}).make({
  init: () => ({
    counts: [0, 0, 0, 0],
    on: [false, false, false, false],
    hidden: [false, false, false, false],
    stamp: 0,
    notes: 0,
  }),
  update: {
    Pressed: ($, { index }) =>
      $.evolve({ counts: (counts) => counts.map((n, at) => (at === index ? n + 1 : n)) }),
    Typed: ($, { index, digit }) =>
      $.evolve({ counts: (counts) => counts.map((n, at) => (at === index ? digit : n)) }),
    Held: ($, { index }) =>
      $.evolve({ on: (on) => on.map((value, at) => (at === index ? !value : value)) }),
    Stamped: ($, { stamp }) => $.evolve({ stamp: () => stamp }),
    Noted: ($) => $.evolve({ notes: (n) => n + 1 }),
    Toggled: ($, { index }) =>
      $.evolve({ hidden: (hidden) => hidden.map((value, at) => (at === index ? !value : value)) }),
  },
  view: (h, model) =>
    h.div.children(
      ...model.counts.flatMap((count, index) =>
        model.hidden[index]
          ? []
          : h.div
              .attr('data-surface', `key:${index}`)
              .class(model.on[index] ? 'key on' : 'key')
              .on('pointerdown', Message.Pressed({ index }))
              .on('contextmenu', Message.Held({ index }))
              .on('keydown', ({ key }) =>
                key === 'n' ? Message.Noted() : Message.Typed({ index, digit: Number(key) }),
              )
              .children(h.span.class('count').children(String(count))),
      ),
      h.div
        .attr('data-surface', 'strip')
        .attr('data-width', '96')
        .attr('data-height', '24')
        .class('strip')
        // `h2` hides or shows key 2; a number sets the stamp.
        .on('keydown', ({ key }) =>
          key.startsWith('h')
            ? Message.Toggled({ index: Number(key.slice(1)) })
            : Message.Stamped({ stamp: Number(key) }),
        )
        .children(
          h.span.class('stamp').style({
            backgroundColor: `rgb(${model.stamp % 256}, ${(model.stamp >> 8) % 256}, 9)`,
          }),
          h.span.children(`Σ ${model.counts.reduce((a, b) => a + b, 0)}`),
        ),
    ),
});

export const css = `
.key { display: flex; width: 100%; height: 100%; align-items: center; justify-content: center; background: #111; color: #fff; font-size: 22px; }
.key.on { background: #2563eb; }
.strip { display: flex; width: 100%; height: 100%; align-items: center; background: #000; color: #0f0; font-size: 14px; }
.stamp { width: 6px; height: 6px; margin: 0 4px; }
`;

/** An HTTP client answering from `routes`, 404 elsewhere, recording each request. */
export const fakeHttp = (
  routes: Record<string, () => Uint8Array | undefined>,
  requests: Array<string>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        requests.push(url.toString());
        const body = routes[url.toString()]?.();
        return HttpClientResponse.fromWeb(
          request,
          body
            ? new Response(new Uint8Array(body), { status: 200 })
            : new Response('gone', { status: 404 }),
        );
      }),
    ),
  );

/** Surfaces drawing 48 px keys, with SurfaceHost and the Renderer, without network. */
export const layer = Surfaces.layer({ width: 48, height: 48, css }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, fakeHttp({}, []))),
);

/** A Raster of its own, for fresh full renders to compare with. */
export const fresh = Raster.layer().pipe(Layer.provide([NodeServices.layer, fakeHttp({}, [])]));

/** Collects frames into a queue; the subscription is live once the first frame is taken. */
export const collect = Effect.gen(function* () {
  const surfaces = yield* Surfaces;
  const queue = yield* Queue.unbounded<Frame>();
  yield* surfaces.frames.pipe(
    Stream.runForEach((frame) => Queue.offer(queue, frame)),
    Effect.forkScoped,
  );
  return queue;
});

/** Takes `count` frames, each one a surface drawn. */
export const take = (queue: Queue.Queue<Frame>, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => Effect.map(Queue.take(queue), drawn));

/** The frame, which must be a surface drawn. */
export const drawn = (frame: Frame | undefined): Drawn => {
  if (frame?._tag !== 'Drawn') throw new Error(`expected a drawn surface, got ${frame?._tag}`);
  return frame;
};

/**
 * Changes the strip's stamp to a new value and returns every frame up to and
 * including the strip showing it: as the last change, its frame comes after
 * the frames of every change before it.
 */
export const settle = (surfaces: Surfaces['Service'], queue: Queue.Queue<Frame>, stamp: number) =>
  Effect.gen(function* () {
    surfaces.fire('strip', 'keydown', { key: String(stamp) });
    const frames: Array<Frame> = [];
    for (;;) {
      const frame = yield* Queue.take(queue);
      frames.push(frame);
      if (frame._tag !== 'Drawn' || frame.surface !== 'strip') continue;
      const at = (12 * 96 + 6) * 4;
      const [red, green] = frame.image.data.subarray(at, at + 2);
      if (red === stamp % 256 && green === stamp >> 8) return frames;
    }
  });

export { SurfaceHost };
