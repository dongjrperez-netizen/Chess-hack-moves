import { solve } from './geometry.js';

/*
 * Holds the picture still. A phone in a hand, or a bumped table, shifts the whole image a
 * few pixels, which would look like every piece moving. This finds the homography that
 * lines a new frame up with the reference picture (Gauss-Newton on brightness, with
 * brightness gain and offset solved too, ignoring pixels where a hand or a moved piece
 * makes the pictures disagree).
 */

const STEP = 3;          // use every third pixel each way
const ROUNDS = 8;

const multiply = (a, b) => {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return out.map((n) => n / out[8]);
};
const invert = ([a, b, c, d, e, f, g, h, i]) => {
  const A = e * i - f * h, B = c * h - b * i, C = b * f - c * e;
  const m = [A, B, C, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
  const det = a * A + d * B + g * C;
  return m.map((n) => n / det);
};

export class Steady {
  constructor(width, height, region) {
    Object.assign(this, { width, height });
    this.half = Math.max(width, height) / 2;
    this.points = region.filter((p) => {
      const x = p % width, y = (p / width) | 0;
      return x % STEP === 0 && y % STEP === 0 && x > 3 && y > 3 && x < width - 4 && y < height - 4;
    });
    /** Takes reference pixels to frame pixels, in coordinates centred and scaled to about +-1. */
    this.warp = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }

  /** @param picture RGB floats the following frames should line up with */
  setReference(picture) {
    const { width: w, half, points, height } = this;
    const grey = this.#soften(this.#grey(picture));
    this.rows = new Float64Array(points.length * 10);
    this.target = new Float64Array(points.length);
    points.forEach((p, k) => {
      const x = ((p % w) - w / 2) / half, y = (((p / w) | 0) - height / 2) / half;
      const gx = ((grey[p + 1] - grey[p - 1]) / 2) * half, gy = ((grey[p + w] - grey[p - w]) / 2) * half;
      const g = gx * x + gy * y;
      this.rows.set([gx * x, gx * y, gx, gy * x, gy * y, gy, -x * g, -y * g, grey[p], 1], k * 10);
      this.target[k] = grey[p];
    });
  }

  /** Lines a frame up with the reference. Returns false when it cannot be matched. */
  follow(picture) {
    const grey = this.#soften(this.#grey(picture));
    if (!this.missing && this.#refine(grey, this.warp)) return true;
    // The view jumped or was blocked: look for the board around where it was.
    this.missing = !this.#search(grey).some((start) => this.#refine(grey, start));
    return !this.missing;
  }

  /** Best few shifts of the picture, by correlation with the reference. */
  #search(grey) {
    const { points, target, width: w, height: h, half, warp } = this;
    const found = [];
    const reach = Math.round(half * 0.35), step = 5;
    const sample = [];
    for (let k = 0; k < points.length; k += 7) sample.push([points[k] % w, (points[k] / w) | 0, target[k]]);
    for (const base of [warp, [1, 0, 0, 0, 1, 0, 0, 0, 1]]) {
      const here = sample.map(([px, py, t]) => {
        const x = (px - w / 2) / half, y = (py - h / 2) / half, d = base[6] * x + base[7] * y + base[8];
        return [((base[0] * x + base[1] * y + base[2]) / d) * half + w / 2, ((base[3] * x + base[4] * y + base[5]) / d) * half + h / 2, t];
      });
      for (let dy = -reach; dy <= reach; dy += step) {
        for (let dx = -reach; dx <= reach; dx += step) {
          let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0;
          for (const [px, py, t] of here) {
            const x = (px + dx) | 0, y = (py + dy) | 0;
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            const g = grey[y * w + x];
            n++; a += g; b += t; aa += g * g; bb += t * t; ab += g * t;
          }
          if (n < here.length * 0.6) continue;
          const match = (n * ab - a * b) / Math.sqrt((n * aa - a * a) * (n * bb - b * b) + 1);
          found.push({ match, start: multiply([1, 0, dx / half, 0, 1, dy / half, 0, 0, 1], base) });
        }
      }
    }
    return found.filter((f) => f.match > 0.35).sort((a, b) => b.match - a.match).slice(0, 3).map((f) => f.start);
  }

  #refine(grey, start) {
    const { points, rows, target, width: w, height: h, half } = this;
    let warp = start, gain = 1, offset = 0, spread = 25, agreeing = 0;
    const residual = new Float64Array(points.length);
    for (let round = 0; round < ROUNDS; round++) {
      const m = Array.from({ length: 10 }, () => new Array(11).fill(0));
      const sizes = [];
      for (let k = 0; k < points.length; k++) {
        const x = ((points[k] % w) - w / 2) / half, y = (((points[k] / w) | 0) - h / 2) / half;
        const d = warp[6] * x + warp[7] * y + warp[8];
        const u = ((warp[0] * x + warp[1] * y + warp[2]) / d) * half + w / 2;
        const v = ((warp[3] * x + warp[4] * y + warp[5]) / d) * half + h / 2;
        if (!(u >= 1 && v >= 1 && u < w - 2 && v < h - 2)) { residual[k] = NaN; continue; }
        const i = u | 0, j = v | 0, a = u - i, b = v - j, q = j * w + i;
        const now = (grey[q] * (1 - a) + grey[q + 1] * a) * (1 - b) + (grey[q + w] * (1 - a) + grey[q + w + 1] * a) * b;
        residual[k] = now - gain * target[k] - offset;
        if (k % 4 === 0) sizes.push(Math.abs(residual[k]));
      }
      if (sizes.length < points.length / 8) return false;
      sizes.sort((a, b) => a - b);
      spread = Math.max(4, sizes[sizes.length >> 1] * 4);
      let kept = 0, seen = 0;
      for (let k = 0; k < points.length; k++) {
        const r = residual[k];
        if (Number.isNaN(r)) continue;
        seen++;
        const t = 1 - (r / spread) ** 2;
        if (t <= 0) continue;
        kept++;
        const weight = t * t, o = k * 10;
        for (let i = 0; i < 10; i++) {
          const wi = weight * rows[o + i];
          for (let j = i; j < 10; j++) m[i][j] += wi * rows[o + j];
          m[i][10] += wi * r;
        }
      }
      agreeing = kept / seen;
      for (let i = 0; i < 10; i++) {
        for (let j = 0; j < i; j++) m[i][j] = m[j][i];
        m[i][i] *= 1.0001;
      }
      const s = solve(m);
      if (!s) return false;
      gain += s[8];
      offset += s[9];
      warp = multiply(warp, invert([1 + s[0], s[1], s[2], s[3], 1 + s[4], s[5], s[6], s[7], 1]));
      if (Math.max(...s.slice(0, 8).map(Math.abs)) * half < 0.03) break;
    }
    const centreShift = Math.hypot(warp[2] - start[2], warp[5] - start[5]);
    // A bare table also "fits" if brightness may be scaled away, hence the gain limits.
    if (!warp.every(Number.isFinite) || agreeing < 0.4 || spread > 60 || gain < 0.35 || gain > 2.8 || centreShift > 0.2 || Math.abs(warp[0] - 1) > 0.5) return false;
    this.warp = warp;
    return true;
  }

  /** The frame as it would look from the reference's viewpoint, for the given pixels. */
  apply(picture, region) {
    const { width: w, height: h, half, warp } = this;
    const out = new Float32Array(picture.length);
    for (const p of region) {
      const x = ((p % w) - w / 2) / half, y = (((p / w) | 0) - h / 2) / half;
      const d = warp[6] * x + warp[7] * y + warp[8];
      const u = Math.max(0, Math.min(w - 1.01, ((warp[0] * x + warp[1] * y + warp[2]) / d) * half + w / 2));
      const v = Math.max(0, Math.min(h - 1.01, ((warp[3] * x + warp[4] * y + warp[5]) / d) * half + h / 2));
      const i = u | 0, j = v | 0, a = u - i, b = v - j, q = (j * w + i) * 3;
      for (let c = 0; c < 3; c++) {
        out[p * 3 + c] = (picture[q + c] * (1 - a) + picture[q + 3 + c] * a) * (1 - b)
          + (picture[q + w * 3 + c] * (1 - a) + picture[q + w * 3 + 3 + c] * a) * b;
      }
    }
    return out;
  }

  /** Where a point of the reference picture is in the latest frame. */
  locate([px, py]) {
    const { width: w, height: h, half, warp } = this;
    const x = (px - w / 2) / half, y = (py - h / 2) / half, d = warp[6] * x + warp[7] * y + warp[8];
    return [((warp[0] * x + warp[1] * y + warp[2]) / d) * half + w / 2, ((warp[3] * x + warp[4] * y + warp[5]) / d) * half + h / 2];
  }

  #grey(rgb) {
    const out = new Float32Array(this.width * this.height);
    for (let p = 0; p < out.length; p++) out[p] = (rgb[p * 3] + 2 * rgb[p * 3 + 1] + rgb[p * 3 + 2]) / 4;
    return out;
  }

  /** 5x5 box blur, so that a shift of a few pixels still overlaps. */
  #soften(src) {
    const { width: w, height: h } = this;
    const mid = Float32Array.from(src), out = Float32Array.from(src);
    for (let y = 0; y < h; y++) for (let x = 2, p = y * w + 2; x < w - 2; x++, p++) mid[p] = (src[p - 2] + src[p - 1] + src[p] + src[p + 1] + src[p + 2]) / 5;
    for (let y = 2; y < h - 2; y++) for (let x = 0, p = y * w; x < w; x++, p++) out[p] = (mid[p - 2 * w] + mid[p - w] + mid[p] + mid[p + w] + mid[p + 2 * w]) / 5;
    return out;
  }
}
