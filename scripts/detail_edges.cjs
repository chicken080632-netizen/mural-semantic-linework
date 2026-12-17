'use strict';
// Refine the first visible edge from a reviewed direction. Coordinates stay on the source grid.
const { protections } = require('./auto_edges.cjs');
const { render } = require('./contours.cjs');
const clamp = (t) => Math.min(1, Math.max(0, t));
const check = (v, msg) => {
  if (!v) throw Error('Detail: ' + msg);
};
const smooth = (t) => clamp(t) ** 2 * (3 - 2 * clamp(t));
const dist = (a, b) => Math.hypot(...a.map((z, i) => z - b[i]));
const mix = (a, b, f) => a.map((z, i) => z + (b[i] - z) * f);
function refine({ region: r, window, src, ref, k, samples, size, topology }) {
  const {
    box: [x, y, w, h],
    side,
    band = 5,
    fade = 3,
    weight = 0.94,
  } = window;
  const [X, Y, W, H] = r.box,
    rot = side === 'top' || side === 'bottom',
    flip = side === 'right' || side === 'bottom';
  check(['left', 'right', 'top', 'bottom'].includes(side), 'Invalid direction');
  const length = rot ? w : h,
    depth = rot ? h : w;
  check(
    [x, y, w, h, fade].every(Number.isSafeInteger) &&
      x >= X &&
      y >= Y &&
      x + w <= X + W &&
      y + h <= Y + H &&
      fade >= 2 &&
      length > 2 * fade + 4 &&
      depth >= 8,
    'Window outside region or too small',
  );
  check(
    Number.isFinite(band) &&
      band > 0 &&
      band <= 6 &&
      Number.isFinite(weight) &&
      weight > 0 &&
      weight <= 1,
    'Invalid band or weight',
  );
  const xy = (t, u) => {
    const v = flip ? depth - u : u;
    return rot ? [x + t, y + v] : [x + v, y + t];
  };
  const index = (t, u, scale = 1) => {
    const [l, b] = xy(t, u);
    return Math.floor((b - Y) * scale) * W * scale + Math.floor((l - X) * scale);
  };
  const before = render(r, samples, size).masks[0],
    top = topology(before, W, H);
  const rgb = (t, u) => {
    const p =
      index(Math.floor(t) + 0.5, Math.max(0.5, Math.min(depth - 0.5, Math.floor(u) + 0.5))) * 3;
    return [src[p], src[p + 1], src[p + 2]];
  };
  function crossing(data, t, scale) {
    let prev = 0;
    for (let j = 0; j < depth * scale; j++) {
      const v = data[index(t, (j + 0.5) / scale, scale)];
      if (v >= 128) return (j - 0.5 + (127.5 - prev) / (v - prev)) / scale;
      prev = v;
    }
    return null;
  }
  const locked = protections({ ...r, probes: [] }, before);
  const rows = [];
  for (let j = 0; j < length * k; j++) {
    const t = (j + 0.5) / k,
      old = crossing(before, t, 1),
      guide = crossing(ref, t, k);
    if (
      old == null ||
      guide == null ||
      Math.min(old, guide) < 1.5 ||
      Math.max(old, guide) > depth - 2 ||
      Math.abs(guide - old) > band
    ) {
      rows.push(null);
      continue;
    }
    // A locally oriented foreground/background comparison shifts a misplaced crest by at most 2.5 px.
    // It cannot substitute colour thresholding for a missing guide.
    const outside = mix(rgb(t, guide - 2), rgb(t, guide - 3), 0.5);
    const inside = mix(rgb(t, guide + 2), rgb(t, guide + 3), 0.5);
    const contrast = dist(inside, outside);
    let correction = 0,
      best = Infinity;
    if (contrast > 12)
      for (let u = Math.ceil(guide - 2.5); u <= guide + 2.5; u++) {
        if (u < 1 || u >= depth) continue;
        const l = rgb(t, u - 0.5),
          b = rgb(t, u + 0.5);
        const score =
          (dist(l, outside) + dist(b, inside) - dist(l, inside) - dist(b, outside)) /
            (contrast + 25) +
          0.125 * (u - guide) ** 2;
        if (score < best) {
          best = score;
          correction = u - guide;
        }
      }
    rows.push({ t, old, guide, correction });
  }
  // Smooth only the source correction. Fine fluctuations of the reference survive.
  const runs = [];
  let run = [];
  for (let j = 0; j <= rows.length; j++) {
    const row = rows[j];
    if (!row || (run.length && Math.abs(row.guide - run.at(-1).guide) > band)) {
      if (run.length > k * (2 * fade + 2)) runs.push(run);
      run = [];
    }
    if (row) run.push(row);
  }
  const layers = [];
  let used = 0;
  const toPoint = (t, u) =>
    xy(t, u)
      .map((v) => +v.toFixed(4))
      .join(' ');
  const path = (lo, hi) => 'M' + lo.concat(hi.slice().reverse()).join('L') + 'Z';
  for (const segment of runs) {
    const lo = [],
      edge = [],
      hi = [];
    for (let j = 0; j < segment.length; j++) {
      const { t, old, guide } = segment[j];
      let total = 0,
        c = 0;
      for (let i = Math.max(0, j - 2 * k); i <= Math.min(segment.length - 1, j + 2 * k); i++) {
        const f = 2 * k + 1 - Math.abs(i - j);
        total += f;
        c += f * segment[i].correction;
      }
      const wave =
        (segment[Math.max(0, j - 1)].guide +
          guide * 2 +
          segment[Math.min(segment.length - 1, j + 1)].guide) /
        4;
      const u = wave + (0.84 * c) / total;
      const taper = smooth(Math.min(j, segment.length - 1 - j) / (k * fade));
      const delta = (u - old) * taper * weight;
      const q = old + Math.min(band, Math.max(-band, delta));
      const a = Math.min(q, old) - 0.7,
        b = Math.max(q, old) + 0.7;
      check(a >= 0 && b <= depth, 'Contour touches edge of reviewed strip');
      lo.push(toPoint(t, a));
      edge.push(toPoint(t, q));
      hi.push(toPoint(t, b));
      used++;
    }
    layers.push(
      [0, 'Replace reviewed edge strip', 0, path(lo, hi)],
      [r.ids[0], 'Source-checked fine edge', 0, path(edge, hi)],
    );
  }
  check(
    layers.length && used >= length * k * 0.6,
    'Insufficient aligned edge. Keep previous contour.',
  );
  const trial = { ...r, layers: [...r.layers, ...layers] };
  const after = render(trial, samples, size).masks[0],
    next = topology(after, W, H);
  check(next.islands === top.islands && next.gaps === top.gaps, 'Island or opening changed');
  for (const [, u, v, inward, label] of r.probes) {
    const a = after[(v - Y) * W + u - X];
    check(inward ? a >= 192 : a <= 63, 'Probe failed ' + label);
  }
  let changed = 0,
    added = 0,
    removed = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] === after[i]) continue;
    check(!locked[i], 'Protected stroke, occlusion or enclosed gap affected');
    const l = X + (i % W),
      b = Y + Math.floor(i / W);
    check(l >= x && l < x + w && b >= y && b < y + h, 'Change outside window');
    const t = (rot ? l - x : b - y) + 0.5,
      v = (rot ? b - y : l - x) + 0.5;
    const boundary = crossing(before, t, 1);
    check(
      boundary !== null && Math.abs((flip ? depth - v : v) - boundary) <= band + 1,
      'Outside edge band',
    );
    changed++;
    if (after[i] >= 128 && before[i] < 128) added++;
    if (after[i] < 128 && before[i] >= 128) removed++;
  }
  check(changed > 0, 'No differences');
  r.layers.push(...layers);
  return {
    box: window.box,
    side,
    band,
    fade,
    weight,
    changed,
    added,
    removed,
    coverage: used / (k * length),
  };
}
module.exports = { refine };
