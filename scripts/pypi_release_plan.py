"""
Decides what .github/workflows/pypi-publish.yml does for the `commonly-sdk`
package: nothing, or publish a version. Same rule as npm-publish.yml: the
version is assigned at publish time, never in a PR.

- PyPI serves nothing yet: publish pyproject's version (the floor) as the
  first release.
- PyPI's newest wheel holds the same commonly.py as this tree: nothing to do.
- Otherwise: publish the next patch above max(PyPI's version, the floor).

Only the module is compared. A change to the README or the package metadata
alone goes out with the next change to the module.

Usage (from the repo root):
    python3 -I scripts/pypi_release_plan.py packages/sdk-python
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


def plan(floor, served_version, served_module, tree_module):
    """Returns (action, version). served_version is None when PyPI has no release."""
    if served_version is None:
        parse(floor)
        return "publish", floor
    if served_module == tree_module:
        return "skip", served_version
    major, minor, patch = max(parse(floor), parse(served_version))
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


def main(package_dir):
    package = Path(package_dir)
    pyproject = package / "pyproject.toml"
    text = pyproject.read_text(encoding="utf-8")
    version, module = served()
    action, chosen = plan(floor_of(text), version, module, (package / MODULE).read_bytes())
    if action == "publish":
        pyproject.write_text(stamp(text, chosen), encoding="utf-8")
    print(f"action={action}")
    print(f"version={chosen}")


if __name__ == "__main__":
    main(sys.argv[1])
