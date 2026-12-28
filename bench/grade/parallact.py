"""Grades one patch with ParallACT's own runner, fetched at the pinned commit.

Reads a request as JSON on stdin and prints the runner's result as JSON.
Standard library only, like the runner itself.
"""

import importlib.util
import json
import sys


def main() -> None:
    req = json.load(sys.stdin)
    spec = importlib.util.spec_from_file_location("parallact_runner", req["runner"])
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    with open(req["seed"], encoding="utf-8") as f:
        seed = json.load(f)
    result = runner.run(
        seed,
        # The runner grades the untouched base when it gets None. An empty
        # patch would reach `git apply`, which refuses it.
        req["patch"] or None,
        [seed[field] for field in req["test_patches"]],
        [test for field in req["fail_to_pass"] for test in seed[field]],
        scratch_dir=req["scratch"],
        timeout=req["timeout_s"],
    )
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
