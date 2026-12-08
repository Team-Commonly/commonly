"""
Decides what .github/workflows/pypi-publish.yml does for the `commonly-sdk`
package: nothing, or publish a version. Same rule as npm-publish.yml: the
version is assigned at publish time, never in a PR.

- PyPI serves nothing yet: publish pyproject's version (the floor) as the
  first release.
- PyPI's newest wheel holds the same commonly.py as this tree: nothing to do.
- Otherwise: publish the next patch above the highest of PyPI's version, the
  floor and every sdk-python-v<version> tag. The tags count because PyPI's
  index can lag a publish by minutes; without them a quick second run could
  pick the version just used.

Only the module is compared. A change to the README or the package metadata
alone goes out with the next change to the module.

Usage (from the repo root):
    python3 -I scripts/pypi_release_plan.py packages/sdk-python [<tagged>,...]
prints `action=skip` or `action=publish` and `version=<v>` for $GITHUB_OUTPUT.
"""

import hashlib
import io
import json
import re
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

PROJECT = "commonly-sdk"
MODULE = "commonly.py"
VERSION_LINE = re.compile(r'^version\s*=\s*"([^"]+)"\s*$', re.M)
PLAIN = re.compile(r"^\d+\.\d+\.\d+$")


def parse(version):
    if not PLAIN.match(version):
        raise ValueError(f"{version}: only plain X.Y.Z versions are ordered here; publish by hand")
    return tuple(int(part) for part in version.split("."))


def plan(floor, served_version, served_module, tree_module, tagged=()):
    """Returns (action, version). served_version is None when PyPI has no
    release; tagged lists the versions that already have a release tag."""
    known = [parse(v) for v in tagged]
    if served_version is None and not known:
        parse(floor)
        return "publish", floor
    # Skip only when what PyPI serves is the newest release. Main can go back
    # to an older module while a newer tagged release is still the latest,
    # and that one doesn't match main.
    if (served_version is not None and served_module == tree_module
            and (not known or parse(served_version) >= max(known))):
        return "skip", served_version
    candidates = [parse(floor)] + known + ([parse(served_version)] if served_version else [])
    major, minor, patch = max(candidates)
    return "publish", f"{major}.{minor}.{patch + 1}"


def floor_of(pyproject_text):
    match = VERSION_LINE.search(pyproject_text)
    if not match:
        raise ValueError("pyproject.toml has no version line")
    return match.group(1)


def stamp(pyproject_text, version):
    return VERSION_LINE.sub(f'version = "{version}"', pyproject_text, count=1)


def served():
    """(version, module bytes) of the newest release PyPI serves, or (None, None)."""
    try:
        with urllib.request.urlopen(f"https://pypi.org/pypi/{PROJECT}/json", timeout=30) as resp:
            info = json.load(resp)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None, None
        raise
    version = info["info"]["version"]
    wheels = [f for f in info["urls"] if f["packagetype"] == "bdist_wheel"]
    if not wheels:
        raise RuntimeError(f"{PROJECT} {version} has no wheel on PyPI to compare with")
    with urllib.request.urlopen(wheels[0]["url"], timeout=60) as resp:
        raw = resp.read()
    if hashlib.sha256(raw).hexdigest() != wheels[0]["digests"]["sha256"]:
        raise RuntimeError("the wheel PyPI served doesn't match its published sha256")
    with zipfile.ZipFile(io.BytesIO(raw)) as wheel:
        return version, wheel.read(MODULE)


def main(package_dir, tagged=""):
    package = Path(package_dir)
    pyproject = package / "pyproject.toml"
    text = pyproject.read_text(encoding="utf-8")
    version, module = served()
    tags = [v for v in tagged.split(",") if v]
    action, chosen = plan(floor_of(text), version, module, (package / MODULE).read_bytes(), tags)
    if action == "publish":
        pyproject.write_text(stamp(text, chosen), encoding="utf-8")
    print(f"action={action}")
    print(f"version={chosen}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
