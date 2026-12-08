"""Tests for the decision count that opens render-report.py's PR review section.

Run from the repository root:
    python3 -m unittest discover -s skills/pr-review/scripts -p 'test_decision_count.py'
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "render-report.py"


def state(**brief_extra):
    brief = {"changes": [{"area": "Core", "what": "It changes."}], "risks": []}
    brief.update(brief_extra)
    return {
        "schema": 1, "id": "pr-1", "title": "A change", "url": "https://github.com/o/r/pull/1", "base": "abc",
        "artifact_url": None, "brief": brief,
        "runs": [{
            "date": "2026-11-23 20:00", "head": "def",
            "ci": {"status": "passing", "failing": []}, "spec": "issue #1",
            "lenses": [{"lens": "quality", "status": "ran", "note": ""}], "dropped": [],
        }],
        "findings": [],
    }


def render_pr(st) -> str:
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "pr-1.json"
        path.write_text(json.dumps(st))
        subprocess.run([sys.executable, str(SCRIPT), str(path)], check=True, capture_output=True, text=True)
        return path.with_suffix(".pr.md").read_text()


class DecisionCount(unittest.TestCase):
    def test_three_decisions_open_the_review(self):
        lines = render_pr(state(decisions=3)).splitlines()
        i = lines.index("## Review")
        self.assertEqual(lines[i + 1], "")
        self.assertEqual(lines[i + 2], "**3 decisions made**, see Decisions")
        self.assertEqual(lines[i + 3], "")
        self.assertTrue(lines[i + 4].startswith("**"), lines[i + 4])
        self.assertNotIn("decision", lines[i + 4])

    def test_one_decision_is_singular(self):
        self.assertIn("\n**1 decision made**, see Decisions\n", render_pr(state(decisions=1)))

    def test_no_count_leaves_the_review_unchanged(self):
        baseline = render_pr(state())
        self.assertNotIn("decision", baseline.split("### What changes")[0])
        for value in (0, None, "3", 2.0, True):
            with self.subTest(decisions=value):
                self.assertEqual(render_pr(state(decisions=value)), baseline)


if __name__ == "__main__":
    unittest.main()
