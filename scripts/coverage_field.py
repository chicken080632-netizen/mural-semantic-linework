"""Joint subpixel ownership on one registered canvas. No RGB edits or inpainting."""
import cv2
import numpy as np


def require(ok, message):
    if not ok:
        raise ValueError(message)


def topology(mask):
    # Complementary connectivities keep diagonal gaps unambiguous.
    fg = cv2.connectedComponents(mask.astype(np.uint8), connectivity=8)[0] - 1
    outside = np.pad(~mask, 1, constant_values=True).astype(np.uint8)
    holes = cv2.connectedComponents(outside, connectivity=4)[0] - 2
    return [fg, holes]


def field(mask, native):
    """Continuous decision field. Keep minority samples at thin lines & corners."""
    src = mask.astype(np.float32)
    # On a coarser grid use a narrower kernel to avoid bridging close contours.
    size, sigma, floor = (7, 1.2, .55) if native else (5, .72, .63)
    f = cv2.GaussianBlur(src, (size, size), sigma, borderType=cv2.BORDER_REPLICATE)
    # This field is used for deciding which side a sample lies on, never as opacity.
    return np.where(mask, np.maximum(f, floor), np.minimum(f, 1.-floor))


def project(labels, shape, samples=4):
    """Return nearest owner map plus sparse, jointly resolved boundary sample votes."""
    h, w = shape
    lh, lw = labels.shape
    require(h >= lh and w >= lw, "Use an aligned source grid or a smaller registered label grid")
    require(samples in (4, 8), "Use 4 or 8 samples per axis")
    sx, sy = lw / w, lh / h
    ix = np.minimum(((np.arange(w) + .5) * sx).astype(int), lw - 1)
    iy = np.minimum(((np.arange(h) + .5) * sy).astype(int), lh - 1)
    owner = labels[np.ix_(iy, ix)]
    kernel = np.ones((3, 3), np.uint8)
    edge = cv2.dilate(labels, kernel) != cv2.erode(labels, kernel)
    # Visit only mixed neighbourhoods, even for a very large native scan.
    yy, xx = np.nonzero(edge[np.ix_(iy, ix)])
    offsets = ((np.arange(samples, dtype=np.float32) + .5) / samples - .5)
    du, dv = np.meshgrid(offsets, offsets)
    votes = np.empty((len(xx), samples*samples), labels.dtype)
    for start in range(0, len(xx), 8192):
        sl = slice(start, start + 8192)
        x = (xx[sl][:, None] + .5) * sx - .5
        y = (yy[sl][:, None] + .5) * sy - .5
        # Restrict working set to neighbouring labels. Sort by y, then x.
        x0, x1 = max(0, int(x.min()) - 4), min(lw, int(x.max()) + 6)
        y0, y1 = max(0, int(y.min()) - 4), min(lh, int(y.max()) + 6)
        local = labels[y0:y1, x0:x1]
        require(max(local.shape) < 32767, "Split computation into smaller strips on the same transform")
        u = (x - x0 + du.ravel()*sx).astype(np.float32)
        v = (y - y0 + dv.ravel()*sy).astype(np.float32)
        best = np.full(u.shape, -1, np.float32)
        winner = votes[sl]
        for key in np.unique(local):
            scores = cv2.remap(field(local == key, (h,w)==(lh,lw)), u, v, cv2.INTER_LINEAR,
                               borderMode=cv2.BORDER_REPLICATE)
            take = scores > best
            winner[take] = key
            best[take] = scores[take]
    # Retain a source sample for every semantic cell, including one-cell holes.
    cx = ((ix[xx] + .5) / sx).astype(int)
    cy = ((iy[yy] + .5) / sy).astype(int)
    central = (xx == cx) & (yy == cy)
    ref = owner[yy, xx]
    weak = (votes == ref[:, None]).sum(axis=1) <= votes.shape[1] // 2
    # Do not resolve the ambiguous saddle of a diagonal junction by interpolation.
    a, b = labels[:-1, :-1], labels[:-1, 1:]
    c, d = labels[1:, :-1], labels[1:, 1:]
    saddle = ((a == d) & (a != b) & (a != c)) | ((b == c) & (b != a) & (b != d))
    danger = np.zeros_like(labels)
    for i in range(2):
        for j in range(2):
            danger[i:i+lh-1, j:j+lw-1] |= saddle
    protect = weak & (central | danger[iy[yy], ix[xx]].astype(bool))
    # Preserve the central sample of narrow jewellery, threads and pinholes.
    # Erosion here only detects width. It never writes back into the labels.
    core = (~edge).astype(np.uint8)
    near_core = cv2.dilate(core, kernel)
    protect |= central & (near_core[iy[yy], ix[xx]] == 0)
    votes[protect] = ref[protect, None]
    return owner, yy, xx, votes


def alpha16(projection, key):
    owner, yy, xx, votes = projection
    alpha = (owner == key).astype(np.uint16) * 65535
    hits = (votes == key).sum(axis=1, dtype=np.int32)
    # Divide 65536 discrete units, then remove one unit from one contributor.
    # Reuse the same rule at 8 bits so two half-covered neighbours never sum to 256.
    alpha[yy, xx] = hits * (65536 // votes.shape[1]) - (votes[:, 0] == key)
    return alpha


def alpha8(projection, key):
    owner, yy, xx, votes = projection
    alpha = (owner == key).astype(np.uint8) * 255
    hits = (votes == key).sum(axis=1, dtype=np.int32)
    alpha[yy, xx] = hits * (256 // votes.shape[1]) - (votes[:, 0] == key)
    return alpha


def rgb_audit(rgb, a, limit=15):
    """Find coherent nearby steps along outward normals. Diagnostic only."""
    mask = (a >= 128).astype(np.uint8)
    rim = mask != cv2.erode(mask, np.ones((3, 3), np.uint8))
    y, x = np.nonzero(rim)
    valid = (x >= 6) & (x < mask.shape[1]-6) & (y >= 6) & (y < mask.shape[0]-6)
    x, y = x[valid], y[valid]
    f = cv2.GaussianBlur(mask.astype(np.float32), (7, 7), 1.25)
    dx = f[y, x-1] - f[y, x+1]
    dy = f[y-1, x] - f[y+1, x]
    norm = np.maximum(np.hypot(dx, dy), .001)
    dx, dy = dx/norm, dy/norm
    offsets = np.arange(-4, 6)
    warnings = []
    total = 0
    for i in range(0, len(x), 12000):
        sl = slice(i, i+12000)
        def probe(tangent):
            u = x[sl, None] + dx[sl, None]*offsets - dy[sl, None]*tangent
            v = y[sl, None] + dy[sl, None]*offsets + dx[sl, None]*tangent
            z = rgb[np.rint(v).astype(int), np.rint(u).astype(int)].astype(np.float32)
            return np.linalg.norm(np.diff(z, axis=1), axis=2)
        steps = np.minimum.reduce([probe(t) for t in (-1, 0, 1)])
        peak = np.argmax(steps, axis=1)
        strength = steps.max(axis=1)
        ok = (norm[sl] > .22) & (abs(peak - 4) >= 2) & (strength > 30)
        ok &= strength > 1.6 * np.max(steps[:, 3:6], axis=1)
        total += int(ok.sum())
        for k in np.flatnonzero(ok):
            warnings.append((float(strength[k]), int(x[i+k]), int(y[i+k]), int(peak[k]-4)))
    selected = []
    for strength, px, py, shift in sorted(warnings, reverse=True):
        if all((px-r["x"])**2 + (py-r["y"])**2 > 16**2 for r in selected):
            selected.append(dict(x=px, y=py, offset_px=shift, contrast=round(strength, 2)))
        if len(selected) >= limit:
            break
    return dict(sampled=len(x), suspects=total, review_points=selected)
