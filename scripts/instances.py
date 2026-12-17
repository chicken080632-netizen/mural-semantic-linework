"""Audit identity against S1 support, then export a gated batch of review candidates."""
import argparse
import colorsys
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from contours import render_plan, native_masks, production_plan
from coverage_field import require, project, topology, rgb_audit, alpha8, alpha16


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def gray(path):
    with Image.open(path) as im:
        require(im.format == "PNG" and im.mode in ("L", "I;16") and "transparency" not in im.info,
                f"Need grayscale PNG without transparency: {path}")
        return np.array(im)


def points(items, name):
    for p in items:
        require(len(p) == 3 and str(p[0]).strip() and all(type(v) is int for v in p[1:]), name)
        yield p


def inspect(job):
    cfg = read(job)
    base = job.parent
    paths = {k: (base / cfg[k]).resolve() for k in ("source", "semantic", "support", "owners")}
    require(paths["owners"] != paths["support"], "Use independently checked S1 support")
    require(not cfg["unresolved"], "Resolve identity, holes and ownership first")
    lab = gray(paths["owners"])
    support = gray(paths["support"])
    require(lab.shape == support.shape and np.isin(support, [0, 255]).all(), "Invalid S1 support grid")
    missing = np.count_nonzero((support > 0) & (lab == 0))
    extra = np.count_nonzero((support == 0) & (lab > 0))
    require(not missing and not extra, f"Unassigned S1 pixels={missing}, outside S1={extra}")
    ids = [obj["id"] for obj in cfg["objects"]]
    require(ids and all(type(k) is int and k > 0 for k in ids) and len(set(ids)) == len(ids),
            "Invalid or repeated instance ID")
    require(set(np.unique(lab).tolist()) - {0} == set(ids), "Missing or unlisted instance ID")
    with Image.open(paths["source"]) as im:
        require(im.mode == "RGB" and im.format == "PNG" and im.getexif().get(274, 1) == 1
                and "transparency" not in im.info, "Standardize to opaque oriented RGB PNG first")
        with paths["source"].open("rb") as f:
            require(f.read(25)[24] == 8, "Standardize bit depth explicitly")
        w, h = im.size
    lh, lw = lab.shape
    require(w >= lw and h >= lh and cfg["alignment_evidence"].strip(), "Verify whole grid alignment")
    if "contours" in cfg:
        require((w, h) == (lw, lh), "V4 requires native owners and independent support")
        paths["contours"] = (base / cfg["contours"]).resolve()
        plan = production_plan(paths["contours"], paths["source"])
        require(cfg.get("samples", 6) == plan["samples"], "Sample count mismatch")
        cfg["samples"] = plan["samples"]
        paths["engine"] = Path(__file__).with_name("contours.cjs")
        paths["bridge"] = Path(__file__).with_name("contours.py")
        require({k for r in plan["regions"] for k in r["ids"]} == set(ids), "Contour IDs differ")
        require(not any(r.get("detail") for r in plan["regions"]), "Partial screenshot in job")
    else:
        require(type(cfg.get("samples", 4)) is int and cfg.get("samples", 4) in (4, 8), "Invalid sample grid")
    def check(key, marks):
        for name, x, y in points(marks, "Use [name,x,y]"):
            require(0 <= x < lw and 0 <= y < lh and lab[y, x] == key, f"Wrong owner at {name} ({x},{y})")
    check(0, cfg["background"])
    for obj in cfg["objects"]:
        key = obj["id"]
        require(obj["name"].strip() and obj["parts"], "List body and accessory anchors")
        check(key, obj["parts"])
        n, cc = cv2.connectedComponents((lab == key).astype(np.uint8), connectivity=8)
        anchored = {int(cc[y, x]) for _, x, y in obj["parts"]}
        require(len(anchored) == n-1, f"ID {key}: {n-1-len(anchored)} unaccounted components")
        if obj["base_alpha"] is not None:
            paths[f"base_{key}"] = (base / obj["base_alpha"]).resolve()
    hashes = {k: sha(v) for k, v in paths.items()}
    hashes["job"] = sha(job)
    digest = hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
    return cfg, lab, paths, dict(hashes=hashes, binding=digest, ids=ids, size=[w,h],
                                  grid=[lw,lh], missing=0, extra=0)


def gate(path, report, paths):
    auth = read(path)
    require(auth.get("mode") != "test-only", "Test-only authorization cannot release a batch")
    state_path = path.parent / auth["state"]
    state = read(state_path)
    require(state["status"] == "semantic_approved", "Semantic approval pending")
    for k in ("semantic", "source"):
        require((state_path.parent / state[k]).resolve() == paths[k], f"Wrong {k} binding")
    digest = report["hashes"]["semantic"]
    require(state["semantic_sha256"].lower() == state["approval"]["semantic_sha256"].lower()
            == auth["semantic_sha256"].lower() == digest, "Stale S1 approval")
    require(isinstance(auth["ids"], list) and all(type(k) is int for k in auth["ids"])
            and auth["stage2_authorized"] is True and auth["binding"] == report["binding"]
            and sorted(auth["ids"]) == sorted(report["ids"]) and auth["evidence"].strip(),
            "Missing or stale stage 2 authorization")
    return dict(state_sha256=sha(state_path), authorization_sha256=sha(path))


def checks(cfg, lab, paths, obj, a, high):
    key = obj["id"]
    before = topology(lab == key)
    after = topology(a >= 128)
    require(after == before, f"ID {key} components/holes {before} -> {after}. Inspect local geometry")
    h, w = a.shape
    lh, lw = lab.shape
    for name, x, y in obj["parts"] + cfg["background"]:
        px, py = int((x+.5)*w/lw), int((y+.5)*h/lh)
        if lab[y, x] == key:
            require(a[py, px] >= 128, f"Missing {name}")
        else:
            require(a[py, px] == 0, f"Background anchor contaminated: {name}")
    if obj["base_alpha"] is not None:
        base = gray(paths[f"base_{key}"])
        current = high if base.dtype == np.uint16 else a
        require(base.shape == a.shape and base.any(), "Bad confirmed alpha")
        require(not (current < base).any(), f"ID {key} would reduce confirmed alpha")
        require(np.array_equal(current, base), "Existing confirmed alpha differs. Review separately before changes")
    if (w,h) == (lw,lh):
        require(np.array_equal(a >= 128, lab == key), "Native pixel ownership changed")
    return before


def overview(cfg, lab, source, dst):
    """Number visible domains on an RGB copy. No final alpha in this review step."""
    with Image.open(source) as im:
        im.thumbnail((2800, 2400))
        work = np.array(im)
    h, w = work.shape[:2]
    grid = cv2.resize(lab, (w, h), interpolation=cv2.INTER_NEAREST_EXACT)
    edge = cv2.dilate(grid, np.ones((3,3),np.uint8)) != cv2.erode(grid, np.ones((3,3),np.uint8))
    for i, obj in enumerate(cfg["objects"]):
        color = np.array(colorsys.hsv_to_rgb((.58 + i*.618034)%1, .82, 1))*255
        area = grid == obj["id"]
        work[area] = .58*work[area] + .42*color
        work[area & edge] = color
    img = Image.fromarray(work)
    paint = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=max(10, min(34,w//48)))
    for obj in cfg["objects"]:
        for i, (_,x,y) in enumerate(obj["parts"]):
            x,y = int((x+.5)*w/lab.shape[1]),int((y+.5)*h/lab.shape[0])
            if i:
                paint.ellipse((x-3,y-3,x+3,y+3),outline="white",width=2)
            else:
                paint.text((x,y),str(obj["id"]),font=font,anchor="mm",fill="white",
                           stroke_width=2,stroke_fill="black")
    with dst.open("xb") as out:
        img.save(out,format="PNG")


def write_one(folder, a, high, rgb, profile):
    folder.mkdir()
    Image.fromarray(a).save(folder / "mask8.png")
    Image.fromarray(high).save(folder / "mask16.png")
    require(np.array_equal(gray(folder / "mask8.png"), a)
            and np.array_equal(gray(folder / "mask16.png"), high), "Mask round-trip mismatch")
    alpha = Image.fromarray(a)
    cut = Image.fromarray(rgb)
    cut.putalpha(alpha)
    cut.save(folder / "cutout.png", icc_profile=profile)
    with Image.open(folder / "cutout.png") as im:
        reread = np.asarray(im)
        require(np.array_equal(reread[:, :, :3], rgb) and np.array_equal(reread[:, :, 3], a),
                "RGBA byte mismatch")
    box = alpha.getbbox()
    w, h = cut.size
    x0,y0,x1,y1 = box
    box = max(0,x0-8),max(0,y0-8),min(w,x1+8),min(h,y1+8)
    tile = cut.crop(box)
    tile.save(folder / "tight.png", icc_profile=profile)
    tile.thumbnail((1800, 1800), Image.Resampling.LANCZOS)
    x, y = tile.size
    for name, value in [("dark", 24), ("light", 247), ("checker", None)]:
        if value is None:
            bg = ((np.arange(x)//16 + np.arange(y)[:,None]//16)%2 * 50 + 180).astype(np.uint8)
            preview = Image.fromarray(bg).convert("RGB")
        else:
            preview = Image.new("RGB", tile.size, (value,)*3)
        preview.paste(tile, mask=tile.getchannel("A"))
        preview.save(folder / (name + ".png"), icc_profile=profile)
    return box


def export(job, auth, out):
    cfg, lab, paths, report = inspect(job)
    report.update(gate(auth, report, paths))
    require(not out.exists(), "Choose a fresh version directory")
    with Image.open(paths["source"]) as im:
        rgb, profile = np.array(im), im.info.get("icc_profile")
    samples = cfg.get("samples", 4)
    crops = None
    if "contours" in paths:
        owners, crops = render_plan(production_plan(paths["contours"], paths["source"]), report["size"])
        require(np.array_equal(owners, lab), "Reviewed ownership differs from V4. Review the draft again")
        report["method"] = "semantic-contours-v4"
    else:
        projection = project(lab, rgb.shape[:2], samples)
        report["method"] = "label-grid"
    report.update(status="pending_visual_review", samples=samples, objects=[])
    out.mkdir(parents=True, exist_ok=False)
    overview(cfg, lab, paths["source"], out / "overview.png")
    report["overview_sha256"] = sha(out / "overview.png")
    for obj in cfg["objects"]:
        key = obj["id"]
        if crops is not None:
            a, high = native_masks(crops[key], lab.shape)
        else:
            a, high = alpha8(projection, key), alpha16(projection, key)
        stats = checks(cfg, lab, paths, obj, a, high)
        box = cv2.boundingRect(a)
        x, y, w, h = box
        x, y = max(0,x-8), max(0,y-8)
        roi = np.s_[y:y+h+16, x:x+w+16]
        audit = rgb_audit(rgb[roi], a[roi])
        for pt in audit["review_points"]:
            pt["x"] += x
            pt["y"] += y
        folder = out / f"id_{key:04d}"
        crop = write_one(folder, a, high, rgb, profile)
        report["objects"].append(dict(id=key, name=obj["name"], components_holes=stats,
            crop_xyxy=crop, partial=int(np.count_nonzero((a>0)&(a<255))), rgb_changed=0,
            parts_grid=obj["parts"], edges=audit, files={p.name:sha(p) for p in folder.glob("*.png")}))
    require(inspect(job)[3]["binding"] == report["binding"], "Input changed during export")
    require(all(report[k] == v for k,v in gate(auth, report, paths).items()), "Approval changed")
    rows = [dict(id=obj["id"],name=obj["name"], contour=None, transition=None, aliasing=None,
                 missing=None, spill=None, accessories=None, evidence=[], status="pending")
            for obj in cfg["objects"]]
    save(out / "visual-review.json", rows)
    save(out / "review.json", report)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    audit = commands.add_parser("audit")
    audit.add_argument("job", type=Path)
    audit.add_argument("--board", type=Path)
    cmd = commands.add_parser("export")
    for key in ("job", "authorization", "output"):
        cmd.add_argument(key, type=Path)
    args = parser.parse_args()
    if args.action == "audit":
        cfg, lab, paths, report = inspect(args.job)
        if "contours" in paths:
            owners, _ = render_plan(production_plan(paths["contours"], paths["source"]), report["size"])
            require(np.array_equal(owners, lab), "V4 coverage differs from reviewed owners")
            report["method"] = "semantic-contours-v4"
        if args.board:
            overview(cfg, lab, paths["source"], args.board)
        print(json.dumps(report, indent=2))
    else:
        print(export(args.job, args.authorization, args.output)["status"])


if __name__ == "__main__":
    main()
