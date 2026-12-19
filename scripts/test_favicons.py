#!/usr/bin/env python3
"""Ensure the Río Crossing favicon and app icons exist and are wired into
every page, the staged site artifact, and the service worker."""

from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VERSION = "3"
ICON_FILES = (
    "icons/favicon.svg",
    "icons/favicon.ico",
    "icons/favicon-32.png",
    "icons/apple-touch-icon.png",
    "icons/icon-192.png",
    "icons/icon-512.png",
)
HTML_PAGES = (
    "index.html",
    "404.html",
    "bm/index.html",
    "gateway/index.html",
    "los-indios/index.html",
    "veterans/index.html",
    "privacy/index.html",
)


class FaviconsTest(unittest.TestCase):
    def test_icon_files_exist_and_are_valid(self) -> None:
        for rel in ICON_FILES:
            path = ROOT / rel
            self.assertTrue(path.is_file(), f"Missing {rel}")
            self.assertGreater(path.stat().st_size, 0, f"Empty {rel}")

        svg = (ROOT / "icons/favicon.svg").read_text(encoding="utf-8")
        self.assertIn("<svg", svg)
        self.assertIn("rioBridgeCut", svg)

        ico = (ROOT / "icons/favicon.ico").read_bytes()
        self.assertEqual(ico[:4], b"\x00\x00\x01\x00", "favicon.ico must have a valid ICO header")

    def test_stage_script_copies_all_icons(self) -> None:
        stage = (ROOT / "scripts/stage-site.sh").read_text(encoding="utf-8")
        for rel in ICON_FILES:
            self.assertIn(rel, stage, f"stage-site.sh must copy {rel}")

    def test_service_worker_precaches_svg_favicon(self) -> None:
        sw = (ROOT / "sw.js").read_text(encoding="utf-8")
        self.assertIn('"./icons/favicon.svg"', sw)

    def test_html_pages_link_versioned_favicons(self) -> None:
        for rel in HTML_PAGES:
            html = (ROOT / rel).read_text(encoding="utf-8")
            self.assertIn(f"favicon.svg?v={VERSION}", html, f"{rel} missing favicon.svg?v={VERSION}")
            self.assertIn(f"favicon.ico?v={VERSION}", html, f"{rel} missing favicon.ico?v={VERSION}")


if __name__ == "__main__":
    unittest.main()
