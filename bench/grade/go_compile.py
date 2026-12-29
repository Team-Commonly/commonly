"""Compiles the Go packages a change touches, with their tests, in the image the
grade runs in. Once with the agents' own tests, and once more with the hidden
tests on top. The grade itself doesn't show compile errors: upstream's script
drops them from its log. Prints one JSON object. hidden_files are the ones the
hidden tests bring or replace.

  python3 go_compile.py [build tag the hidden tests use]
"""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, "/tests")
import grader  # upstream's own, so that both patches go on the way the grade puts them on

change = grader.read_patch(grader.ARTIFACTS_DIR / "model.patch")
hidden = grader.read_patch(grader.TESTS_DIR / "test.patch")
folders = sorted({str(Path(p).parent) for p in grader.patch_paths(change) + grader.patch_paths(hidden)
                  if p.endswith(".go") and not {"testdata", "vendor"} & set(Path(p).parts)})
tags = [[]] + [["-tags", tag] for tag in sys.argv[1:]]


def put_on(patch, text, ref):
    grader.reset_paths(grader.patch_paths(text), ref)
    if text:
        grader.git("apply", "--whitespace=nowarn", str(patch), check=True)


def build():
    results = []
    for folder in folders:
        if not any((grader.APP_DIR / folder).glob("*.go")):
            continue
        for tag in tags:
            # -e lists every error. Go stops at ten otherwise.
            run = subprocess.run(["go", "test", "-c", "-gcflags=-e", "-o", "/tmp/package.test", *tag, "."],
                                 cwd=grader.APP_DIR / folder, capture_output=True, text=True)
            nothing_to_build = "build constraints exclude all Go files" in run.stderr
            results.append({"folder": folder, "tags": tag[1:], "ok": run.returncode == 0 or nothing_to_build, "errors": run.stderr[-200000:]})
    return results


subprocess.run(["git", "config", "--global", "--add", "safe.directory", str(grader.APP_DIR)], check=True)
put_on(grader.ARTIFACTS_DIR / "model.patch", change, grader.load_config()["base_commit"])
own = build()
put_on(grader.TESTS_DIR / "test.patch", hidden, "HEAD")
print(json.dumps({"own": own, "with_hidden": build(), "hidden_files": grader.patch_paths(hidden)}))
