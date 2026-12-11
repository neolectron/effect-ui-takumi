import { Schema } from 'effect';

/** A rectangle of an image, in pixels. */
export const Rect = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
});
export type Rect = typeof Rect.Type;

/** An image as RGBA bytes, row by row, 4 bytes a pixel. */
export const Image = Schema.Struct({
  width: Schema.Int,
  height: Schema.Int,
  data: Schema.Uint8Array,
});
export type Image = typeof Image.Type;

/**
 * A surface drawn anew. `damage` bounds the pixels that changed since the
 * previous frame of the same surface; `undefined` means the whole image (a
 * first draw, a new size, or after `invalidate`).
 */
export const Frame = Schema.Struct({
  surface: Schema.String,
  image: Image,
  damage: Schema.UndefinedOr(Rect),
});
export type Frame = typeof Frame.Type;

/** The whole of an image as a rectangle. */
export const bounds = (image: Image): Rect => ({
  x: 0,
  y: 0,
  width: image.width,
  height: image.height,
});

const words = (data: Uint8Array) =>
  data.byteOffset % 4 === 0
    ? new Uint32Array(data.buffer, data.byteOffset, data.length / 4)
    : new Uint32Array(data.slice().buffer);

/**
 * The smallest rectangle holding every pixel that differs between two images
 * of the same size, or `undefined` when they are identical. Rows are compared
 * a pixel (one 32-bit word) at a time, and only the columns not yet known to
 * differ are scanned from each side.
 */
export const damage = (before: Image, after: Image): Rect | undefined => {
  const { width, height } = after;
  const a = words(before.data);
  const b = words(after.data);
  let top = -1;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let from = 0;
    while (from < width && a[row + from] === b[row + from]) from++;
    if (from === width) continue;
    let to = width - 1;
    while (to > right && a[row + to] === b[row + to]) to--;
    if (top < 0) top = y;
    bottom = y;
    if (from < left) left = from;
    if (to > right) right = to;
  }
  return top < 0
    ? undefined
    : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
};

/** The pixels of `rect` in `image`, as an image of their own. */
export const crop = (image: Image, rect: Rect): Image => {
  if (rect.x === 0 && rect.y === 0 && rect.width === image.width && rect.height === image.height)
    return image;
  const data = new Uint8Array(rect.width * rect.height * 4);
  for (let row = 0; row < rect.height; row++) {
    const start = ((rect.y + row) * image.width + rect.x) * 4;
    data.set(image.data.subarray(start, start + rect.width * 4), row * rect.width * 4);
  }
  return { width: rect.width, height: rect.height, data };
};

/** Copies `patch` into `image` at `x`, `y`, in place: how a consumer applies a frame's damage. */
export const blit = (image: Image, patch: Image, x: number, y: number): void => {
  for (let row = 0; row < patch.height; row++)
    image.data.set(
      patch.data.subarray(row * patch.width * 4, (row + 1) * patch.width * 4),
      ((y + row) * image.width + x) * 4,
    );
};
