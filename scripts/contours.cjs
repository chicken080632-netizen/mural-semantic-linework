'use strict';
// Shared by native exports and small trials. All coordinates refer to source pixel edges.
const { createCanvas, Path2D } = require('@napi-rs/canvas');

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function render(region, samples, size) {
  const { ids, box, layers, probes, components } = region;
  const [x, y, w, h] = box;
  const W = w * samples,
    H = h * samples,
    N = samples ** 2;
  check([4, 6, 8].includes(samples), 'Use 4, 6 or 8 samples per axis');
  check(
    box.length === 4 &&
      box.every(Number.isSafeInteger) &&
      x >= 0 &&
      y >= 0 &&
      w > 0 &&
      h > 0 &&
      x + w <= size[0] &&
      y + h <= size[1] &&
      W * H <= 36000000,
    'Invalid or oversized source rectangle',
  );
  check(
    ids.length &&
      new Set(ids).size === ids.length &&
      ids.every((id) => Number.isInteger(id) && id > 0 && id <= 65535),
    'Invalid IDs',
  );
  check(
    probes.every(
      ([id, u, v, inside, part]) =>
        ids.includes(id) &&
        Number.isInteger(u) &&
        Number.isInteger(v) &&
        u >= x &&
        u < x + w &&
        v >= y &&
        v < y + h &&
        [0, 1].includes(inside) &&
        typeof part === 'string' &&
        part.trim(),
    ),
    'Invalid probe',
  );
  for (const id of ids) {
    check(Number.isInteger(components[id]) && components[id] > 0, 'Specify visible components');
    for (const side of [0, 1]) {
      check(
        probes.some((p) => p[0] === id && p[3] === side),
        'Need inner and outer probes',
      );
    }
  }

  // One label per subpixel. The last visible layer takes precedence.
  const labels = new Uint16Array(W * H);
  const canvas = createCanvas(W, H),
    ctx = canvas.getContext('2d');
  ctx.scale(samples, samples);
  ctx.translate(-x, -y);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const [id, name, width, d] of layers) {
    check(
      (id === 0 || ids.includes(id)) &&
        name &&
        Number.isFinite(width) &&
        width >= 0 &&
        d.trim().startsWith('M'),
      'Invalid layer',
    );
    ctx.clearRect(x, y, w, h);
    const path = new Path2D(d);
    if (width) {
      ctx.lineWidth = width;
      ctx.stroke(path);
    } else ctx.fill(path);
    const ink = ctx.getImageData(0, 0, W, H).data;
    let n = 0;
    for (let j = 0; j < labels.length; j++) {
      if (ink[4 * j + 3] >= 128) {
        labels[j] = id;
        n++;
      }
    }
    check(n, 'Empty layer: ' + name);
  }
  canvas.width = canvas.height = 1;

  // Round cumulative coverage to keep shared boundaries within the total budget.
  const votes = new Uint16Array(65536);
  const masks = ids.map(() => Buffer.alloc(w * h));
  const high = ids.map(() => Buffer.alloc(2 * w * h));
  for (let j = 0; j < w * h; j++) {
    const start = Math.floor(j / w) * samples * W + (j % w) * samples;
    for (let b = 0; b < samples; b++) {
      for (let a = 0; a < samples; a++) votes[labels[start + b * W + a]]++;
    }
    let count = 0,
      total = 0,
      total16 = 0;
    for (let i = 0; i < ids.length; i++) {
      count += votes[ids[i]];
      votes[ids[i]] = 0;
      const next = Math.round((255 * count) / N);
      const next16 = Math.round((65535 * count) / N);
      masks[i][j] = next - total;
      high[i].writeUInt16LE(next16 - total16, 2 * j);
      total = next;
      total16 = next16;
    }
    votes[0] = 0;
  }
  return { masks, high };
}

module.exports = { render };

// Local pipe for contours.py. No source pixels or production files are handled here.
if (require.main === module) {
  const { region, samples, size } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const { masks, high } = render(region, samples, size);
  for (let i = 0; i < masks.length; i++) {
    process.stdout.write(masks[i]);
    process.stdout.write(high[i]);
  }
}
