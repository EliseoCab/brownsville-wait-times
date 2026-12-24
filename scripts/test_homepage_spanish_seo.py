#!/usr/bin/env python3
"""Homepage head metadata names the Spanish bridge-line queries.

Regression: if "fila de puentes Matamoros", "fila de puentes Brownsville",
or "tiempo de espera" drop out of the homepage description, Open Graph
description, or WebPage JSON-LD, search engines stop matching those
Spanish queries. Reads local files only; no network and no clock.
"""

from __future__ import annotations

import html
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "index.html").read_text(encoding="utf-8")

SPANISH_TERMS = (
    "fila de puentes Matamoros",
    "fila de puentes Brownsville",
    "tiempo de espera",
)
ENGLISH_KEEP = (
    "Brownsville border wait times",
    "B&M",
    "Puente Viejo",
    "Gateway",
    "Puente Nuevo",
    "Veterans",
    "Los Tomates",
    "Los Indios",
    "Lucio Blanco",
)
VISIBLE_H1 = "Brownsville Bridge Wait Times Today"
VISIBLE_LEAD = (
    "Live wait times for the four Brownsville–Matamoros border bridges: "
    "B&M (Puente Viejo), Gateway (Puente Nuevo), Veterans (Puente Los Tomates) "
    "and Los Indios (Puente Lucio Blanco)."
)


def _head(page: str) -> str:
    return page.split("</head>", 1)[0]


def _meta(page: str, attr: str, name: str) -> str:
    m = re.search(rf'<meta {attr}="{re.escape(name)}" content="([^"]*)"', page)
    if m is None:
        raise AssertionError(f"missing meta {attr}={name}")
    return html.unescape(m.group(1))


def _webpage_ld(page: str) -> dict:
    for raw in re.findall(r'<script type="application/ld\+json">(.*?)</script>', page, re.S):
        data = json.loads(raw)
        if data.get("@type") == "WebPage":
            return data
    raise AssertionError("homepage needs WebPage JSON-LD")


class HomepageSpanishSeoTest(unittest.TestCase):
    def test_meta_and_og_descriptions_include_spanish_queries(self) -> None:
        head = _head(PAGE)
        for attr, name in (("name", "description"), ("property", "og:description")):
            desc = _meta(head, attr, name)
            lowered = desc.casefold()
            for term in SPANISH_TERMS:
                self.assertIn(term.casefold(), lowered, f"{name} missing {term!r}")
            for keep in ENGLISH_KEEP:
                self.assertIn(keep, desc, f"{name} lost {keep!r}")

    def test_webpage_json_ld_includes_spanish_queries(self) -> None:
        data = _webpage_ld(PAGE)
        desc = data["description"]
        lowered = desc.casefold()
        for term in SPANISH_TERMS:
            self.assertIn(term.casefold(), lowered, f"JSON-LD missing {term!r}")
        for name in ("Puente Nuevo", "Puente Viejo", "Puente Los Tomates", "Puente Lucio Blanco"):
            self.assertIn(name, desc, f"JSON-LD lost {name!r}")
        self.assertIn("Brownsville", desc)
        self.assertIn("Matamoros", desc)

    def test_visible_homepage_copy_is_unchanged(self) -> None:
        h1 = re.search(r'<h1 data-i18n="heroTitle">([^<]*)</h1>', PAGE)
        lead = re.search(r'<p class="hero-lead" data-i18n="heroLead">([^<]*)</p>', PAGE)
        self.assertIsNotNone(h1)
        self.assertIsNotNone(lead)
        self.assertEqual(h1.group(1), VISIBLE_H1)
        self.assertEqual(html.unescape(lead.group(1)), VISIBLE_LEAD)
        body = PAGE.split("<body>", 1)[1]
        self.assertNotIn("fila de puentes", body.casefold())


if __name__ == "__main__":
    unittest.main()
