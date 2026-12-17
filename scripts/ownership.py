"""Prepare class evidence or split a checked support into visible owners, without creating cutouts."""
import argparse
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from instances import gray, read, require, save, sha


def decode(src, overlay, palette, min_opacity=.2, tolerance=26., margin=8.):
    """Fit observed color change against each overlay direction, in encoded RGB."""
    require(src.shape == overlay.shape and src.ndim == 3 and src.shape[-1] == 3, "Align RGB and S1 first")
    require(0 < min_opacity <= 1 and tolerance > 0 and margin > 0, "Invalid thresholds")
    h, w = src.shape[:2]
    ids = np.zeros((h, w), np.uint16)
    uncertain = np.zeros((h, w), bool)
    for row in range(0, h, 256):
        sl = slice(row, row+256)
        base = src[sl].astype(np.float32)
        delta = overlay[sl].astype(np.float32) - base
        residual = np.linalg.norm(delta, axis=2)
        best = residual.copy()
        second = np.full_like(best, np.inf)
        for k, color in enumerate(palette, start=1):
            vector = np.array(color, dtype=np.float32) - base
            opacity = np.sum(delta*vector, axis=2) / np.maximum(1., np.sum(vector**2, axis=2))
            error = np.linalg.norm(delta - np.clip(opacity, min_opacity, 1.)[:,:,None]*vector, axis=2)
            hit = error < best
            second = np.minimum(second, np.maximum(error, best))
            best = np.minimum(best, error)
            ids[sl][hit] = k
        uncertain[sl] = (best > tolerance) | ((second-best) < margin)
    return ids, uncertain


def split(support, objects):
    """Regions claim support only. A seed claims its entire ORIGINAL component."""
    require(np.isin(support, [0,255]).all(), "Need binary 0/255 support")
    h, w = support.shape
    _, cc = cv2.connectedComponents((support>0).astype(np.uint8), connectivity=8)
    labels = np.zeros_like(support, np.uint16)
    conflicts = np.zeros_like(support, bool)
    for obj in objects:
        key = obj["id"]
        require(type(key) is int and 0 < key <= 65535, "Invalid ID")
        region = np.zeros_like(support, np.uint8)
        for polygon in obj.get("regions", []):
            coords = np.asarray(polygon)
            require(coords.ndim == 2 and coords.shape[1] == 2 and len(coords) >= 3
                    and coords.dtype.kind in "iu" and np.all(coords >= 0)
                    and np.all(coords < [w,h]), "Polygon coordinates outside grid")
            cv2.fillPoly(region, [coords.astype(np.int32)], 1)
        for x,y in obj.get("components", []):
            require(0 <= x < w and 0 <= y < h and cc[y,x] != 0, "Bad component anchor")
            region[cc == cc[y,x]] = 1
        take = (region > 0) & (support > 0)
        conflicts |= take & (labels != 0) & (labels != key)
        labels[take] = key
    labels[conflicts] = 0
    missing = (support>0) & (labels==0) & ~conflicts
    return labels, conflicts, missing


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["decode", "split"])
    parser.add_argument("config", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    cfg = read(args.config)
    out = args.output
    root = args.config.parent
    report = dict(config_sha256=sha(args.config), status="diagnostic_only")
    if args.action == "decode":
        src, overlay = [root / cfg[k] for k in ("aligned_rgb","aligned_s1")]
        palette = np.asarray(cfg["palette"])
        require(palette.ndim == 2 and palette.shape[1] == 3 and 0<len(palette)<65536
                and np.all((palette>=0)&(palette<=255)), "Need palette RGB triples")
        with Image.open(src) as a, Image.open(overlay) as b:
            require(a.mode == b.mode == "RGB", "Use aligned RGB copies")
            ids, suspect = decode(np.asarray(a), np.asarray(b), palette, **cfg.get("fit", {}))
        images = {"class_draft":ids, "uncertain":suspect.astype(np.uint8)*255}
        report.update(aligned_rgb=sha(src), aligned_s1=sha(overlay), uncertain=int(suspect.sum()))
    else:
        support = root / cfg["support"]
        ids, conflict, missing = split(gray(support), cfg["objects"])
        images = {"owners":ids, "conflicts":conflict.astype(np.uint8)*255,
                  "unassigned":missing.astype(np.uint8)*255}
        report.update(support=sha(support), conflicts=int(conflict.sum()), unassigned=int(missing.sum()))
    out.mkdir(parents=True, exist_ok=False)
    for name, array in images.items():
        Image.fromarray(array).save(out / (name+".png"))
    save(out / "diagnostic.json",report)
    print(report)


if __name__ == "__main__":
    main()
