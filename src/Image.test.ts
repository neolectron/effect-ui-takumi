import { assert, describe, it } from '@effect/vitest';
import { blit, crop, damage, type Image } from './Image.ts';

const image = (width: number, height: number, fill = 0): Image => ({
  width,
  height,
  data: new Uint8Array(width * height * 4).fill(fill),
});
const set = (target: Image, x: number, y: number, value: number) =>
  target.data.fill(value, (y * target.width + x) * 4, (y * target.width + x) * 4 + 4);

/** Every differing pixel, the slow way. */
const brute = (a: Image, b: Image) => {
  let [left, top, right, bottom] = [Infinity, Infinity, -1, -1];
  for (let y = 0; y < a.height; y++)
    for (let x = 0; x < a.width; x++)
      for (let c = 0; c < 4; c++)
        if (a.data[(y * a.width + x) * 4 + c] !== b.data[(y * a.width + x) * 4 + c]) {
          left = Math.min(left, x);
          right = Math.max(right, x);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
  return right < 0
    ? undefined
    : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
};

describe('Image', () => {
  it('bounds exactly the pixels that changed, in any channel', () => {
    const before = image(9, 7);
    assert.isUndefined(damage(before, image(9, 7)));
    const after = image(9, 7);
    after.data[(3 * 9 + 2) * 4 + 3] = 1; // alpha of (2, 3)
    set(after, 6, 5, 9);
    set(after, 0, 4, 9);
    assert.deepStrictEqual(damage(before, after), { x: 0, y: 3, width: 7, height: 3 });
  });

  it('matches a brute-force diff on random images, and crop + blit rebuilds the new image', () => {
    let seed = 42;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 200; round++) {
      const width = 1 + Math.floor(random() * 20);
      const height = 1 + Math.floor(random() * 20);
      const before = image(width, height);
      for (let at = 0; at < before.data.length; at++) before.data[at] = Math.floor(random() * 4);
      const after = { ...before, data: before.data.slice() };
      for (let edits = Math.floor(random() * 4); edits > 0; edits--)
        after.data[Math.floor(random() * after.data.length)] = 200;
      const rect = damage(before, after);
      assert.deepStrictEqual(rect, brute(before, after));
      if (rect) blit(before, crop(after, rect), rect.x, rect.y);
      assert.deepStrictEqual(before.data, after.data);
    }
  });

  it('compares images whose bytes do not start on a word boundary', () => {
    const backing = new Uint8Array(4 * 4 + 1);
    const odd = { width: 2, height: 2, data: backing.subarray(1) };
    const other = image(2, 2);
    set(other, 1, 1, 5);
    assert.deepStrictEqual(damage(odd, other), { x: 1, y: 1, width: 1, height: 1 });
  });
});
