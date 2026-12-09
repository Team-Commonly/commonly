"""
Checks on the `commonly-sdk` package itself. The SDK's behaviour is tested
where its source lives, examples/sdk/python; this checks that the package
ships that same module and says what it is.

Run: python3 -I -m unittest discover -s packages/sdk-python/tests
"""

import importlib.util
import sys
import unittest
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent.parent
REPO = PACKAGE.parent.parent


class PackageTest(unittest.TestCase):
    def test_the_module_is_the_examples_source_byte_for_byte(self):
        shipped = (PACKAGE / "commonly.py").read_bytes()
        source = (REPO / "examples" / "sdk" / "python" / "commonly.py").read_bytes()
        self.assertEqual(shipped, source,
                         "run: node scripts/sync-sdk-python.mjs")

    def test_the_project_ships_that_one_module_under_its_name(self):
        if sys.version_info < (3, 11):
            self.skipTest("tomllib needs Python 3.11")
        import tomllib
        project = tomllib.loads((PACKAGE / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(project["project"]["name"], "commonly-sdk")
        self.assertEqual(project["tool"]["setuptools"]["py-modules"], ["commonly"])
        self.assertEqual(project["project"]["dependencies"] if "dependencies" in project["project"] else [], [])
        self.assertTrue((PACKAGE / project["project"]["readme"]).is_file())
        self.assertTrue((PACKAGE / "LICENSE").is_file())

    def test_the_module_parses_as_python_3_9(self):
        # The package says requires-python >= 3.9. This checks the grammar
        # only, not the stdlib calls, so keep to APIs 3.9 has.
        import ast
        source = (PACKAGE / "commonly.py").read_text(encoding="utf-8")
        ast.parse(source, feature_version=(3, 9))

    def test_the_build_backend_runs_on_the_oldest_python_the_package_claims(self):
        # setuptools 77 (the license expression) needs Python 3.9, so a
        # package that claimed 3.8 could not be built there from a git URL.
        if sys.version_info < (3, 11):
            self.skipTest("tomllib needs Python 3.11")
        import re
        import tomllib
        project = tomllib.loads((PACKAGE / "pyproject.toml").read_text(encoding="utf-8"))
        floor = re.fullmatch(r">=(\d+)\.(\d+)", project["project"]["requires-python"])
        self.assertIsNotNone(floor, "requires-python is a plain >=X.Y floor")
        setuptools = [r for r in project["build-system"]["requires"] if r.startswith("setuptools")]
        self.assertEqual(setuptools, ["setuptools>=77"])
        self.assertGreaterEqual((int(floor[1]), int(floor[2])), (3, 9))

    def test_the_module_imports_and_exposes_the_client(self):
        spec = importlib.util.spec_from_file_location("commonly_shipped", PACKAGE / "commonly.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertTrue(callable(module.Commonly))
        self.assertTrue(issubclass(module.CommonlyError, Exception))


if __name__ == "__main__":
    unittest.main()
