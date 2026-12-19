#!/usr/bin/env python3
"""/llms.txt is shipped, follows the llms.txt layout, and every page it links to exists."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://brownsvillewaittimes.com/"


class LlmsTxtTest(unittest.TestCase):
    def setUp(self) -> None:
        self.text = (ROOT / "llms.txt").read_text(encoding="utf-8")

    def test_layout_title_summary_and_sections(self) -> None:
        lines = self.text.splitlines()
        self.assertEqual(lines[0], "# Brownsville Bridge Wait Times")
        self.assertTrue(lines[2].startswith("> "), "one-line summary comes right after the title")
        self.assertIn("\n## Pages\n", self.text)
        self.assertIn("not affiliated with CBP or DHS", self.text)

    def test_site_pages_it_links_to_exist_in_the_repo(self) -> None:
        pages = [u for u in re.findall(r"\]\((https://[^)]+)\)", self.text) if u.startswith(SITE)]
        self.assertGreaterEqual(len(pages), 6)
        for url in pages:
            rel = url[len(SITE):]
            target = ROOT / (rel + "index.html" if rel.endswith("/") or rel == "" else rel)
            self.assertTrue(target.exists(), f"{url} -> {target}")

    def test_it_does_not_link_to_the_noindex_all_ports_redirect(self) -> None:
        self.assertNotIn("all-ports", self.text)

    def test_all_four_bridges_with_mexican_names(self) -> None:
        for name in ("B&M", "Puente Viejo", "Gateway", "Puente Nuevo", "Veterans", "Puente Los Tomates", "Los Indios", "Puente Lucio Blanco"):
            self.assertIn(name, self.text)

    def test_it_is_staged_for_deploy(self) -> None:
        stage = (ROOT / "scripts" / "stage-site.sh").read_text(encoding="utf-8")
        self.assertRegex(stage, r"\bllms\.txt\b")


if __name__ == "__main__":
    unittest.main()
