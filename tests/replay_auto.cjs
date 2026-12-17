'use strict';
// Recompile a previously inspected real mural plan. No images are generated.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict'),
  { execFileSync } = require('node:child_process'),
  { randomUUID } = require('node:crypto');
const { render } = require('../scripts/contours.cjs');
const sharp = require('sharp');
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
async function main() {
  const [config, frozen] = process.argv.slice(2);
  if (config === '--help')
    return console.log('node tests/replay_auto.cjs config.json reviewed-plan.json');
  const cfg = read(config),
    file = path.resolve(path.dirname(config), cfg.plan);
  const base = read(file),
    ref = read(frozen),
    root = path.dirname(file);
  const source = path.resolve(root, base.source || cfg.source),
    meta = await sharp(source).metadata();
  const dest = path.join(root, '.replay-' + randomUUID() + '.json');
  const script = path.resolve(__dirname, '../scripts/alpha_guide.cjs');
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { stdio: 'pipe' });
  run(config, dest);
  try {
    const plan = read(dest);
    assert.equal(plan.mode, base.mode);
    assert.equal(plan.regions.length, base.regions.length);
    for (const g of cfg.guides) {
      assert.equal(g.selection, 'auto');
      const get = (p) => p.regions.find((r) => r.ids.includes(g.id));
      const r = get(plan),
        prior = get(base),
        expected = get(ref);
      assert.deepEqual(r.layers.slice(0, prior.layers.length), prior.layers);
      assert.deepEqual(r.layers, expected.layers);
      const coverage = (region) => render(region, base.samples, [meta.width, meta.height]);
      const a = coverage(prior),
        b = coverage(r);
      let changed = 0;
      const [X, Y, W] = prior.box;
      const autoLayers =
        prior.layers.length +
        Number(r.layers[prior.layers.length]?.[1] === 'Automatic edge additions');
      const mid = g.detail ? coverage({ ...r, layers: r.layers.slice(0, autoLayers) }) : b;
      if (g.detail)
        assert.deepEqual(
          r.alphaGuide.detail.map((d) => d.box),
          g.detail.map((d) => d.box),
        );
      for (let i = 0; i < a.masks[0].length; i++) {
        assert.ok(a.masks[0][i] <= mid.masks[0][i]);
        assert.ok(a.high[0].readUInt16LE(2 * i) <= mid.high[0].readUInt16LE(2 * i));
        const x = X + (i % W),
          y = Y + Math.floor(i / W);
        if (
          !g.detail?.some(({ box: [l, t, w, h] }) => x >= l && x < l + w && y >= t && y < t + h)
        ) {
          assert.equal(mid.masks[0][i], b.masks[0][i]);
          assert.equal(mid.high[0].readUInt16LE(2 * i), b.high[0].readUInt16LE(2 * i));
        }
        changed += a.masks[0][i] !== b.masks[0][i];
      }
      assert.equal(changed, r.alphaGuide.changed);
      if (r.alphaGuide.fallback) assert.deepEqual(prior.layers, r.layers);
      console.log(
        'ID',
        g.id,
        'changed',
        changed,
        g.detail
          ? 'matched layers, edits confined to detail boxes'
          : 'no coverage loss, matched reviewed layers',
      );
    }
    assert.throws(() => run(config, dest), /new plan filename/);
  } finally {
    fs.unlinkSync(dest);
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
