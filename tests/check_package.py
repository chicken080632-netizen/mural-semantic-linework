"""Offline structure and dependency checks. Does not generate images."""
import ast
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
FILES = """
SKILL.md README.md CHANGELOG.md agents/openai.yaml docs/validation.md docs/egypt-before-after.png
package.json package-lock.json requirements.txt
references/contours.md references/contour-fill.md references/instances.md
references/semantic-pilot.md references/semantic-raw.md references/state-and-review.md
references/workflow.md references/workspace.md
scripts/strokes.cjs scripts/stroke_fit.cjs references/strokes.md tests/replay_strokes.cjs
scripts/alpha_guide.cjs scripts/auto_edges.cjs scripts/detail_edges.cjs references/alpha-guide.md tests/replay_auto.cjs
scripts/contours.cjs scripts/contours.py scripts/semantic_pilot.cjs
scripts/coverage_field.py scripts/instances.py scripts/ownership.py
tests/check_package.py tests/replay.py
""".split()


def check(ok, message):
    if not ok:
        raise ValueError(message)


def run(*args):
    subprocess.run(args, cwd=ROOT, check=True, stdout=subprocess.DEVNULL)


def main():
    links = 0
    for name in FILES:
        p = ROOT / name
        if p.suffix == ".png":
            from PIL import Image
            with Image.open(p) as image:
                check(image.format == "PNG", f"Invalid PNG: {name}")
                image.verify()
            continue
        text = p.read_text(encoding="utf-8")
        if name == "README.md":
            images = re.findall(r"!\[[^\]]*\]\(([^)]+)\)", text)
            check(images == ["docs/egypt-before-after.png"], "Expected one mural comparison")
            check("semantic_pilot" not in text and "小样" not in text, "Developer flow in README")
        check(text.strip(), f"Empty {name}")
        if p.suffix == ".md":
            check(text.count("```") % 2 == 0, f"Broken fence in {name}")
            for uri in re.findall(r"\]\(([^)]+)\)", text):
                target = uri.split("#")[0]
                if target and "://" not in target:
                    dest = (p.parent / target).resolve()
                    check(dest.is_relative_to(ROOT) and dest.is_file(), f"{name}: {target}")
                    links += 1
            for block in re.findall(r"```json\s+(.*?)```", text, flags=re.S):
                json.loads(block)
        elif p.suffix == ".py":
            ast.parse(text, filename=name)
        elif p.suffix == ".cjs":
            run("node", "--check", name)
    pkg, lock = [json.loads((ROOT / f).read_text(encoding="utf8")) for f in
                 ("package.json", "package-lock.json")]
    for key in ("name", "version", "dependencies"):
        check(pkg[key] == lock["packages"][""][key], f"Lock mismatch: {key}")
    skill = (ROOT / "SKILL.md").read_text(encoding="utf8")
    check(skill.startswith("---\nname: " + pkg["name"] + "\n"), "Wrong skill name")
    check("$" + pkg["name"] in (ROOT / "agents/openai.yaml").read_text(encoding="utf8"),
          "Wrong interface prompt")
    run("node", "-e", "require('sharp');require('@napi-rs/canvas')")
    run("node", "scripts/strokes.cjs", "--help")
    run("node", "tests/replay_strokes.cjs", "--help")
    run("node", "scripts/alpha_guide.cjs", "--help")
    run("node", "tests/replay_auto.cjs", "--help")
    run("node", "scripts/semantic_pilot.cjs", "--help")
    for script in ("scripts/instances.py", "scripts/ownership.py", "scripts/contours.py",
                   "tests/replay.py"):
        run(sys.executable, "-B", script, "--help")
    print(f"{pkg['name']} {pkg['version']}: {len(FILES)} files, {links} local links, CLI checks OK")


if __name__ == "__main__":
    main()
