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
  /** vertical scale when it differs from the horizontal one (panels saved on a different device) */
  scaleY?: number;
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
  const f = (v: number, s: number, t: number) => Math.min(1, Math.max(0, (v - 0.5) * s + 0.5 + t));
  const sy = a.scaleY ?? a.scale;
  return [f(b[0], sy, a.ty), f(b[1], a.scale, a.tx), f(b[2], sy, a.ty), f(b[3], a.scale, a.tx)];
}

// Cross-device matching (ported from the Android app). A panel saved from a portrait phone camera and seen
// again through a 16:9 webcam is stretched differently, so x and y scale are searched separately (0.4 to 2.0),
// coarse at quarter resolution, then refined at half and full resolution.
function score2(ref: Float32Array, cur: Float32Array, w: number, h: number, sx: number, sy: number, tx: number, ty: number) {
  let sr = 0, sc = 0, srr = 0, scc = 0, src = 0, n = 0;
  const cx = w / 2, cy = h / 2;
  for (let y = 1; y < h - 1; y++) {
    const Y = Math.round((y - cy) * sy + cy + ty);
    if (Y < 1 || Y >= h - 1) continue;
    for (let x = 1; x < w - 1; x++) {
      const X = Math.round((x - cx) * sx + cx + tx);
      if (X < 1 || X >= w - 1) continue;
      const a = ref[y * w + x], b = cur[Y * w + X];
      sr += a; sc += b; srr += a * a; scc += b * b; src += a * b; n++;
    }
  }
  if (n < (w * h) / 4) return -1;
  const cov = src / n - (sr / n) * (sc / n);
  const va = srr / n - (sr / n) ** 2, vb = scc / n - (sc / n) ** 2;
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : -1;
}

function wideAlign(refGray: Uint8ClampedArray, curGray: Uint8ClampedArray, w: number, h: number): Alignment {
  const e1 = edges(refGray, w, h), e2 = edges(curGray, w, h);
  const hw = w >> 1, hh = h >> 1;
  const h1 = downsample(e1, w, h), h2 = downsample(e2, w, h);
  const qw = hw >> 1, qh = hh >> 1;
  const q1 = downsample(h1, hw, hh), q2 = downsample(h2, hw, hh);
  const scales: number[] = [];
  for (let s = 0.4; s <= 2.05; s *= 1.12) scales.push(s);
  let b = { sx: 1, sy: 1, tx: 0, ty: 0, c: -2 };
  const rx = Math.round(qw * 0.6), ry = Math.round(qh * 0.6);
  for (const sx of scales)
    for (const sy of scales) {
      if (sy / sx > 3 || sx / sy > 3) continue;
      for (let ty = -ry; ty <= ry; ty += 2)
        for (let tx = -rx; tx <= rx; tx += 2) {
          const c = score2(q1, q2, qw, qh, sx, sy, tx, ty);
          if (c > b.c) b = { sx, sy, tx, ty, c };
        }
    }
  let sx0 = b.sx, sy0 = b.sy, tx0 = b.tx * 2, ty0 = b.ty * 2, bc = b.c;
  for (let level = 0; level < 2; level++) {
    const [lw, lh, r1, r2] = level === 0 ? [hw, hh, h1, h2] : [w, h, e1, e2];
    const span = level === 0 ? 5 : 2;
    let best = -2, n = { sx: sx0, sy: sy0, tx: tx0, ty: ty0 };
    for (let dsx = -span; dsx <= span; dsx++)
      for (let dsy = -span; dsy <= span; dsy++) {
        const sx = sx0 * (1 + dsx * 0.02), sy = sy0 * (1 + dsy * 0.02);
        for (let ty = ty0 - 3; ty <= ty0 + 3; ty++)
          for (let tx = tx0 - 3; tx <= tx0 + 3; tx++) {
            const c = score2(r1, r2, lw, lh, sx, sy, tx, ty);
            if (c > best) { best = c; n = { sx, sy, tx, ty }; }
          }
      }
    sx0 = n.sx; sy0 = n.sy;
    if (level === 0) { tx0 = n.tx * 2; ty0 = n.ty * 2; } else { tx0 = n.tx; ty0 = n.ty; bc = best; }
  }
  return { scale: sx0, scaleY: sy0, tx: tx0 / w, ty: ty0 / h, confidence: Math.max(0, bc) };
}

/** Plain alignment first; if it is weak, the wider search for panels saved on another device. */
export function alignAcrossDevices(refGray: Uint8ClampedArray, curGray: Uint8ClampedArray, w = REF_W, h = REF_H): Alignment {
  const plain = align(refGray, curGray, w, h);
  if (plain.confidence >= 0.6) return plain;
  const wide = wideAlign(refGray, curGray, w, h);
  return wide.confidence >= plain.confidence ? wide : plain;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Follows a panel from frame to frame for handheld use: searches a small window around the last position,
 * ignoring the area covered by the hand, so a phone held in one hand keeps the saved keys on the panel.
 */
export function track(refGray: Uint8ClampedArray, curGray: Uint8ClampedArray, prev: Alignment, hand: Rect | null, w = REF_W, h = REF_H): Alignment {
  const e1 = edges(refGray, w, h), e2 = edges(curGray, w, h);
  const cx = w / 2, cy = h / 2;
  const ptx = prev.tx * w, pty = prev.ty * h;
  const psx = prev.scale, psy = prev.scaleY ?? prev.scale;
  let best = { sx: psx, sy: psy, tx: ptx, ty: pty, c: -2 };
  for (let ds = -3; ds <= 3; ds++) {
    const sx = psx * (1 + ds * 0.02), sy = psy * (1 + ds * 0.02);
    for (let ty = Math.round(pty) - 6; ty <= Math.round(pty) + 6; ty++) {
      for (let tx = Math.round(ptx) - 6; tx <= Math.round(ptx) + 6; tx++) {
        let sr = 0, sc = 0, srr = 0, scc = 0, src = 0, n = 0;
        for (let y = 1; y < h - 1; y += 2) {
          const Y = Math.round((y - cy) * sy + cy + ty);
          if (Y < 1 || Y >= h - 1) continue;
          for (let x = 1; x < w - 1; x += 2) {
            const X = Math.round((x - cx) * sx + cx + tx);
            if (X < 1 || X >= w - 1) continue;
            if (hand && X >= hand.x0 * w && X <= hand.x1 * w && Y >= hand.y0 * h && Y <= hand.y1 * h) continue;
            const a = e1[y * w + x], b = e2[Y * w + X];
            sr += a; sc += b; srr += a * a; scc += b * b; src += a * b; n++;
          }
        }
        if (n < 300) continue;
        const cov = src / n - (sr / n) * (sc / n);
        const va = srr / n - (sr / n) ** 2, vb = scc / n - (sc / n) ** 2;
        const c = va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : -1;
        if (c > best.c) best = { sx, sy, tx, ty, c };
      }
    }
  }
  return { scale: best.sx, scaleY: best.sy, tx: best.tx / w, ty: best.ty / h, confidence: Math.max(0, best.c) };
}
