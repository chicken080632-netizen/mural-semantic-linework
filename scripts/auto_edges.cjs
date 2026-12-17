'use strict';
// Add coverage only where the original pigment and a nearby guide edge agree.
// Coordinates are native except the two signed distance fields, sampled at k.
const { createCanvas, Path2D } = require('@napi-rs/canvas');
const clamp = (x) => Math.max(0, Math.min(1, x));
function protections(r, old) {
  const [X, Y, w, h] = r.box,
    cv = createCanvas(w, h),
    c = cv.getContext('2d');
  c.translate(-X, -Y);
  c.lineJoin = c.lineCap = 'round';
  for (const [id, , width, d] of r.layers) {
    if (id && width === 0) continue;
    const p = new Path2D(d);
    if (!width) c.fill(p);
    c.lineWidth = width + 5;
    c.stroke(p);
  }
  for (const [, x, y] of r.probes) c.fillRect(x - 3, y - 3, 7, 7);
  const blocks = c.getImageData(0, 0, w, h).data;
  const exterior = new Uint8Array(w * h),
    q = new Uint32Array(w * h);
  let n = 0;
  function visit(i) {
    if (!exterior[i] && old[i] < 128) {
      exterior[i] = 1;
      q[n++] = i;
    }
  }
  for (let x = 0; x < w; x++) {
    visit(x);
    visit(w * (h - 1) + x);
  }
  for (let y = 0; y < h; y++) {
    visit(y * w);
    visit(y * w + w - 1);
  }
  for (let j = 0; j < n; j++) {
    const i = q[j];
    if (i % w) visit(i - 1);
    if (i % w < w - 1) visit(i + 1);
    if (i >= w) visit(i - w);
    if (i < w * (h - 1)) visit(i + w);
  }
  // Lock every enclosed void and its inner fringe, including fragile diagonal gaps.
  const lock = new Uint8Array(w * h);
  for (let i = 0; i < old.length; i++) {
    if (blocks[i * 4 + 3]) lock[i] = 1;
    if (old[i] < 128 && !exterior[i])
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) lock[i + y * w + x] = 1;
  }
  return lock;
}
function propose({ r, old, source, a, b, k, samples, weight, band }) {
  const [X, Y, w, h] = r.box,
    W = w * k,
    lock = protections(r, old),
    N = w * h;
  const conf = new Float32Array(N),
    veto = new Uint8Array(N);
  const idx = (x, y) => Math.floor(y * k) * W + Math.floor(x * k);
  const rgb = (i, j) =>
    Math.hypot(
      source[3 * i] - source[3 * j],
      source[3 * i + 1] - source[3 * j + 1],
      source[3 * i + 2] - source[3 * j + 2],
    );
  const stats = { locked: 0, drift: 0, texture: 0, eligible: 0 };
  const ring = [];
  for (let i = 0; i < 24; i++)
    ring.push(
      Math.round(4 * Math.sin((i * Math.PI) / 12)) * w +
        Math.round(4 * Math.cos((i * Math.PI) / 12)),
    );
  for (let y = 5; y < h - 5; y++)
    for (let x = 5; x < w - 5; x++) {
      const i = y * w + x,
        j = idx(x + 0.5, y + 0.5),
        da = a[j] / k,
        db = b[j] / k;
      if (old[i] === 255 || da < -band - 0.5 || db < -1) continue;
      if (lock[i]) {
        stats.locked++;
        continue;
      }
      // Multiple foreground arcs in a 4 px neighbourhood suggest a gap or parallel strokes.
      let arcs = 0,
        inside = 0,
        prev = old[i + ring.at(-1)] >= 128;
      for (const off of ring) {
        const cur = old[i + off] >= 128;
        if (cur && !prev) arcs++;
        if (cur) inside++;
        prev = cur;
      }
      const shift = db - da;
      if (arcs !== 1 || inside > 15 || shift > 6 || shift <= 0) {
        veto[i] = 1;
        stats.drift++;
        continue;
      }
      let disagree = 0,
        common = 0,
        near = -1,
        far = -1,
        nearD = 99,
        farD = 99;
      for (let u = -5; u <= 5; u++)
        for (let v = -5; v <= 5; v++) {
          const t = i + v * w + u,
            z = j + (v * W + u) * k,
            d = u * u + v * v;
          if (a[z] > 0 !== b[z] > 0) disagree++;
          else if (a[z] > 0) common++;
          if (a[z] >= k * 0.9 && d < nearD) {
            near = t;
            nearD = d;
          }
          if (a[z] < -2 * k && b[z] < -1.25 * k && d < farD) {
            far = t;
            farD = d;
          }
        }
      if (near < 0 || far < 0 || disagree > 45 || common < 8) {
        veto[i] = 1;
        stats.drift++;
        continue;
      }
      // Compare against local foreground/background, suppress texture and blank wall.
      const fg = rgb(i, near),
        bg = rgb(i, far),
        contrast = rgb(near, far);
      const support = clamp(0.58 + (bg - fg) / (contrast + 10));
      if (support < 0.14 || bg < 4 || fg > 95) {
        veto[i] = 1;
        stats.texture++;
        continue;
      }
      conf[i] =
        weight * (0.45 + 0.55 * support) * clamp((52 - disagree) / 19) * clamp((6 - shift) / 2);
      stats.eligible++;
    }
  // Smooth the confidence field before spatial interpolation. Penalise noisy edges
  // where the two silhouettes disagree over a large neighbourhood.
  const sm = new Float32Array(N),
    tips = new Float32Array(N);
  // Detect a single tapered endpoint from the angular support of the old silhouette.
  // Avoid advancing straight edges into a pedestal, water band or neighbouring figure.
  for (let y = 8; y < h - 8; y++)
    for (let x = 8; x < w - 8; x++) {
      const i = y * w + x,
        j = idx(x + 0.5, y + 0.5);
      if (lock[i] || Math.abs(a[j]) > k || b[j] < 0.2 * k || b[j] > 4.5 * k) continue;
      let arcs = 0,
        coverage = 0,
        last = old[i + ring.at(-1)] >= 128;
      for (const off of ring) {
        const cur = old[i + off] >= 128;
        if (cur && !last) arcs++;
        coverage += cur;
        last = cur;
      }
      if (arcs !== 1 || coverage > 7) continue;
      let count = 0,
        noise = 0,
        overlap = 0,
        guide = 0,
        base = 0;
      for (let v = -7; v <= 7; v++)
        for (let u = -7; u <= 7; u++) {
          if (v * v + u * u > 49) continue;
          const t = i + v * w + u,
            z = j + (v * W + u) * k;
          base += a[z] > 0;
          guide += b[z] > 0;
          overlap += a[z] > 0 && b[z] > 0;
          if (a[z] < -k && b[z] < -k) {
            noise += rgb(t, t + 1);
            count++;
          }
        }
      if (count < 15 || overlap < 9 || overlap < base * 0.72 || guide > base + 66) continue;
      const quality = clamp((17 - noise / count) / 9) * clamp((10 - coverage) / 4);
      if (quality <= 0) continue;
      for (let v = -10; v <= 10; v++)
        for (let u = -10; u <= 10; u++) {
          if (x + u < 1 || x + u >= w - 1 || y + v < 1 || y + v >= h - 1) continue;
          const t = i + v * w + u;
          tips[t] = Math.max(tips[t], quality * clamp((11 - Math.hypot(u, v)) / 7));
        }
    }
  for (let y = 5; y < h - 5; y++)
    for (let x = 5; x < w - 5; x++) {
      const i = y * w + x,
        j = idx(x + 0.5, y + 0.5);
      if (lock[i] || a[j] < -(band + 2) * k || a[j] > k * 2) continue;
      let total = 0,
        count = 0,
        context = 0,
        activity = 0,
        texture = 0,
        f = 0,
        g = 0,
        near = 0,
        far = 0;
      for (let v = -5; v <= 5; v++)
        for (let u = -5; u <= 5; u++) {
          const t = i + v * w + u,
            wt = Math.exp(-(u * u + v * v) / 10);
          if (conf[t] || veto[t] || lock[t]) {
            total += wt * conf[t];
            count += wt;
          }
          const z = j + (v * W + u) * k;
          if (a[z] > 0 !== b[z] > 0) context++;
          if (a[z] > k * 0.75) {
            near += wt * rgb(i, t);
            f += wt;
          }
          if (a[z] < -k * 1.5) {
            far += wt * rgb(i, t);
            g += wt;
          }
          if (a[z] < -k && b[z] < -k && u < 5) {
            activity++;
            texture += rgb(t, t + 1);
          }
        }
      if (!count && !tips[i]) continue;
      const rough = texture / Math.max(1, activity);
      const shape = clamp((54 - context) / 20);
      let arc = 0,
        dx = 0,
        dy = 0;
      for (const off of ring) arc += old[i + off] >= 128;
      // Local covariance distinguishes straight strokes from bends.
      for (let d = -5; d <= 5; d++) {
        dx += old[i + d * w - 3] - old[i + d * w + 3];
        dy += old[i + d - 3 * w] - old[i + d + 3 * w];
      }
      const straight = clamp((Math.max(Math.abs(dx), Math.abs(dy)) / 255 - 8) / 2);
      const local =
        Math.min(0.72, (1.28 * total) / (count + 1.2)) *
        shape *
        clamp((27 - rough) / 15) *
        (1 - straight) *
        clamp((17 - arc) / 6);
      const protect = f && g ? clamp((near / f - far / g - 18) / 35) : 0;
      sm[i] = Math.max(local, Math.min(0.83, weight * 1.33) * tips[i]) * (1 - protect);
    }
  // Rasterize a compact band of additions. Coalesce neighbouring subpixel samples into
  // plain SVG spans so the existing exporter needs no network, guide, or additional runtime.
  const sample = (field, x, y) => {
    const u = x * k - 0.5,
      v = y * k - 0.5,
      l = Math.floor(u),
      t = Math.floor(v),
      dx = u - l,
      dy = v - t,
      i = t * W + l;
    return (
      ((1 - dx) * field[i] + dx * field[i + 1]) * (1 - dy) +
      ((1 - dx) * field[i + W] + dx * field[i + W + 1]) * dy
    );
  };
  const paths = [],
    num = (z) => +z.toFixed(4);
  for (let y = 5; y < h - 5; y++)
    for (let sub = 0; sub < samples; sub++) {
      const cy = y + (sub + 0.5) / samples;
      let first = -1;
      const flush = (end) => {
        if (first < 0) return;
        const l = num(X + first / samples),
          t = num(Y + y + sub / samples),
          right = num(X + end / samples),
          bot = num(Y + y + (sub + 1) / samples);
        paths.push('M' + l + ' ' + t + 'H' + right + 'V' + bot + 'H' + l + 'Z');
        first = -1;
      };
      for (let x = 5; x < w - 5; x++) {
        const i = y * w + x;
        if (lock[i] || old[i] === 255 || a[idx(x + 0.5, y + 0.5)] < -(band + 1) * k) {
          flush(x * samples);
          continue;
        }
        for (let sx = 0; sx < samples; sx++) {
          const pos = x * samples + sx,
            cx = (pos + 0.5) / samples,
            A = sample(a, cx, cy),
            B = sample(b, cx, cy);
          const u = cx - 0.5,
            v = cy - 0.5,
            l = Math.floor(u),
            t = Math.floor(v),
            dx = u - l,
            dy = v - t,
            p = t * w + l;
          const trust =
            ((1 - dx) * sm[p] + dx * sm[p + 1]) * (1 - dy) +
            ((1 - dx) * sm[p + w] + dx * sm[p + w + 1]) * dy;
          const d = Math.max(0, ((B - A) * trust) / k);
          const extension = band * Math.tanh(d / band);
          if (trust > 0.035 && A >= -band * k && B > 0 && A + extension * k > 0) {
            if (first < 0) first = pos;
          } else flush(pos);
        }
      }
      flush((w - 5) * samples);
    }
  return { path: paths.join(''), stats, lock };
}
module.exports = { propose, protections };
