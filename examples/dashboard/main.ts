// A live status card rendered to PNG files whenever it changes, with the
// rectangle of pixels each frame changed. Run: `pnpm dashboard` (writes out/).
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Console, DateTime, Effect, FileSystem, Layer, Schema, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Renderer, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Surfaces } from '../../src/Surfaces.ts';

const Message = UiSchema.TaggedEnum({ Ticked: { now: Schema.Number } });
const services = ['api', 'queue', 'search'];
/** A made-up latency for a service at a tick: smooth, so the sparkline moves a little each second. */
const latency = (service: number, tick: number) =>
  Math.round(24 + 14 * Math.sin(tick / 2 + service * 2) + (tick % 5) * 2);

const Card = Html.component({
  name: 'Card',
  model: Schema.Struct({ started: Schema.Number, now: Schema.Number, tick: Schema.Int }),
  message: Message,
}).make({
  init: () => ({ started: 0, now: 0, tick: 0 }),
  update: {
    Ticked: ($, { now }) =>
      $.evolve({
        started: (started) => (started === 0 ? now : started),
        now: () => now,
        tick: (tick) => tick + 1,
      }),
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
  view: (h, { started, now, tick }) => {
    const history = Array.from({ length: 24 }, (_, at) => latency(0, tick - 23 + at));
    const uptime = Math.round((now - started) / 1000);
    return h.div.class('card').children(
      h.div
        .class('head')
        .children(
          h.span.class('title').children('Edge status'),
          h.span
            .class('clock')
            .children(DateTime.formatIso(DateTime.makeUnsafe(now)).slice(11, 19)),
        ),
      ...services.map((name, index) => {
        // The search service drops out on the third tick, and comes back on the fifth.
        const down = name === 'search' && tick >= 3 && tick < 5;
        return h.div
          .class('row')
          .children(
            h.span.class(down ? 'dot down' : 'dot'),
            h.span.class('name').children(name),
            h.span.class('ms').children(down ? 'down' : `${latency(index, tick)} ms`),
          );
      }),
      h.svg
        .class('spark')
        .attr('viewBox', '0 0 230 50')
        .children(
          h.polyline
            .class('line')
            .attr('points', history.map((ms, at) => `${at * 10},${50 - ms}`).join(' ')),
        ),
      h.div.class('foot').children(`up ${uptime}s · ${tick} checks`),
    );
  },
});

const css = `
.card { display: flex; flex-direction: column; width: 100%; height: 100%; padding: 24px 32px; gap: 10px;
  background: linear-gradient(135deg, #0f172a, #1e293b); color: #e2e8f0; font-family: 'Liberation Sans'; font-size: 22px; }
.head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; }
.title { font-size: 30px; font-weight: 700; }
.clock { font-size: 22px; color: #94a3b8; }
.row { display: flex; align-items: center; gap: 12px; }
.dot { width: 14px; height: 14px; border-radius: 7px; background: #22c55e; }
.dot.down { background: #ef4444; }
.name { width: 120px; }
.ms { color: #94a3b8; }
.spark { width: 230px; height: 50px; position: absolute; right: 32px; top: 92px; }
.line { fill: none; stroke: #38bdf8; stroke-width: 3; }
.foot { margin-top: auto; font-size: 16px; color: #64748b; }
`;

const fonts = (file: string) => new URL(`../../assets/fonts/${file}`, import.meta.url).pathname;

const program = Effect.gen(function* () {
  const surfaces = yield* Surfaces;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory('out', { recursive: true });
  yield* Renderer.mount(Card, {}, surfaces.root);
  yield* surfaces.frames.pipe(
    Stream.take(7),
    Stream.zipWithIndex,
    Stream.runForEach(([frame, index]) =>
      Effect.gen(function* () {
        if (frame._tag === 'Removed') return;
        const { width, height } = frame.image;
        const rects = frame.damage ?? [{ x: 0, y: 0, width, height }];
        const pixels = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);
        const share = ((100 * pixels) / (width * height)).toFixed(1);
        yield* fs.writeFile(`out/card-${index}.png`, yield* surfaces.encode(frame.surface, 'png'));
        yield* Console.log(
          `frame ${index}: ${frame.damage ? 'damage' : 'whole'} ${rects.map((r) => `${r.width}×${r.height} at (${r.x}, ${r.y})`).join(', ')}: ${share}% of the card`,
        );
      }),
    ),
  );
});

program.pipe(
  Effect.scoped,
  Effect.provide(
    Surfaces.layer({
      width: 600,
      height: 315,
      css,
      fonts: [
        { path: fonts('LiberationSans-Regular.ttf'), name: 'Liberation Sans', weight: 400 },
        { path: fonts('LiberationSans-Bold.ttf'), name: 'Liberation Sans', weight: 700 },
      ],
    }).pipe(
      Layer.provide([NodeServices.layer, FetchHttpClient.layer]),
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
  NodeRuntime.runMain,
);
