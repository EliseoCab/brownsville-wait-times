#!/usr/bin/env python3
"""Static markup of the four bridge pages: amenity titles/headings, and no wait-time card."""

from __future__ import annotations

import html
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BRIDGES = {
    "bm": ("B&M", "Puente Viejo"),
    "gateway": ("Gateway", "Puente Nuevo"),
    "veterans": ("Veterans", "Puente Los Tomates"),
    "los-indios": ("Los Indios", "Puente Lucio Blanco"),
}


def page(name: str) -> str:
    return (ROOT / name / "index.html").read_text(encoding="utf-8")


class BridgePageMarkupTest(unittest.TestCase):
    def test_titles_headings_and_descriptions_are_about_nearby_amenities(self) -> None:
        for name, (short, mx) in BRIDGES.items():
            src = page(name)
            h1_en = f"{short} Bridge ({mx}): Gas, Food, Hotels & Starbase"
            h1_es = f"Puente {short} ({mx}): gasolina, comida, hoteles y Starbase"
            title = html.unescape(re.search(r"<title[^>]*>([^<]*)</title>", src).group(1))
            self.assertEqual(title, f"{h1_en} · Brownsville", name)
            # amenities.js rewrites the title from these attributes, so both must match.
            en = html.unescape(re.search(r'<title data-i18n-en="([^"]*)"', src).group(1))
            self.assertEqual(en, title, name)
            es = html.unescape(re.search(r'<title [^>]*data-i18n-es="([^"]*)"', src).group(1))
            self.assertEqual(es, f"{h1_es} · Brownsville", name)
            desc = html.unescape(re.search(r'<meta name="description" content="([^"]*)"', src).group(1))
            self.assertTrue(desc.startswith("Gas, food and hotels "), name)
            for word in (f"{short} bridge", mx, "Brownsville", "Starbase"):
                self.assertIn(word, desc, name)
            self.assertNotIn("wait time", desc.lower(), f"{name}: the page shows no wait times, so do not promise them")
            self.assertLessEqual(len(desc), 160, name)
            self.assertEqual(desc, html.unescape(re.search(r'<meta property="og:description" content="([^"]*)"', src).group(1)))
            self.assertEqual(title, html.unescape(re.search(r'<meta property="og:title" content="([^"]*)"', src).group(1)))
            h1 = html.unescape(re.sub(r"<[^>]+>", "|", re.search(r"<h1>(.*?)</h1>", src).group(1)))
            self.assertEqual(h1, f"|{h1_en}||{h1_es}|", name)
            self.assertNotRegex(src, r"(?i)wait time today|tiempo de espera hoy", name)
            self.assertIn(f'<link rel="canonical" href="https://brownsvillewaittimes.com/{name}/" />', src)

    def test_every_amenity_named_in_the_title_is_on_the_page(self) -> None:
        for name in BRIDGES:
            src = page(name)
            for cat in ("gas", "food", "hotels", "spacex"):
                self.assertRegex(src, rf'<article class="poi[^"]*" data-cats="{cat}">', f"{name}: {cat}")

    def test_structured_data_matches_the_page(self) -> None:
        for name in BRIDGES:
            src = page(name)
            ld = json.loads(re.search(r'<script type="application/ld\+json">(.*?)</script>', src, re.S).group(1))
            title = html.unescape(re.search(r"<title[^>]*>([^<]*)</title>", src).group(1))
            desc = html.unescape(re.search(r'<meta name="description" content="([^"]*)"', src).group(1))
            self.assertEqual(ld["name"], title, name)
            self.assertEqual(ld["description"], desc, name)

    def test_wait_time_card_is_gone_and_amenities_follow_the_tabs(self) -> None:
        # Without the marker the Pages Function leaves these pages untouched, even with BRIDGE_PAGES_LIVE=1.
        for name in BRIDGES:
            src = page(name)
            for gone in ("bwt:bridge", "bridgeWaits", "bridge-waits", "Wait times now", "Tiempos de espera ahora"):
                self.assertNotIn(gone, src, name)
            self.assertRegex(src, r'</nav>\s*<h2 class="amenities-heading">', name)
            self.assertLess(src.index('<h2 class="amenities-heading">'), src.index('id="amenityGrid"'), name)
            self.assertIn('<a class="back" href="../">', src, f"{name}: wait times stay one tap away")

    def test_stylesheet_version_is_bumped_everywhere(self) -> None:
        css = (ROOT / "amenities.css").read_text(encoding="utf-8")
        for rule in (".bridge-waits {", ".bridge-waits-list {", ".amenities-heading"):
            self.assertIn(rule, css)
        for name in (*BRIDGES, "privacy"):
            self.assertIn("../amenities.css?v=13", page(name), name)
            self.assertNotIn("amenities.css?v=12", page(name), name)


if __name__ == "__main__":
    unittest.main()
