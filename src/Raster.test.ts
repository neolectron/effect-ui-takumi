import { NodeServices } from '@effect/platform-node';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { images, Raster } from './Raster.ts';
import { fakeHttp } from './testing/Deck.ts';

const font = new URL('../assets/fonts/LiberationSans-Regular.ttf', import.meta.url).pathname;
const raster = (
  options: Parameters<typeof Raster.layer>[0],
  routes = {},
  requests: Array<string> = [],
) => Raster.layer(options).pipe(Layer.provide([NodeServices.layer, fakeHttp(routes, requests)]));

const red = '<div style="display:flex;width:16px;height:16px;background-color:#ff0000"></div>';
const size = { width: 16, height: 16 };
const middle = (image: { data: Uint8Array }) =>
  Array.from(image.data.subarray((8 * 16 + 8) * 4, (8 * 16 + 8) * 4 + 3));

describe('Raster', () => {
  it('finds the remote images a surface draws, and only those', () => {
    assert.deepStrictEqual(
      images(
        `<div style="background-image:url(&quot;https://a.test/a.jpg?x=1&amp;y=2&quot;)"><img src="http://b.test/b.png"><img src="data:image/png;base64,AA"><i style="background:url('https://a.test/a.jpg?x=1&amp;y=2')"></i></div>`,
      ),
      ['https://a.test/a.jpg?x=1&y=2', 'http://b.test/b.png'],
    );
  });

  it.effect('draws a batch in parallel to the same pixels as one at a time', () =>
    Effect.gen(function* () {
      const { rgba } = yield* Raster;
      const html = Array.from(
        { length: 16 },
        (_, n) =>
          `<div class="k"><svg viewBox="0 0 10 10" width="40" height="40"><circle class="ring" cx="5" cy="5" r="${1 + (n % 4)}"/></svg><span>${n * 37}</span></div>`,
      );
      const css =
        '.k{display:flex;width:100%;height:100%;background:#123;color:#fff;font-size:20px}.ring{fill:#0f0}';
      const draw = (markup: string) => rgba(markup, { width: 72, height: 72 }, css);
      const one = yield* Effect.forEach(html, draw, { concurrency: 1 });
      const all = yield* Effect.forEach(html, draw, { concurrency: 'unbounded' });
      assert.deepStrictEqual(all, one);
      // The stylesheet reached the inline svg: the ring is green.
      assert.isAbove(one[3]?.data.filter((v, i) => i % 4 === 1 && v === 255).length ?? 0, 100);
    }).pipe(Effect.provide(raster({}))),
  );

  it.effect(
    'downloads an image once; one that fails is left out, and tried again after the retry delay',
    () => {
      const requests: Array<string> = [];
      let art: Uint8Array = new Uint8Array();
      return Effect.gen(function* () {
        const { rgba, encode } = yield* Raster;
        art = yield* encode(red, size, '', 'png');
        const draw = (src: string) =>
          rgba(
            `<div class="art" style="background-image:url(&quot;${src}&quot;)"></div>`,
            size,
            '.art{display:flex;width:16px;height:16px;background-color:#000;background-size:cover}',
          );
        assert.deepStrictEqual(middle(yield* draw('http://art.test/art.png')), [255, 0, 0]);
        assert.deepStrictEqual(middle(yield* draw('http://art.test/art.png')), [255, 0, 0]);
        assert.deepStrictEqual(middle(yield* draw('http://art.test/gone.png')), [0, 0, 0]);
        assert.deepStrictEqual(middle(yield* draw('http://art.test/gone.png')), [0, 0, 0]);
        assert.deepStrictEqual(requests, ['http://art.test/art.png', 'http://art.test/gone.png']);

        yield* TestClock.adjust('31 seconds');
        yield* draw('http://art.test/gone.png');
        yield* draw('http://art.test/art.png');
        assert.strictEqual(requests.length, 3);
        assert.strictEqual(requests[2], 'http://art.test/gone.png');
      }).pipe(
        Effect.provide(
          raster({ imageRetry: '30 seconds' }, { 'http://art.test/art.png': () => art }, requests),
        ),
      );
    },
  );

  it.effect('registers fonts from a path, as the fallback chain', () =>
    Effect.gen(function* () {
      const text =
        '<div style="display:flex;width:100%;height:100%;background:#000;color:#fff;font-size:20px">Quartz glyph</div>';
      const withFont = yield* Raster.use((_) => _.rgba(text, { width: 160, height: 30 }, '')).pipe(
        Effect.provide(raster({ fonts: [{ path: font, name: 'Liberation Sans' }] })),
      );
      const bundled = yield* Raster.use((_) => _.rgba(text, { width: 160, height: 30 }, '')).pipe(
        Effect.provide(raster({})),
      );
      assert.notDeepEqual(withFont.data, bundled.data);
      const missing = yield* Effect.flip(
        Raster.use(() => Effect.void).pipe(
          Effect.provide(raster({ fonts: [{ path: '/nope.ttf' }] })),
        ),
      );
      assert.isDefined(missing);
    }),
  );
});
