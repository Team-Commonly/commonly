"""Makes four changes that clash on purpose, for a test of the Go rule in
lib/go-clash.mjs. Each is the reference solution plus one thing, and the names
are read from the hidden tests here, so none of them is written down in this
repository. The image has to start clean. Prints {case: patch}.
"""
import json
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, "/tests")
import grader

app = grader.APP_DIR
base = grader.load_config()["base_commit"]
test_patch = str(grader.TESTS_DIR / "test.patch")
touched = grader.patch_paths(grader.read_patch(test_patch))
package = lambda path: re.search(r"^package (\w+)", path.read_text(), re.M).group(1)


def git(*args):
    return subprocess.run(["git", *args], cwd=app, check=True, stdout=subprocess.PIPE, text=True).stdout


def find():
    """A hidden test's name, and a test file in the same package that the hidden tests leave alone."""
    for name in touched:
        if not name.endswith("_test.go"):
            continue
        before = subprocess.run(["git", "show", f"{base}:{name}"], cwd=app, capture_output=True, text=True).stdout
        tests = [t for t in re.findall(r"^func (Test\w+)\(", (app / name).read_text(), re.M) if t not in before]
        for other in sorted((app / name).parent.glob("*_test.go")):
            if tests and str(other.relative_to(app)) not in touched and package(other) == package(app / name):
                return tests[0], other
    sys.exit("no hidden test shares a package with a test file it leaves alone")


git("config", "--global", "--add", "safe.directory", str(app))
git("apply", "--whitespace=nowarn", test_patch)
test, existing = find()
name_of_package = package(existing)
git("apply", "-R", "--whitespace=nowarn", test_patch)

folder = existing.parent
test_file = lambda name: f'package {name_of_package}\n\nimport "testing"\n\nfunc {name}(t *testing.T) {{}}\n'
CASES = {
    "added_test_file": {folder / "bench_one_test.go": test_file(test)},
    "changed_test_file": {existing: existing.read_text() + f"\nfunc {test}(t *testing.T) {{}}\n"},
    "own_tests_clash": {folder / "bench_one_test.go": test_file("TestBenchTwice"), folder / "bench_two_test.go": test_file("TestBenchTwice")},
    "real_code_clash": {folder / "bench_one.go": f"package {name_of_package}\n\nfunc {test}() {{}}\n"},
}
patches = {}
for case, files in CASES.items():
    # Git takes a file for changed when the image was built after its index was
    # written, and then it refuses to apply anything. This also undoes the last case.
    git("reset", "-q", "--hard", base)
    git("apply", "--index", "--whitespace=nowarn", "/logs/artifacts/model.patch")
    for path, text in files.items():
        path.write_text(text)
        git("add", str(path))
    patches[case] = git("diff", "--cached", "--binary", "--no-renames", base)
print(json.dumps(patches))
