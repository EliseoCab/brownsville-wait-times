#!/usr/bin/env python3
"""Static markup of the four bridge pages: amenity titles/headings and the wait-time block the Pages Function fills."""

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
            for word in (f"{short} bridge", mx, "Brownsville", "Starbase", "live CBP wait times"):
                self.assertIn(word, desc, name)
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

    def test_wait_block_sits_above_the_amenities(self) -> None:
        for name in BRIDGES:
            src = page(name)
            self.assertEqual(src.count("<!--bwt:bridge-->"), 1, name)
            self.assertEqual(src.count("<!--/bwt:bridge-->"), 1, name)
            block = src.index("<!--bwt:bridge-->")
            heading = src.index('<h2 class="amenities-heading">')
            grid = src.index('id="amenityGrid"')
            self.assertLess(src.index("</nav>"), block, name)
            self.assertLess(block, heading, name)
            self.assertLess(heading, grid, name)

    def test_static_fallback_is_honest_without_live_data(self) -> None:
        # Served when the flag is off or KV is empty: it must not show numbers, and must point to the homepage.
        for name in BRIDGES:
            src = page(name)
            m = re.search(r"<!--bwt:bridge-->(.*?)<!--/bwt:bridge-->", src, re.S)
            block = m.group(1)
            self.assertIn('data-state="static"', block)
            self.assertIn('<a href="../">', block)
            self.assertNotRegex(re.sub(r"<[^>]+>", " ", block), r"\d+ min")

    def test_stylesheet_version_is_bumped_everywhere(self) -> None:
        css = (ROOT / "amenities.css").read_text(encoding="utf-8")
        for rule in (".bridge-waits {", ".bridge-waits-list {", ".amenities-heading"):
            self.assertIn(rule, css)
        for name in (*BRIDGES, "privacy"):
            self.assertIn("../amenities.css?v=13", page(name), name)
            self.assertNotIn("amenities.css?v=12", page(name), name)


if __name__ == "__main__":
    unittest.main()
