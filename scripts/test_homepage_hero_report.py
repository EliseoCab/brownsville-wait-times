#!/usr/bin/env python3
"""Homepage hero must not show the Report Wait Times button.

Regression: the blue pill under the homepage hero lead (id reportWaitLink,
class hero-report) used to sit on the hero card. Removing it must not drop
the Crossing times toolbar link or the Report Wait Times links on the
bridge and privacy pages. Reads local files only; no network and no clock.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "index.html").read_text(encoding="utf-8")
CSS = (ROOT / "home.css").read_text(encoding="utf-8")
APP = (ROOT / "home.js").read_text(encoding="utf-8")
BRIDGE_PAGES = ("bm", "gateway", "veterans", "los-indios")


def _hero(page: str) -> str:
    m = re.search(r'<header class="hero">.*?</header>', page, re.S)
    if m is None:
        raise AssertionError("homepage needs the hero header")
    return m.group(0)


class HomepageHeroReportTest(unittest.TestCase):
    def test_hero_card_has_no_report_wait_times_button(self) -> None:
        hero = _hero(PAGE)
        self.assertNotIn("reportWaitLink", hero)
        self.assertNotIn("hero-report", hero)
        self.assertNotIn("Report Wait Times", hero)
        self.assertNotIn('href="#crowdSource"', hero)
        self.assertNotIn(".hero-report", CSS)

    def test_crossing_times_toolbar_keeps_report_wait_times(self) -> None:
        toolbar = PAGE.split('<div class="toolbar" id="ports">', 1)[1].split(
            '<div class="toolbar-controls">', 1
        )[0]
        self.assertIn(
            '<a class="report-wait-link" href="#crowdSource" data-i18n="reportWaitLink"',
            toolbar,
        )
        self.assertIn("Report Wait Times", toolbar)
        self.assertIn(".report-wait-link {", CSS)
        self.assertIn('reportWaitLink: "Report Wait Times"', APP)
        self.assertIn('reportWaitLink: "Reportar tiempos de espera"', APP)
        self.assertIn('document.querySelectorAll("a.report-wait-link")', APP)

    def test_bridge_and_privacy_pages_keep_report_wait_times(self) -> None:
        for name in (*BRIDGE_PAGES, "privacy"):
            src = (ROOT / name / "index.html").read_text(encoding="utf-8")
            self.assertIn('class="report-wait"', src, name)
            self.assertIn("Report Wait Times", src, name)
            self.assertIn('href="../#crowdSource"', src, name)


if __name__ == "__main__":
    unittest.main()
