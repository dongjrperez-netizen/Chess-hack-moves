// Board coordinates: x = file (a-file's left edge is 0, h-file's right edge is 8),
// y = rank (0 at White's edge, 8 at Black's edge), z = height above the board.
// The unit is one square.

/** Homography taking the board corners a1, h1, h8, a8 to the given image points. */
export function homographyFromCorners(corners) {
  const from = [[0, 0], [8, 0], [8, 8], [0, 8]];
  const m = [];
  from.forEach(([x, y], i) => {
    const [u, v] = corners[i];
    m.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    m.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  });
  const h = solve(m);
  return h && [...h, 1];
}

/** Gauss-Jordan on an n x (n+1) matrix. Returns null when it is singular. */
export function solve(m) {
  const n = m.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-10) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = m[r][c] / m[c][c];
      for (let j = c; j <= n; j++) m[r][j] -= k * m[c][j];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

export function project(h, x, y) {
  const w = h[6] * x + h[7] * y + h[8];
  return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
}

/** True when the four points form a convex quad wound like a1, h1, h8, a8 seen from above. */
export function isUsableQuad(c) {
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = c[i], [bx, by] = c[(i + 1) % 4], [dx, dy] = c[(i + 2) % 4];
    const cross = (bx - ax) * (dy - by) - (by - ay) * (dx - bx);
    // Image y points down, so a counter-clockwise board winds negative.
    if (cross >= -1) return false;
  }
  return true;
}

/**
 * Recovers how height above the board appears in the image, so that tall pieces can be
 * modelled. The camera's focal length is estimated from the board's perspective.
 */
export function cameraFromCorners(corners, width, height) {
  const cx = width / 2, cy = height / 2, long = Math.max(width, height);
  const h = homographyFromCorners(corners.map(([u, v]) => [(u - cx) / long, (v - cy) / long]));
  if (!h) return null;
  const a1 = h[0] * h[1] + h[3] * h[4], b1 = h[6] * h[7];
  const a2 = h[0] ** 2 + h[3] ** 2 - h[1] ** 2 - h[4] ** 2, b2 = h[6] ** 2 - h[7] ** 2;
  const inv = -(a1 * b1 + a2 * b2) / (a1 * a1 + a2 * a2);
  let f = inv > 0 ? 1 / Math.sqrt(inv) : 0.8;
  // A nearly overhead view says little about focal length; keep to what phones have.
  if (!(f >= 0.55 && f <= 1.5)) f = 0.8;

  const col = (i) => [h[i] / f, h[i + 3] / f, h[i + 6]];
  let r1 = col(0), r2 = col(1), t = col(2);
  const scale = (Math.hypot(...r1) + Math.hypot(...r2)) / 2;
  [r1, r2, t] = [r1, r2, t].map((v) => v.map((n) => n / scale));
  let r3 = [
    r1[1] * r2[2] - r1[2] * r2[1],
    r1[2] * r2[0] - r1[0] * r2[2],
    r1[0] * r2[1] - r1[1] * r2[0],
  ];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let camZ = -dot(r3, t);
  if (camZ < 0) { r3 = r3.map((n) => -n); camZ = -camZ; }
  const position = [-dot(r1, t), -dot(r2, t), camZ];
  return {
    position,
    project(x, y, z) {
      const p = [0, 1, 2].map((i) => r1[i] * x + r2[i] * y + r3[i] * z + t[i]);
      return [(f * p[0]) / p[2] * long + cx, (f * p[1]) / p[2] * long + cy];
    },
  };
}

export function convexHull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (pts) => {
    const out = [];
    for (const q of pts) {
      while (out.length > 1) {
        const a = out[out.length - 2], b = out[out.length - 1];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(q);
    }
    out.pop();
    return out;
  };
  return [...half(p), ...half(p.reverse())];
}

/** Indices of the pixels inside a convex polygon. */
export function fillPolygon(poly, width, height) {
  const out = [];
  const ys = poly.map((p) => p[1]);
  const y0 = Math.max(0, Math.ceil(Math.min(...ys))), y1 = Math.min(height - 1, Math.floor(Math.max(...ys)));
  for (let y = y0; y <= y1; y++) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
      if ((ay <= y) === (by <= y)) continue;
      const x = ax + ((y - ay) / (by - ay)) * (bx - ax);
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    for (let x = Math.max(0, Math.ceil(lo)); x <= Math.min(width - 1, hi); x++) out.push(y * width + x);
  }
  return out;
}
