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
 * A surface drawn anew. `damage` holds up to three rectangles covering the
 * pixels that changed since the previous frame of the same surface;
 * `undefined` means the whole image (a first draw, a new size, a surface
 * added again, or after `invalidate`).
 */
export const Drawn = Schema.TaggedStruct('Drawn', {
  surface: Schema.String,
  image: Image,
  damage: Schema.UndefinedOr(Schema.Array(Rect)),
});
export type Drawn = typeof Drawn.Type;

/** A surface that is no longer drawn: the view stopped marking it. */
export const Removed = Schema.TaggedStruct('Removed', { surface: Schema.String });
export type Removed = typeof Removed.Type;

/** What a consumer receives: a surface drawn, or gone. */
export const Frame = Schema.Union([Drawn, Removed]);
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

/** Inclusive edges, cheaper to merge than x/y/width/height. */
interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
const area = (box: Box) => (box.x1 - box.x0 + 1) * (box.y1 - box.y0 + 1);
const union = (a: Box, b: Box): Box => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
});
/** How many pixels merging two boxes adds beyond the two of them. */
const growth = (a: Box, b: Box) => area(union(a, b)) - area(a) - area(b);

/** Merges the pair of boxes whose union grows least. */
const mergeCheapest = (boxes: Array<Box>) => {
  let best = Infinity;
  let [i, j] = [0, 1];
  for (let p = 0; p < boxes.length; p++)
    for (let q = p + 1; q < boxes.length; q++) {
      const cost = growth(boxes[p] as Box, boxes[q] as Box);
      if (cost < best) [best, i, j] = [cost, p, q];
    }
  boxes[i] = union(boxes[i] as Box, boxes[j] as Box);
  boxes.splice(j, 1);
  return best;
};

/** Changed pixels closer than this on a row belong to one span. */
const gap = 8;
/**
 * What one more rectangle costs a consumer, in pixels: a write has a fixed
 * cost (a USB transfer, a draw call), so two boxes become one when the union
 * adds fewer pixels than this.
 */
const overhead = 256;

/**
 * Rectangles covering every pixel that differs between two images of the
 * same size, at most `max` of them; empty when the images are identical.
 *
 * Each row is cut into spans of changed pixels. A span joins the boxes as one
 * of its own, and when there are more than `max`, the two whose union grows
 * least are merged, as Slint's partial renderer does: a span under a box
 * joins it for free, while changes far apart stay apart. At the end, boxes
 * are merged while their union adds fewer than `overhead` pixels to the two
 * (LVGL's rule, plus the fixed cost of a write), so overlapping, touching or
 * close boxes become one. Every edge of every box has a changed pixel on it.
 */
export const damage = (before: Image, after: Image, max = 3): ReadonlyArray<Rect> => {
  const { width, height } = after;
  const a = words(before.data);
  const b = words(after.data);
  const boxes: Array<Box> = [];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let x = 0;
    for (;;) {
      while (x < width && a[row + x] === b[row + x]) x++;
      if (x >= width) break;
      const start = x;
      let end = x;
      for (x++; x < width && x - end <= gap; x++) if (a[row + x] !== b[row + x]) end = x;
      boxes.push({ x0: start, y0: y, x1: end, y1: y });
      if (boxes.length > max) mergeCheapest(boxes);
      x = end + 1;
    }
  }
  while (boxes.length > 1) {
    const kept = boxes.slice();
    if (mergeCheapest(boxes) > overhead) {
      boxes.splice(0, boxes.length, ...kept);
      break;
    }
  }
  return boxes.map((box) => ({
    x: box.x0,
    y: box.y0,
    width: box.x1 - box.x0 + 1,
    height: box.y1 - box.y0 + 1,
  }));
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
