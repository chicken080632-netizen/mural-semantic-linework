"""Prepare a reviewable ID draft, or supply the same coverage to instances.export."""
import argparse
import hashlib
import json
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image

from coverage_field import require, topology


def render_plan(plan, size, *, allow_details=False):
    """Return native labels and sparse crops. Never derive the S1 support from this draft."""
    samples = plan["samples"]
    require(type(samples) is int and samples in (4, 6, 8), "Invalid sample count")
    width, height = size
    owners = np.zeros((height, width), np.uint16)
    occupied = np.zeros_like(owners, dtype=bool)
    crops = {}
    for r in plan["regions"]:
        require(allow_details or not r.get("detail"), "Partial screenshot regions cannot be exported")
        payload = dict(region=r, samples=samples, size=size)
        data = subprocess.run(
            ["node", str(Path(__file__).with_suffix(".cjs"))],
            input=json.dumps(payload).encode(), stdout=subprocess.PIPE, check=True
        ).stdout
        x, y, w, h = r["box"]
        roi = np.s_[y:y+h, x:x+w]
        n = w * h
        require(len(data) == n * 3 * len(r["ids"]), "Incomplete coverage data")
        total = np.zeros((h, w), np.uint32)
        total16 = np.zeros_like(total)
        for i, key in enumerate(r["ids"]):
            require(key not in crops, "Repeated ID across regions")
            a = np.frombuffer(data, np.uint8, n, i * 3 * n).reshape(h, w)
            hi = np.frombuffer(data, "<u2", n, i * 3 * n + n).reshape(h, w)
            total += a
            total16 += hi
            require(topology(a >= 128)[0] == r["components"][str(key)],
                    f"ID {key} visible component count changed")
            for owner, u, v, inside, part in r["probes"]:
                if owner == key:
                    value = a[v-y, u-x]
                    require(value >= 192 if inside else value <= 63, f"ID {key}: {part}")
            owners[roi][a >= 128] = key
            crops[key] = (roi, a, hi)
        require(total.max() <= 255 and total16.max() <= 65535, "Shared coverage exceeds budget")
        require(not (occupied[roi] & (total > 0)).any(),
                "Different regions occupy the same pixel. Group touching subjects in one region.")
        occupied[roi] |= total > 0
    require(crops, "Empty plan")
    return owners, crops


def native_masks(crop, shape):
    roi, a, hi = crop
    alpha = np.zeros(shape, np.uint8)
    high = np.zeros(shape, np.uint16)
    alpha[roi], high[roi] = a, hi
    return alpha, high


def production_plan(path, source=None):
    plan = json.loads(path.read_text(encoding="utf-8-sig"))
    require(plan.get("mode") == "cutout", "Use a separate cutout plan, not a trial")
    if "strokeOrigin" in plan or any("strokeReport" in r for r in plan.get("regions", [])):
        require(source is not None, "Provide original mural for stroke analysis")
        with source.open("rb") as f:
            digest = hashlib.file_digest(f, "sha256").hexdigest()
        require(plan.get("strokeOrigin", {}).get("source_sha256") == digest,
                "Original mural differs from the traced strokes")
    if "guideOrigin" in plan or any("alphaGuide" in r for r in plan.get("regions", [])):
        require(source is not None, "Provide original mural for guided contours")
        with source.open("rb") as f:
            digest = hashlib.file_digest(f, "sha256").hexdigest()
        require(plan.get("guideOrigin", {}).get("source_sha256") == digest,
                "Original mural differs from the contour reference")
    return plan


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("plan", type=Path)
    cli.add_argument("source", type=Path)
    cli.add_argument("draft", type=Path)
    args = cli.parse_args()
    with Image.open(args.source) as source:
        owners, _ = render_plan(production_plan(args.plan, args.source), source.size)
    with args.draft.open("xb") as f:
        Image.fromarray(owners).save(f, format="PNG")
    print("ID draft only. Review against independent support before audit.")


if __name__ == "__main__":
    main()
