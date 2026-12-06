#!/usr/bin/env python3
"""Homepage CSS lives in home.css and is wired into the page, the Pages
artifact, and the service worker with one matching cache-busting version."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class HomeCssTest(unittest.TestCase):
    def setUp(self) -> None:
        self.page = (ROOT / "index.html").read_text(encoding="utf-8")
        self.css = (ROOT / "home.css").read_text(encoding="utf-8")
        self.sw = (ROOT / "sw.js").read_text(encoding="utf-8")
        self.stage = (ROOT / "scripts" / "stage-site.sh").read_text(encoding="utf-8")

    def _css_version(self) -> str:
        m = re.search(r'<link rel="stylesheet" href="home\.css\?v=(\d+)" />', self.page)
        self.assertIsNotNone(m, "index.html must link home.css?v=N")
        return m.group(1)

    def test_page_links_external_css_in_head(self) -> None:
        self._css_version()
        head = self.page.split("</head>", 1)[0]
        self.assertIn("home.css?v=", head)
        self.assertNotIn("<style", self.page, "homepage CSS belongs in home.css")

    def test_css_file_has_page_styles(self) -> None:
        self.assertNotIn("<style", self.css)
        self.assertNotIn("</style>", self.css)
        for rule in (":root {", 'html[data-theme="dark"]', ".live-cam-frame {", "prefers-reduced-motion"):
            self.assertIn(rule, self.css)

    def test_stage_and_service_worker_use_same_version(self) -> None:
        version = self._css_version()
        self.assertRegex(self.stage, r"\bcp index\.html home\.css ")
        self.assertIn(f'"./home.css?v={version}"', self.sw)
        sw_version = int(re.search(r"bwt-shell-v(\d+)", self.sw).group(1))
        self.assertGreaterEqual(sw_version, 86, "bump the SW cache when the precache list changes")

    def test_tweet_media_reserves_height(self) -> None:
        rule = self.css.split(".x-post-media {", 1)[1].split("}", 1)[0]
        self.assertIn("height: 160px;", rule)
        self.assertNotIn("max-height", rule)
        self.assertIn("object-fit: cover;", rule)

    def test_preconnect_matches_feed_proxy(self) -> None:
        proxy = re.search(r'const FEED_PROXY_URL = "(https://[^"/]+)"', self.page).group(1)
        head = self.page.split("</head>", 1)[0]
        self.assertIn(f'<link rel="preconnect" href="{proxy}" crossorigin />', head)


if __name__ == "__main__":
    unittest.main()
