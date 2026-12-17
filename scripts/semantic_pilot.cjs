// Experimental ROI masks only. Reviewed paths in native pixel-edge coordinates.
// node semantic_pilot.cjs pilot.json NEW_DIRECTORY test-authorization.json
'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { render } = require('./contours.cjs'),
  sharp = require('sharp');
const check = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const [file, dest, authPath] = process.argv.slice(2);
// 8-connected foreground and interior gaps at half coverage. Never auto-fill a gap.
function regions(a, w, h, x, y, fg) {
  const used = new Uint8Array(a.length),
    q = new Int32Array(a.length),
    out = [];
  const match = (j) => (fg ? a[j] >= 128 : a[j] < 128);
  for (let i = 0; i < a.length; i++) {
    if (used[i] || !match(i)) continue;
    q[0] = i;
    used[i] = 1;
    let n = 1,
      l = w,
      r = 0,
      t = h,
      b = 0;
    for (let k = 0; k < n; k++) {
      const u = q[k] % w,
        v = Math.floor(q[k] / w);
      l = Math.min(l, u);
      r = Math.max(r, u);
      t = Math.min(t, v);
      b = Math.max(b, v);
      for (let yy = Math.max(0, v - 1); yy <= Math.min(h - 1, v + 1); yy++)
        for (let xx = Math.max(0, u - 1); xx <= Math.min(w - 1, u + 1); xx++) {
          const j = yy * w + xx;
          if (!used[j] && match(j)) {
            used[j] = 1;
            q[n++] = j;
          }
        }
    }
    if (fg || (l > 0 && t > 0 && r < w - 1 && b < h - 1))
      out.push({ box: [l + x, t + y, r - l + 1, b - t + 1], pixels: n });
  }
  return out.sort((a, b) => b.pixels - a.pixels);
}
const local = (p) => path.resolve(path.dirname(file), p);
async function main() {
  if (file === '--help')
    return console.log(
      'node scripts/semantic_pilot.cjs pilot.json NEW_DIRECTORY test-authorization.json',
    );
  check(file && dest && authPath, 'Missing arguments. Use --help');
  const spec = read(file),
    state = read(local(spec.state)),
    source = local(spec.source),
    sem = local(spec.semantic);
  if (spec.strokeOrigin || spec.regions.some((r) => r.strokeReport))
    check(spec.strokeOrigin?.source_sha256 === spec.source_sha256, 'Stroke source mismatch');
  if (spec.guideOrigin || spec.regions.some((r) => r.alphaGuide))
    check(spec.guideOrigin?.source_sha256 === spec.source_sha256, 'Original mural mismatch');
  const s = spec.samples;
  check(
    spec.mode === 'test-only' && spec.test_request?.trim() && [4, 6, 8].includes(s),
    'test scope or sample count',
  );
  check(hash(source) === spec.source_sha256 && hash(sem) === spec.semantic_sha256, 'input changed');
  check(
    state.status === 'semantic_approved' &&
      state.semantic_sha256 === spec.semantic_sha256 &&
      state.approval.semantic_sha256 === state.semantic_sha256,
    'semantic approval mismatch',
  );
  const meta = await sharp(source).metadata();
  const auth = read(authPath),
    ids = spec.regions.flatMap((r) => r.ids).sort((a, b) => a - b);
  check(
    auth.mode === 'test-only' &&
      auth.stage2_authorized === true &&
      auth.evidence?.trim() &&
      auth.binding === hash(file) &&
      auth.semantic_sha256 === spec.semantic_sha256 &&
      JSON.stringify([...auth.ids].sort((a, b) => a - b)) === JSON.stringify(ids),
    'missing or stale pilot authorization',
  );
  for (const key of ['semantic', 'source'])
    check(
      path.resolve(path.dirname(local(spec.state)), state[key]) === local(spec[key]),
      'state mismatch',
    );
  check(ids.length && new Set(ids).size === ids.length, 'duplicate ID');
  const full = spec.regions.filter((r) => !r.detail);
  for (const k of new Set(full.map((r) => r.category))) {
    check(
      typeof k === 'string' &&
        k.length &&
        full.filter((r) => r.category === k).flatMap((r) => r.ids).length <= 3,
      'sample up to three per category',
    );
  }
  check(
    meta.format === 'png' &&
      meta.channels === 3 &&
      meta.depth === 'uchar' &&
      !meta.hasProfile &&
      (!meta.orientation || meta.orientation === 1),
    'requires oriented untagged RGB8 PNG',
  );
  const result = {
    mode: spec.mode,
    source_sha256: spec.source_sha256,
    semantic_sha256: spec.semantic_sha256,
    plan_sha256: hash(file),
    authorization_sha256: hash(authPath),
    state_sha256: hash(local(spec.state)),
    renderer_sha256: hash(__filename),
    engine_sha256: hash(require.resolve('./contours.cjs')),
    items: [],
  };
  const occupied = new Uint8Array(meta.width * meta.height);
  fs.mkdirSync(dest);
  for (const r of spec.regions) {
    const [x, y, w, h] = r.box;
    const { masks } = render(r, s, [meta.width, meta.height]);
    const rgb = await sharp(source)
      .extract({ left: x, top: y, width: w, height: h })
      .raw()
      .toBuffer();
    for (let j = 0; j < w * h; j++) {
      const at = (y + Math.floor(j / w)) * meta.width + x + (j % w);
      if (masks.some((m) => m[j])) {
        check(!occupied[at], 'Group touching subjects in one region');
        occupied[at] = 1;
      }
    }
    for (const [i, id] of r.ids.entries()) {
      const a = masks[i],
        probes = r.probes
          .filter((p) => p[0] === id)
          .map(([, u, v, inside, part]) => {
            check(
              Number.isInteger(u) &&
                Number.isInteger(v) &&
                u >= x &&
                u < x + w &&
                v >= y &&
                v < y + h,
              'probe outside',
            );
            const alpha = a[(v - y) * w + u - x];
            return { u, v, inside, part, alpha, ok: inside ? alpha >= 192 : alpha <= 63 };
          });
      check(
        probes.some((p) => p.inside) && probes.some((p) => !p.inside),
        'positive and negative probes required',
      );
      const f = path.join(dest, id + '.png');
      check(!fs.existsSync(f), 'duplicate ID');
      const rgba = Buffer.alloc(w * h * 4);
      let partial = 0,
        area = 0;
      for (let j = 0; j < a.length; j++) {
        rgba[4 * j] = rgb[3 * j];
        rgba[4 * j + 1] = rgb[3 * j + 1];
        rgba[4 * j + 2] = rgb[3 * j + 2];
        rgba[4 * j + 3] = a[j];
        if (a[j] && a[j] < 255) partial++;
        area += a[j];
      }
      check(area > 0, 'empty mask');
      await sharp(rgba, { raw: { width: w, height: h, channels: 4 } })
        .png()
        .toFile(f);
      check((await sharp(f).raw().toBuffer()).equals(rgba), 'RGB or alpha changed');
      const components = regions(a, w, h, x, y, true),
        gaps = regions(a, w, h, x, y, false);
      const expected = r.components[id];
      check(Number.isInteger(expected) && expected > 0, 'set expected visible components');
      result.items.push({
        id,
        components,
        expected,
        gaps,
        box: r.box,
        detail: !!r.detail,
        partial,
        area: area / 255,
        probes,
        png_sha256: hash(f),
      });
    }
  }
  const failed = result.items.flatMap((o) => o.probes.filter((p) => !p.ok));
  for (const o of result.items)
    if (o.components.length !== o.expected)
      failed.push({ id: o.id, expected: o.expected, actual: o.components.length });
  check(
    hash(file) === result.plan_sha256 &&
      hash(authPath) === result.authorization_sha256 &&
      hash(source) === result.source_sha256 &&
      hash(sem) === result.semantic_sha256 &&
      hash(local(spec.state)) === result.state_sha256,
    'Inputs changed during trial',
  );
  result.failed = failed.length;
  fs.writeFileSync(path.join(dest, 'audit.json'), JSON.stringify(result, null, 2));
  console.log('test-only', result.items.length, 'failed', failed);
  if (failed.length) process.exitCode = 2;
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
