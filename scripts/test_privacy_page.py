#!/usr/bin/env python3
"""The privacy page must read as a privacy notice, not as a second wait-times page."""

from __future__ import annotations

import html
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "privacy" / "index.html").read_text(encoding="utf-8")
SITEMAP = (ROOT / "sitemap.xml").read_text(encoding="utf-8")
# Phrases people search for on the homepage; the privacy page should not compete for them.
COMPETING = ("wait time", "wait-time", "border wait", "brownsville")


def _get(pattern: str) -> str:
    m = re.search(pattern, PAGE)
    assert m, pattern
    return html.unescape(m.group(1))


class PrivacyPageMetaTest(unittest.TestCase):
    def test_title_and_description_read_as_privacy_notice(self) -> None:
        title = _get(r"<title>([^<]*)</title>")
        desc = _get(r'<meta name="description" content="([^"]*)"')
        self.assertIn("Privacy", title)
        self.assertIn("rivacy", desc)
        self.assertLessEqual(len(title), 60)
        self.assertLessEqual(len(desc), 160)
        for text in (title, desc, _get(r'<meta property="og:title" content="([^"]*)"'),
                     _get(r'<meta property="og:description" content="([^"]*)"')):
            for phrase in COMPETING:
                self.assertNotIn(phrase, text.lower())

    def test_og_matches_title_and_description(self) -> None:
        self.assertEqual(_get(r"<title>([^<]*)</title>"), _get(r'<meta property="og:title" content="([^"]*)"'))
        self.assertEqual(_get(r'<meta name="description" content="([^"]*)"'),
                         _get(r'<meta property="og:description" content="([^"]*)"'))

    def test_page_is_kept_out_of_search_results(self) -> None:
        self.assertIn('<meta name="robots" content="noindex, follow" />', PAGE)
        self.assertNotIn("brownsvillewaittimes.com/privacy/", SITEMAP)
        self.assertIn('<link rel="canonical" href="https://brownsvillewaittimes.com/privacy/" />', PAGE)


if __name__ == "__main__":
    unittest.main()
