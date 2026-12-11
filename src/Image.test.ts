import { assert, describe, it } from '@effect/vitest';
import { blit, crop, damage, type Image, type Rect } from './Image.ts';

const image = (width: number, height: number, fill = 0): Image => ({
  width,
  height,
  data: new Uint8Array(width * height * 4).fill(fill),
});
const set = (target: Image, x: number, y: number, value: number) =>
  target.data.fill(value, (y * target.width + x) * 4, (y * target.width + x) * 4 + 4);
const differs = (a: Image, b: Image, x: number, y: number) => {
  const at = (y * a.width + x) * 4;
  for (let c = 0; c < 4; c++) if (a.data[at + c] !== b.data[at + c]) return true;
  return false;
};
const inside = (rect: Rect, x: number, y: number) =>
  x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
const area = (rects: ReadonlyArray<Rect>) => rects.reduce((sum, r) => sum + r.width * r.height, 0);

/** What any damage must be: at most 3 rectangles in the image, covering every changed pixel, each edge on one. */
const check = (before: Image, after: Image, rects: ReadonlyArray<Rect>) => {
  assert.isAtMost(rects.length, 3);
  for (let y = 0; y < after.height; y++)
    for (let x = 0; x < after.width; x++)
      if (differs(before, after, x, y))
        assert.isTrue(
          rects.some((rect) => inside(rect, x, y)),
          `(${x}, ${y}) changed outside the damage`,
        );
  for (const r of rects) {
    assert.isTrue(r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0);
    assert.isTrue(r.x + r.width <= after.width && r.y + r.height <= after.height);
    const column = (x: number) =>
      Array.from({ length: r.height }, (_, dy) => r.y + dy).some((y) =>
        differs(before, after, x, y),
      );
    const row = (y: number) =>
      Array.from({ length: r.width }, (_, dx) => r.x + dx).some((x) =>
        differs(before, after, x, y),
      );
    assert.isTrue(
      column(r.x) && column(r.x + r.width - 1) && row(r.y) && row(r.y + r.height - 1),
      'a damage edge without a changed pixel',
    );
  }
};

describe('Image', () => {
  it('bounds exactly the pixels that changed, in any channel', () => {
    const before = image(9, 7);
    assert.deepStrictEqual(damage(before, image(9, 7)), []);
    const after = image(9, 7);
    after.data[(3 * 9 + 2) * 4 + 3] = 1; // alpha of (2, 3)
    set(after, 3, 4, 9);
    set(after, 2, 5, 9);
    assert.deepStrictEqual(damage(before, after), [{ x: 2, y: 3, width: 2, height: 3 }]);
  });

  it('keeps changes far apart in separate rectangles, and merges when that is cheaper', () => {
    const before = image(100, 60);
    const corners = image(100, 60);
    set(corners, 1, 1, 9); // a clock in one corner…
    set(corners, 2, 2, 9);
    set(corners, 97, 57, 9); // …and a counter in the other
    const apart = damage(before, corners);
    assert.deepStrictEqual(apart, [
      { x: 1, y: 1, width: 2, height: 2 },
      { x: 97, y: 57, width: 1, height: 1 },
    ]);
    // Four far corners: pairs merge where the box grows least, into the two thin columns,
    // 171 pixels instead of the 5,700 of one bounding box.
    set(corners, 97, 1, 9);
    set(corners, 1, 57, 9);
    const four = damage(before, corners);
    check(before, corners, four);
    assert.deepStrictEqual(four, [
      { x: 1, y: 1, width: 2, height: 57 },
      { x: 97, y: 1, width: 1, height: 57 },
    ]);
    assert.strictEqual(area(four), 171);
    // Two touching blocks cost no more as one.
    const blocks = image(100, 60);
    for (let y = 10; y < 20; y++) for (let x = 10; x < 30; x++) set(blocks, x, y, 9);
    for (let y = 20; y < 30; y++) for (let x = 10; x < 30; x++) set(blocks, x, y, 7);
    assert.deepStrictEqual(damage(before, blocks), [{ x: 10, y: 10, width: 20, height: 20 }]);
  });

  it('covers every changed pixel on random images, and crop + blit of each rectangle rebuilds the image', () => {
    let seed = 42;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 300; round++) {
      const width = 1 + Math.floor(random() * 40);
      const height = 1 + Math.floor(random() * 40);
      const before = image(width, height);
      for (let at = 0; at < before.data.length; at++) before.data[at] = Math.floor(random() * 4);
      const after = { ...before, data: before.data.slice() };
      for (let edits = Math.floor(random() * 8); edits > 0; edits--)
        after.data[Math.floor(random() * after.data.length)] = 200;
      const rects = damage(before, after);
      check(before, after, rects);
      for (const rect of rects) blit(before, crop(after, rect), rect.x, rect.y);
      assert.deepStrictEqual(before.data, after.data);
    }
  });

  it('compares images whose bytes do not start on a word boundary', () => {
    const backing = new Uint8Array(4 * 4 + 1);
    const odd = { width: 2, height: 2, data: backing.subarray(1) };
    const other = image(2, 2);
    set(other, 1, 1, 5);
    assert.deepStrictEqual(damage(odd, other), [{ x: 1, y: 1, width: 1, height: 1 }]);
  });
});
