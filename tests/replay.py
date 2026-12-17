"""Replay a locally authorized real mural trial. No synthetic fixtures or new approvals."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from contours import native_masks, production_plan, render_plan
from instances import read, require, sha, write_one


def replay(plan, auth, frozen):
    spec = read(plan)
    with tempfile.TemporaryDirectory(prefix="mural-replay-") as tmp:
        base = Path(tmp)
        cmd = ["node", str(ROOT / "scripts" / "semantic_pilot.cjs")]
        trial = base / "trial"
        subprocess.run([*cmd, plan, trial, auth], check=True)
        results = read(trial / "audit.json")
        require(results["failed"] == 0, "Pilot failed")
        try:
            production_plan(plan)
        except ValueError:
            pass
        else:
            raise ValueError("A trial cannot be used directly as a production job")
        stale = read(auth)
        stale["binding"] = "0" * 64
        broken = base / "stale.json"
        broken.write_text(json.dumps(stale), encoding="utf-8")
        invalid = subprocess.run([*cmd, plan, base / "invalid", broken], capture_output=True)
        require(invalid.returncode and b"stale pilot" in invalid.stderr and
                not (base / "invalid").exists(), "Stale binding was not rejected")

        with Image.open(plan.parent / spec["source"]) as im:
            rgb = np.asarray(im)
            owners, crops = render_plan(spec, im.size, allow_details=True)
        partial, points = 0, 0
        for row in results["items"]:
            key = row["id"]
            current = trial / f"{key}.png"
            expected = frozen / current.name
            require(sha(current) == row["png_sha256"], "File changed")
            with Image.open(current) as image, Image.open(expected) as reference:
                pixels = np.asarray(image)
                require(image.mode == reference.mode == "RGBA" and
                        np.array_equal(pixels, np.asarray(reference)), f"ID {key}: RGBA differs")
            roi, a, hi = crops[key]
            require(np.array_equal(pixels[:, :, :3], rgb[roi]), "Source RGB changed")
            require(np.array_equal(pixels[:, :, 3], a), "Trial and export coverage differ")
            require(np.max(np.abs(hi.astype(int) - a.astype(int) * 257)) <= 257, "Depth mismatch")
            require(np.array_equal(a >= 128, owners[roi] == key), "Ownership drift")
            # Test output encoding on the authorized crop only, never release a production batch.
            masks = native_masks((np.s_[:, :], a, hi), a.shape)
            folder = base / f"check-{key}"
            write_one(folder, *masks, rgb[roi], None)
            with Image.open(folder / "cutout.png") as result:
                require(np.array_equal(np.asarray(result), pixels), "PNG round trip failed")
            partial += row["partial"]
            points += len(row["probes"])
        print(f"{len(crops)} real crops matched, {points} probes, {partial} mixed pixels")
        print("Rejected stale authorization and test-only production plan")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pilot", type=Path)
    parser.add_argument("authorization", type=Path)
    parser.add_argument("frozen_png_dir", type=Path)
    args = parser.parse_args()
    replay(args.pilot.resolve(), args.authorization.resolve(), args.frozen_png_dir.resolve())
