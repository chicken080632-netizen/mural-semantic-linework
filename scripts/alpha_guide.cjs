'use strict';
// Compile a transparent reference into editable native contour patches.
// This command never exports artwork. Production still requires independent audit and authorization.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { createCanvas, Path2D, PathOp } = require('@napi-rs/canvas');
const sharp = require('sharp');
const { render } = require('./contours.cjs');
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const clamp = (u) => Math.max(0, Math.min(1, u));

// Two-pass chamfer distance in working-grid units. Negative outside.
function distance(mask, w, h) {
  const d = new Float32Array(mask.length),
    diag = Math.SQRT2;
  function step(i, j, cost) {
    d[i] = Math.min(d[i], mask[i] === mask[j] ? d[j] + cost : cost * 0.5);
  }
  d.fill(1e6);
  for (let y = 0, i = 0; y < h; y++)
    for (let x = 0; x < w; x++, i++) {
      if (x) step(i, i - 1, 1);
      if (y) {
        step(i, i - w, 1);
        if (x) step(i, i - w - 1, diag);
        if (x + 1 < w) step(i, i - w + 1, diag);
      }
    }
  for (let y = h - 1, i = d.length - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--, i--) {
      if (x < w - 1) step(i, i + 1, 1);
      if (y < h - 1) {
        step(i, i + w, 1);
        if (x) step(i, i + w - 1, diag);
        if (x + 1 < w) step(i, i + w + 1, diag);
      }
    }
  for (let i = 0; i < d.length; i++) if (!mask[i]) d[i] = -d[i];
  return d;
}

// Preserve closed rings and holes. Bound polyline error in source pixels.
function simplify(points, eps) {
  const keep = new Set([0, points.length - 1]),
    todo = [[0, points.length - 1]];
  while (todo.length) {
    const [a, b] = todo.pop(),
      [x, y] = points[a],
      dx = points[b][0] - x,
      dy = points[b][1] - y;
    let best = eps * eps,
      k = -1;
    for (let j = a + 1; j < b; j++) {
      const u = points[j][0] - x,
        v = points[j][1] - y,
        t = clamp((u * dx + v * dy) / (dx * dx + dy * dy || 1));
      const d = (u - dx * t) ** 2 + (v - dy * t) ** 2;
      if (d > best) {
        best = d;
        k = j;
      }
    }
    if (k !== -1) {
      keep.add(k);
      todo.push([a, k], [k, b]);
    }
  }
  const reduced = points.filter((p, i) => keep.has(i));
  return reduced.length >= 4 ? reduced : points;
}

// Trace the zero set by marching squares, with a padded transparent border.
function trace(field, w, h, X, Y, k) {
  const pts = new Map(),
    segments = new Map(),
    stride = w + 2;
  const at = (x, y) => (x < 0 || x >= w || y < 0 || y >= h ? -1 : field[y * w + x]);
  function link(i, j) {
    for (const [a, b] of [
      [i, j],
      [j, i],
    ]) {
      if (!segments.has(a)) segments.set(a, []);
      segments.get(a).push(b);
    }
  }
  function edge(x, y, vertical, a, b) {
    const i = 2 * ((y + 1) * stride + x + 1) + vertical;
    if (!pts.has(i)) {
      const t = a / (a - b);
      pts.set(i, [X + (x + 0.5 + (vertical ? 0 : t)) / k, Y + (y + 0.5 + (vertical ? t : 0)) / k]);
    }
    return i;
  }
  for (let y = -1; y < h; y++)
    for (let x = -1; x < w; x++) {
      const a = at(x, y),
        b = at(x + 1, y),
        c = at(x + 1, y + 1),
        d = at(x, y + 1);
      const A = a > 0,
        B = b > 0,
        C = c > 0,
        D = d > 0;
      if (A === B && B === C && C === D) continue;
      const e = [];
      if (A !== B) e.push(edge(x, y, 0, a, b));
      if (B !== C) e.push(edge(x + 1, y, 1, b, c));
      if (C !== D) e.push(edge(x, y + 1, 0, d, c));
      if (D !== A) e.push(edge(x, y, 1, a, d));
      if (e.length === 4) {
        if (A !== a + b + c + d >= 0) e.unshift(e.pop());
        link(e[2], e[3]);
      }
      link(e[0], e[1]);
    }
  const curves = new Path2D();
  for (const start of segments.keys()) {
    if (!segments.get(start)) continue;
    let cur = start,
      prev = -1;
    const ring = [];
    do {
      const ends = segments.get(cur);
      check(ends?.length === 2, 'Unclosed contour');
      ring.push(pts.get(cur));
      segments.set(cur, null);
      const next = ends[0] === prev ? ends[1] : ends[0];
      prev = cur;
      cur = next;
    } while (cur !== start);
    // Orient each loop with foreground on the right, including nested holes.
    const idx = Math.floor(start / 2),
      x = (idx % stride) - 1,
      y = Math.floor(idx / stride) - 1;
    const positiveRight = start % 2 ? ring[1][0] < ring[0][0] : ring[1][1] > ring[0][1];
    if (positiveRight !== at(x, y) > 0) ring.reverse();
    ring.push(ring[0]);
    const line = simplify(ring, 0.19);
    curves.moveTo(...line[0]);
    for (const p of line.slice(1, -1)) curves.lineTo(...p);
    curves.closePath();
  }
  return curves;
}

function original(region, k) {
  const [x, y, w, h] = region.box,
    cv = createCanvas(w * k, h * k),
    c = cv.getContext('2d');
  c.scale(k, k);
  c.translate(-x, -y);
  c.lineJoin = c.lineCap = 'round';
  for (const [id, , width, d] of region.layers) {
    const p = new Path2D(d);
    c.globalCompositeOperation = id ? 'source-over' : 'destination-out';
    if (width) {
      c.lineWidth = width;
      c.stroke(p);
    } else c.fill(p);
  }
  const raw = c.getImageData(0, 0, w * k, h * k).data;
  cv.width = cv.height = 1;
  return Uint8Array.from({ length: raw.length / 4 }, (_, i) => +(raw[4 * i + 3] >= 128));
}

// Half-coverage foreground islands and enclosed negative spaces (8-neighbour).
function topology(alpha, w, h) {
  const seen = new Uint8Array(w * h),
    queue = new Int32Array(w * h);
  let islands = 0,
    gaps = 0;
  for (let i = 0; i < seen.length; i++) {
    if (seen[i]) continue;
    const fg = alpha[i] >= 128;
    let touches = false,
      n = 1;
    queue[0] = i;
    seen[i] = 1;
    for (let j = 0; j < n; j++) {
      const x = queue[j] % w,
        y = Math.floor(queue[j] / w);
      if (!x || !y || x === w - 1 || y === h - 1) touches = true;
      for (let v = Math.max(0, y - 1); v <= Math.min(y + 1, h - 1); v++)
        for (let u = Math.max(0, x - 1); u <= Math.min(x + 1, w - 1); u++) {
          const q = v * w + u;
          if (!seen[q] && alpha[q] >= 128 === fg) {
            queue[n++] = q;
            seen[q] = 1;
          }
        }
    }
    if (fg) islands++;
    else if (!touches) gaps++;
  }
  return { islands, gaps };
}

async function compile(r, g, source, base, meta, samples) {
  const [X, Y, rw, rh] = r.box,
    [left, top, width, height] = g.crop;
  check(
    r.ids.length === 1 && r.ids[0] === g.id,
    'Only isolated IDs. Keep shared edges on the original path.',
  );
  check(!r.alphaGuide, 'Start each revision from the original plan');
  check(
    g.crop.length === 4 &&
      g.crop.every(Number.isSafeInteger) &&
      left >= 0 &&
      top >= 0 &&
      X >= left &&
      Y >= top &&
      X + rw <= left + width &&
      Y + rh <= top + height &&
      left + width <= meta.width &&
      top + height <= meta.height,
    'Invalid source crop',
  );
  check(
    g.detail === undefined ||
      (g.selection === 'auto' && Array.isArray(g.detail) && g.detail.length > 0),
    'Use detail windows with automatic selection only',
  );
  const auto = g.selection === 'auto';
  check(g.selection === undefined || auto || g.selection === 'manual', 'Invalid guide selection');
  check(!auto || g.zones === undefined, 'Do not combine automatic selection and manual zones');
  if (!auto)
    check(
      g.zones?.length &&
        g.zones.every(
          ([x, y, w, h, fade]) =>
            [x, y, w, h, fade].every(Number.isSafeInteger) &&
            x >= X &&
            y >= Y &&
            x + w <= X + rw &&
            y + h <= Y + rh &&
            fade >= 2 &&
            2 * fade < Math.min(w, h),
        ),
      'Specify reviewed zones [x,y,w,h,transition] in source coordinates',
    );
  const file = path.resolve(base, g.guide),
    input = path.resolve(base, g.input);
  const im = await sharp(file).metadata(),
    ref = await sharp(input).metadata();
  check(
    ref.width === width &&
      ref.height === height &&
      ref.channels === 3 &&
      ref.depth === 'uchar' &&
      ref.format === 'png',
    'Input must be an unscaled RGB8 source crop',
  );
  const crop = await sharp(source).extract({ left, top, width, height }).raw().toBuffer();
  check(crop.equals(await sharp(input).raw().toBuffer()), 'Wrong input crop or RGB changed');
  check(
    im.format === 'png' &&
      im.hasAlpha &&
      im.channels === 4 &&
      im.depth === 'uchar' &&
      (!im.orientation || im.orientation === 1) &&
      im.width * height === im.height * width,
    'Need a true RGBA8 PNG with unchanged aspect ratio',
  );
  const digest = sha(file);
  check(g.guide_sha256 === digest && g.input_sha256 === sha(input), 'Reference hash mismatch');
  const weight = g.weight ?? 0.6;
  check(Number.isFinite(weight) && weight > 0 && weight <= 1, 'Set weight in (0,1]');
  const k = 4,
    w = rw * k,
    h = rh * k;
  check(
    width * height * k * k <= 36000000 && rw * rh * samples * samples <= 36000000,
    'Guide area too large',
  );
  const old = render(r, samples, [meta.width, meta.height]).masks[0];
  // Only the opacity channel enters the geometry computation.
  const alpha = await sharp(file).extractChannel('alpha').raw().toBuffer();
  check(
    alpha.some((v) => v === 0) && alpha.some((v) => v >= 192),
    'No transparent background or opaque subject',
  );
  const resized = await sharp(alpha, { raw: { width: im.width, height: im.height, channels: 1 } })
    .resize(width * k, height * k, { fit: 'fill', kernel: 'linear' })
    .extract({ left: (X - left) * k, top: (Y - top) * k, width: w, height: h })
    .blur(1.25)
    .greyscale()
    .raw()
    .toBuffer();
  check(resized.length === w * h, 'Unexpected guide resolution');
  const mask = original(r, k),
    other = Uint8Array.from(resized, (v) => +(v >= 128));
  let union = 0,
    same = 0;
  for (let i = 0; i < mask.length; i++) {
    union += mask[i] | other[i];
    same += mask[i] & other[i];
  }
  const overlap = same / union;
  check(overlap >= 0.8, 'Reference layout drift. Keep original curves.');
  const a = distance(mask, w, h),
    b = distance(other, w, h);
  if (auto) {
    const limit = g.band ?? 2.5;
    check(Number.isFinite(limit) && limit > 0 && limit <= 3, 'Automatic band must be in (0,3]');
    const src = await sharp(source)
      .extract({ left: X, top: Y, width: rw, height: rh })
      .raw()
      .toBuffer();
    const { propose } = require('./auto_edges.cjs');
    const before = topology(old, rw, rh);
    check(
      before.islands === r.components[g.id],
      'Fix baseline components before using automatic mode',
    );
    const report = {
      id: g.id,
      selection: 'auto',
      guide_sha256: digest,
      input_sha256: g.input_sha256,
      crop: g.crop,
      guideSize: [im.width, im.height],
      band: limit,
      overlap,
      topology: before,
      selector_sha256: sha(require.resolve('./auto_edges.cjs')),
    };
    function finish() {
      if (!g.detail) return r.alphaGuide;
      const { refine } = require('./detail_edges.cjs');
      const results = [];
      for (const window of g.detail) {
        check(window?.box?.length === 4, 'Use [left, top, width, height] for each detail box');
        const [l, u, w, h] = window.box;
        check(
          !results.some(
            ({ box: [a, b, c, d] }) => l < a + c && a < l + w && u < b + d && b < u + h,
          ),
          'Overlapping detail windows',
        );
        results.push(
          refine({
            region: r,
            window,
            src,
            ref: resized,
            k,
            samples,
            size: [meta.width, meta.height],
            topology,
          }),
        );
      }
      const final = render(r, samples, [meta.width, meta.height]).masks[0];
      let added = 0,
        removed = 0,
        changed = 0,
        delta = 0;
      for (let i = 0; i < old.length; i++) {
        if (old[i] === final[i]) continue;
        changed++;
        delta += final[i] - old[i];
        if (old[i] < 128 && final[i] >= 128) added++;
        if (old[i] >= 128 && final[i] < 128) removed++;
      }
      const automatic = r.alphaGuide;
      r.alphaGuide = {
        ...report,
        selection: 'detail',
        automatic,
        detail: results,
        added,
        removed,
        changed,
        areaAdded: delta / 255,
        detail_sha256: sha(require.resolve('./detail_edges.cjs')),
      };
      check(
        sha(file) === digest && sha(input) === g.input_sha256,
        'Reference changed during refinement',
      );
      return r.alphaGuide;
    }
    for (const factor of [1, 0.65, 0.35]) {
      const strength = weight * factor;
      const patch = propose({
        r,
        old,
        source: src,
        a,
        b,
        k,
        samples,
        weight: strength,
        band: limit,
      });
      if (!patch.path) break;
      const layer = [g.id, 'Automatic edge additions', 0, patch.path];
      const trial = { ...r, layers: [...r.layers, layer] };
      const result = render(trial, samples, [meta.width, meta.height]).masks[0];
      const after = topology(result, rw, rh);
      if (after.islands !== before.islands || after.gaps !== before.gaps) continue;
      let added = 0,
        changed = 0,
        delta = 0;
      for (let i = 0; i < old.length; i++) {
        if (old[i] === result[i]) continue;
        check(!patch.lock[i] && result[i] > old[i], 'Automatic patch altered protected coverage');
        changed++;
        delta += result[i] - old[i];
        if (old[i] < 128 && result[i] >= 128) added++;
      }
      if (!changed) break;
      check(
        r.probes.every(([, x, y, inward]) =>
          inward ? result[(y - Y) * rw + x - X] >= 192 : result[(y - Y) * rw + x - X] <= 63,
        ),
        'Check baseline probes',
      );
      check(
        sha(file) === digest && sha(input) === g.input_sha256,
        'Reference changed during selection',
      );
      r.layers.push(layer);
      r.alphaGuide = {
        ...report,
        weight: strength,
        added,
        changed,
        removed: 0,
        areaAdded: delta / 255,
        stats: patch.stats,
      };
      return finish();
    }
    r.alphaGuide = {
      ...report,
      changed: 0,
      removed: 0,
      added: 0,
      weight: 0,
      fallback: 'No topology-safe additions. Baseline retained.',
    };
    return finish();
  }
  const allowed = new Path2D();
  for (const [x, y, bw, bh] of g.zones) allowed.rect(x, y, bw, bh);
  const allowedD = allowed.toSVGString();
  const field = new Float32Array(w * h);
  for (let i = 0; i < field.length; i++) {
    const x = X + ((i % w) + 0.5) / k,
      y = Y + (Math.floor(i / w) + 0.5) / k;
    let t = 0;
    for (const [l, u, bw, bh, fade] of g.zones)
      t = Math.max(t, clamp(Math.min(x - l, l + bw - x, y - u, u + bh - y) / fade));
    // Smooth change of contour position. Do not crossfade RGB or feather the object.
    t = weight * t * t * (3 - 2 * t);
    const val = a[i] * (1 - t) + b[i] * t;
    field[i] = Math.abs(val) < 1e-6 ? 1e-6 : val;
  }
  // Suppress sampling stair steps, retaining the narrow notches between fine strokes.
  const filtered = new Float32Array(field);
  for (let i = w + 1; i < field.length - w - 1; i++) {
    if (i % w === 0 || i % w === w - 1) continue;
    filtered[i] =
      (field[i] * 4 +
        2 * (field[i - 1] + field[i + 1] + field[i - w] + field[i + w]) +
        field[i - w - 1] +
        field[i - w + 1] +
        field[i + w - 1] +
        field[i + w + 1]) /
      16;
  }
  const curve = trace(filtered, w, h, X, Y, k);
  const shape = curve.op(allowed, PathOp.Intersect).asWinding().toSVGString();
  check(shape.startsWith('M'), 'No visible contour in the approved area');
  r.layers.push(
    [0, 'Clear reviewed guide windows', 0, allowedD],
    [g.id, 'Reprojected alpha contour', 0, shape],
  );
  const result = render(r, samples, [meta.width, meta.height]).masks[0];
  let added = 0,
    removed = 0,
    changed = 0;
  const limit = g.band;
  check(
    Number.isFinite(limit) && limit > 0 && limit <= 16,
    'Set maximum local deviation in source pixels (0,16]',
  );
  for (let i = 0; i < old.length; i++) {
    const x = i % rw,
      y = Math.floor(i / rw);
    const expected = filtered[(y * k + 2) * w + x * k + 2];
    if (
      Math.abs(expected) > k &&
      g.zones.some(([l, u, bw, bh]) => x + X >= l && x + X < l + bw && y + Y >= u && y + Y < u + bh)
    )
      check(
        expected > 0 === result[i] >= 128,
        'Contour conversion mismatch near ' + [x + X, y + Y],
      );
    if (old[i] === result[i]) continue;
    check(
      g.zones.some(
        ([l, u, bw, bh]) => x + X >= l && x + X < l + bw && y + Y >= u && y + Y < u + bh,
      ),
      'Change outside selected zone',
    );
    changed++;
    if (old[i] >= 128 === result[i] >= 128) continue;
    if (old[i] < 128) added++;
    else removed++;
    check(
      Math.abs(a[(y * k + 2) * w + x * k + 2]) <= limit * k,
      'Excessive deviation near ' + [X + x, Y + y] + '. Narrow the zone.',
    );
  }
  check(changed > 0, 'No contour changes');
  const before = topology(old, rw, rh),
    after = topology(result, rw, rh);
  check(
    before.islands === r.components[g.id] &&
      after.islands === before.islands &&
      before.gaps === after.gaps,
    'Island or gap count changed: ' +
      JSON.stringify({ before, after }) +
      '. Review the affected contours.',
  );
  const bad = r.probes.filter(([, x, y, inside]) =>
    inside ? result[(y - Y) * rw + x - X] < 192 : result[(y - Y) * rw + x - X] > 63,
  );
  check(!bad.length, 'Probe failed: ' + JSON.stringify(bad));
  check(sha(file) === digest, 'Guide changed during compilation');
  r.alphaGuide = {
    id: g.id,
    guide_sha256: digest,
    input_sha256: g.input_sha256,
    crop: g.crop,
    guideSize: [im.width, im.height],
    zones: g.zones,
    weight,
    band: limit,
    overlap,
    added,
    removed,
    changed,
    topology: after,
  };
  return r.alphaGuide;
}

async function main() {
  const [, , config, dest] = process.argv;
  if (config === '--help')
    return console.log(
      'node scripts/alpha_guide.cjs config.json NEW_PLAN.json\nnode scripts/alpha_guide.cjs --crop source.png NEW_INPUT.png x y width height',
    );
  if (config === '--crop') {
    const [, , , src, out, ...coords] = process.argv,
      [left, top, width, height] = coords.map(Number);
    const meta = await sharp(src).metadata();
    check(
      coords.length === 4 &&
        coords.every((n) => /^\d+$/.test(n)) &&
        width > 0 &&
        height > 0 &&
        left + width <= meta.width &&
        top + height <= meta.height &&
        width * height <= 2250000,
      'Invalid crop',
    );
    check(
      meta.channels === 3 &&
        meta.format === 'png' &&
        meta.depth === 'uchar' &&
        !meta.hasProfile &&
        (!meta.orientation || meta.orientation === 1),
      'Use oriented untagged RGB8 PNG',
    );
    const png = await sharp(src).extract({ left, top, width, height }).png().toBuffer();
    fs.writeFileSync(out, png, { flag: 'wx' });
    console.log(sha(out));
    return;
  }
  check(config && dest && !fs.existsSync(dest), 'Choose a new plan filename');
  const cfg = read(config),
    base = path.dirname(path.resolve(config)),
    file = path.resolve(base, cfg.plan);
  const plan = read(file),
    source = path.resolve(path.dirname(file), plan.source || cfg.source);
  check(
    path.dirname(file) === path.dirname(path.resolve(dest)),
    'Keep plan siblings together to preserve relative paths',
  );
  check(
    ['cutout', 'test-only'].includes(plan.mode) && !plan.guideOrigin && cfg.guides.length,
    'Invalid plan',
  );
  check(
    sha(file) === cfg.plan_sha256 &&
      sha(source) === cfg.source_sha256 &&
      (!plan.source_sha256 || plan.source_sha256 === cfg.source_sha256) &&
      (!(plan.strokeOrigin || plan.regions.some(r => r.strokeReport)) ||
        plan.strokeOrigin?.source_sha256 === cfg.source_sha256),
    'Source or baseline mismatch',
  );
  const meta = await sharp(source).metadata();
  check(
    meta.channels === 3 &&
      meta.format === 'png' &&
      meta.depth === 'uchar' &&
      !meta.hasProfile &&
      (!meta.orientation || meta.orientation === 1),
    'Use standard RGB8 PNG',
  );
  for (const g of cfg.guides) {
    const r = plan.regions.filter((region) => region.ids.includes(g.id));
    check(r.length === 1, 'Missing or duplicate ID');
    console.log(await compile(r[0], g, source, base, meta, plan.samples));
  }
  check(
    sha(file) === cfg.plan_sha256 && sha(source) === cfg.source_sha256,
    'Inputs changed during compilation',
  );
  plan.guideOrigin = {
    plan_sha256: cfg.plan_sha256,
    source_sha256: cfg.source_sha256,
    compiler_sha256: sha(__filename),
  };
  fs.writeFileSync(dest, JSON.stringify(plan, null, 2), { flag: 'wx' });
  console.log('Draft only. Review structure and renew plan binding before export.');
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
