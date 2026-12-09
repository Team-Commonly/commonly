"""
Run: python3 -I -m unittest discover -s scripts -p 'test_pypi_release_plan.py'
"""

import unittest

from pypi_release_plan import floor_of, plan, stamp

PYPROJECT = '[project]\nname = "commonly-sdk"\n# a comment\nversion = "0.1.0"\nrequires-python = ">=3.8"\n'


class PlanTest(unittest.TestCase):
    def test_the_first_release_is_the_floor(self):
        self.assertEqual(plan("0.1.0", None, None, b"x"), ("publish", "0.1.0"))

    def test_the_same_module_publishes_nothing(self):
        self.assertEqual(plan("0.1.0", "0.1.4", b"x", b"x"), ("skip", "0.1.4"))

    def test_a_changed_module_takes_the_next_patch_above_pypi(self):
        self.assertEqual(plan("0.1.0", "0.1.4", b"x", b"y"), ("publish", "0.1.5"))

    def test_a_raised_floor_wins_over_an_older_pypi_version(self):
        self.assertEqual(plan("0.2.0", "0.1.4", b"x", b"y"), ("publish", "0.2.1"))

    def test_versions_compare_as_numbers_not_text(self):
        self.assertEqual(plan("0.1.0", "0.1.10", b"x", b"y"), ("publish", "0.1.11"))
        self.assertEqual(plan("0.9.0", "0.10.0", b"x", b"y"), ("publish", "0.10.1"))

    def test_a_tag_ahead_of_a_lagging_index_wins(self):
        # PyPI still serves 0.1.4 a minute after 0.1.5 went out and was tagged.
        self.assertEqual(plan("0.1.0", "0.1.4", b"x", b"y", ["0.1.4", "0.1.5"]), ("publish", "0.1.6"))

    def test_tags_without_a_served_release_still_raise_the_version(self):
        self.assertEqual(plan("0.1.0", None, None, b"y", ["0.1.3"]), ("publish", "0.1.4"))

    def test_the_same_module_skips_when_no_tag_is_newer(self):
        self.assertEqual(plan("0.1.0", "0.1.4", b"x", b"x", ["0.1.4"]), ("skip", "0.1.4"))
        self.assertEqual(plan("0.1.0", "0.1.4", b"x", b"x", ["0.1.3"]), ("skip", "0.1.4"))

    def test_main_back_on_an_older_module_publishes_above_the_newer_tag(self):
        # PyPI still serves 0.1.4, whose module main is back on, while 0.1.5
        # went out and was tagged. The latest release then isn't main.
        self.assertEqual(plan("0.1.0", "0.1.4", b"x", b"x", ["0.1.4", "0.1.5"]), ("publish", "0.1.6"))

    def test_a_prerelease_is_refused(self):
        with self.assertRaises(ValueError):
            plan("0.1.0", "0.2.0rc1", b"x", b"y")
        with self.assertRaises(ValueError):
            plan("0.1.0rc1", None, None, b"y")


class PyprojectTest(unittest.TestCase):
    def test_the_floor_is_read_from_the_version_line(self):
        self.assertEqual(floor_of(PYPROJECT), "0.1.0")

    def test_stamping_changes_only_the_version_line(self):
        stamped = stamp(PYPROJECT, "0.1.7")
        self.assertEqual(floor_of(stamped), "0.1.7")
        self.assertEqual(stamped, PYPROJECT.replace('version = "0.1.0"', 'version = "0.1.7"'))

    def test_the_real_pyproject_has_a_plain_floor(self):
        from pathlib import Path
        text = (Path(__file__).resolve().parent.parent / "packages/sdk-python/pyproject.toml").read_text()
        self.assertRegex(floor_of(text), r"^\d+\.\d+\.\d+$")


if __name__ == "__main__":
    unittest.main()
