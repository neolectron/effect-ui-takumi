import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, Layer, Schema, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Renderer, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Surfaces } from '../../src/index.ts';

const Message = UiSchema.TaggedEnum({ Pressed: {} });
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
    Stream.take(3),
    Stream.runForEach((frame) =>
      Effect.andThen(
        Console.log(frame.surface, frame._tag === 'Drawn' ? (frame.damage ?? 'whole') : 'removed'),
        Effect.sync(() => surfaces.fire('key', 'pointerdown', {})),
      ),
    ),
  );
});

const css =
  '.key { display: flex; width: 100%; height: 100%; justify-content: center; background: #123; color: #fff; font-size: 48px }';
program.pipe(
  Effect.scoped,
  Effect.provide(
    Surfaces.layer({ width: 96, height: 96, css }).pipe(
      Layer.provide([NodeServices.layer, FetchHttpClient.layer]),
    ),
  ),
  NodeRuntime.runMain,
);
