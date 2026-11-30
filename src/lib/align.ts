// Recognise a saved panel in the live camera frame, on the device, with no model call.
// A saved map stores a small greyscale thumbnail of the panel as it looked when it was mapped.
// We compare edge images of that thumbnail and the live frame over a range of shifts and scales,
// and keep the best match. Then every saved button box is moved by that shift and scale.

export const REF_W = 160;
export const REF_H = 90;

export function grayFrom(source: CanvasImageSource, w = REF_W, h = REF_H): Uint8ClampedArray {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(source, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Uint8ClampedArray(w * h);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  return g;
}

export function encodeGray(g: Uint8ClampedArray): string {
  let s = "";
  for (let i = 0; i < g.length; i++) s += String.fromCharCode(g[i]);
  return btoa(s);
}

export function decodeGray(b64: string): Uint8ClampedArray {
  const s = atob(b64);
  const g = new Uint8ClampedArray(s.length);
  for (let i = 0; i < s.length; i++) g[i] = s.charCodeAt(i);
  return g;
}

function edges(g: Uint8ClampedArray, w: number, h: number): Float32Array {
  const e = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = g[i + 1] - g[i - 1];
      const gy = g[i + w] - g[i - w];
      e[i] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  return e;
}

function downsample(e: Float32Array, w: number, h: number): Float32Array {
  const w2 = w >> 1, h2 = h >> 1;
  const o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++)
    for (let x = 0; x < w2; x++) {
      const i = 2 * y * w + 2 * x;
      o[y * w2 + x] = (e[i] + e[i + 1] + e[i + w] + e[i + w + 1]) / 4;
    }
  return o;
}

/** Normalised cross-correlation of ref (scaled by s, shifted by tx, ty in pixels) against cur. */
function score(ref: Float32Array, cur: Float32Array, w: number, h: number, s: number, tx: number, ty: number, step: number) {
  let sr = 0, sc = 0, srr = 0, scc = 0, src = 0, n = 0;
  const cx = w / 2, cy = h / 2;
  for (let y = 1; y < h - 1; y += step) {
    for (let x = 1; x < w - 1; x += step) {
      // where this reference pixel lands in the current frame
      const X = Math.round((x - cx) * s + cx + tx);
      const Y = Math.round((y - cy) * s + cy + ty);
      if (X < 1 || Y < 1 || X >= w - 1 || Y >= h - 1) continue;
      const a = ref[y * w + x], b = cur[Y * w + X];
      sr += a; sc += b; srr += a * a; scc += b * b; src += a * b; n++;
    }
  }
  if (n < (w * h) / (step * step) / 3) return -1;
  const cov = src / n - (sr / n) * (sc / n);
  const va = srr / n - (sr / n) ** 2, vb = scc / n - (sc / n) ** 2;
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : -1;
}

export interface Alignment {
  scale: number;
  /** shift in normalised image units */
  tx: number;
  ty: number;
  confidence: number;
}

export function align(refGray: Uint8ClampedArray, curGray: Uint8ClampedArray, w = REF_W, h = REF_H): Alignment {
  const e1 = edges(refGray, w, h), e2 = edges(curGray, w, h);
  const r1 = downsample(e1, w, h), r2 = downsample(e2, w, h);
  const w2 = w >> 1, h2 = h >> 1;
  let best = { s: 1, tx: 0, ty: 0, c: -2 };
  for (let s = 0.8; s <= 1.21; s += 0.05) {
    for (let ty = -Math.round(h2 * 0.3); ty <= Math.round(h2 * 0.3); ty++) {
      for (let tx = -Math.round(w2 * 0.3); tx <= Math.round(w2 * 0.3); tx++) {
        const c = score(r1, r2, w2, h2, s, tx, ty, 2);
        if (c > best.c) best = { s, tx, ty, c };
      }
    }
  }
  // refine at full resolution
  let fine = { s: best.s, tx: best.tx * 2, ty: best.ty * 2, c: -2 };
  for (let s = best.s - 0.04; s <= best.s + 0.041; s += 0.02) {
    for (let ty = best.ty * 2 - 2; ty <= best.ty * 2 + 2; ty++) {
      for (let tx = best.tx * 2 - 2; tx <= best.tx * 2 + 2; tx++) {
        const c = score(e1, e2, w, h, s, tx, ty, 1);
        if (c > fine.c) fine = { s, tx, ty, c };
      }
    }
  }
  return { scale: fine.s, tx: fine.tx / w, ty: fine.ty / h, confidence: Math.max(0, fine.c) };
}

/** Moves a normalised [ymin, xmin, ymax, xmax] box by an alignment. */
export function moveBox(b: [number, number, number, number], a: Alignment): [number, number, number, number] {
  const f = (v: number, t: number) => Math.min(1, Math.max(0, (v - 0.5) * a.scale + 0.5 + t));
  return [f(b[0], a.ty), f(b[1], a.tx), f(b[2], a.ty), f(b[3], a.tx)];
}
