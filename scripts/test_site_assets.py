#!/usr/bin/env python3
"""Homepage CSS lives in home.css and is wired into the page, the Pages
artifact, and the service worker with one matching cache-busting version."""

from __future__ import annotations

import html
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class HomeCssTest(unittest.TestCase):
    def setUp(self) -> None:
        self.page = (ROOT / "index.html").read_text(encoding="utf-8")
        self.app = (ROOT / "home.js").read_text(encoding="utf-8")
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
        proxy = re.search(r'const FEED_PROXY_URL = "(https://[^"/]+)"', self.app).group(1)
        head = self.page.split("</head>", 1)[0]
        self.assertIn(f'<link rel="preconnect" href="{proxy}" crossorigin />', head)


class HomeJsTest(unittest.TestCase):
    """The app script lives in home.js and is wired like home.css."""

    def setUp(self) -> None:
        self.page = (ROOT / "index.html").read_text(encoding="utf-8")
        self.app = (ROOT / "home.js").read_text(encoding="utf-8")
        self.sw = (ROOT / "sw.js").read_text(encoding="utf-8")
        self.stage = (ROOT / "scripts" / "stage-site.sh").read_text(encoding="utf-8")

    def test_page_loads_home_js_after_helpers(self) -> None:
        m = re.search(r'<script src="home\.js\?v=(\d+)"></script>', self.page)
        self.assertIsNotNone(m, "index.html must load home.js?v=N")
        geo = self.page.index('<script src="geo-opt-in.js')
        near = self.page.index('<script src="nearest-port.js')
        self.assertLess(geo, m.start(), "home.js uses BwtGeo, so it loads after geo-opt-in.js")
        self.assertLess(near, m.start(), "home.js uses BwtNearest, so it loads after nearest-port.js")
        self.assertIn(f'"./home.js?v={m.group(1)}"', self.sw)
        self.assertRegex(self.stage, r" home\.js ")

    def test_no_inline_app_script_left(self) -> None:
        inline = re.findall(r"<script>(.*?)</script>", self.page, re.S)
        self.assertTrue(all(len(body) < 2000 for body in inline), "only the small boot scripts stay inline")
        self.assertIn("function loadData(", self.app)
        self.assertIn("function updateLeaveCard(", self.app)
        self.assertNotIn("</script>", self.app)


class HomepageCopyTest(unittest.TestCase):
    """The static H1, description and bridge paragraph are what search engines read."""

    def setUp(self) -> None:
        self.page = (ROOT / "index.html").read_text(encoding="utf-8")
        self.app = (ROOT / "home.js").read_text(encoding="utf-8")

    def _meta(self, attr: str, name: str) -> str:
        m = re.search(rf'<meta {attr}="{name}" content="([^"]*)"', self.page)
        self.assertIsNotNone(m, name)
        return html.unescape(m.group(1))

    def _i18n(self, lang: str, key: str) -> str:
        block = self.app.split('pageTitle: "', 2)[1 if lang == "en" else 2]
        m = re.search(rf'\b{key}: "((?:[^"\\]|\\.)*)"', block)
        self.assertIsNotNone(m, f"{lang}.{key}")
        return m.group(1)

    def test_h1_is_about_wait_times_and_matches_js(self) -> None:
        m = re.search(r'<h1 data-i18n="heroTitle">([^<]*)</h1>', self.page)
        self.assertIsNotNone(m)
        self.assertEqual(m.group(1), "Brownsville Bridge Wait Times Today")
        self.assertEqual(m.group(1), self._i18n("en", "heroTitle"))
        self.assertEqual(self._i18n("es", "heroTitle"), "Tiempos de espera en los puentes de Brownsville hoy")

    def test_meta_description_is_short_and_keyworded(self) -> None:
        for attr, name in (("name", "description"), ("property", "og:description")):
            desc = self._meta(attr, name)
            self.assertTrue(desc.startswith("Brownsville border wait times"), name)
            # English snippet stays first; Spanish query terms follow, so the cap is above 160.
            self.assertLessEqual(len(desc), 230, name)
            self.assertGreaterEqual(len(desc), 140, name)
            self.assertEqual(desc, self._i18n("en", "pageDesc"), name)
        self.assertLessEqual(len(self._i18n("es", "pageDesc")), 160)

    def test_visible_paragraph_names_four_bridges_in_both_languages(self) -> None:
        m = re.search(r'<p class="hero-lead" data-i18n="heroLead">([^<]*)</p>', self.page)
        self.assertIsNotNone(m)
        text = html.unescape(m.group(1))
        self.assertEqual(text, self._i18n("en", "heroLead"))
        for lang_text in (text, self._i18n("es", "heroLead")):
            for name in ("B&M", "Puente Viejo", "Gateway", "Puente Nuevo", "Veterans",
                         "Puente Los Tomates", "Los Indios", "Puente Lucio Blanco"):
                self.assertIn(name, lang_text)

    def test_h1_may_wrap_on_narrow_screens(self) -> None:
        css = (ROOT / "home.css").read_text(encoding="utf-8")
        self.assertNotIn("white-space: nowrap", css.split(".hero h1 {", 1)[1].split("}", 1)[0])


class LiveCamsSpaceTest(unittest.TestCase):
    """While the cameras are checked, the space they take once online is held, so the toolbar below does not jump."""

    def setUp(self) -> None:
        self.css = (ROOT / "home.css").read_text(encoding="utf-8")

    def test_checking_state_holds_two_card_placeholders(self) -> None:
        css = self.css
        self.assertIn('.live-cams[data-state="checking"] .live-cams-grid {\n  display: grid;', css)
        block = css.split('.live-cams[data-state="checking"] .live-cams-grid::before,', 1)[1].split("}", 1)[0]
        self.assertIn('.live-cams[data-state="checking"] .live-cams-grid::after', block)
        self.assertIn('content: ""', block)
        self.assertIn("aspect-ratio: 16 / 10;", block)
        self.assertIn("box-sizing: content-box;", block)

    def test_phone_placeholders_match_the_16_9_frames(self) -> None:
        phone = self.css.rsplit("@media (max-width: 560px) {", 1)[1]
        self.assertIn('.live-cams[data-state="checking"] .live-cams-grid::before', phone)
        self.assertIn("aspect-ratio: 16 / 9;", phone)

    def test_credit_line_space_is_reserved_but_invisible(self) -> None:
        block = self.css.rsplit('.live-cams[data-state="checking"] .live-cams-credit {', 1)[1].split("}", 1)[0]
        self.assertIn("display: block;", block)
        self.assertIn("visibility: hidden;", block)

    def test_online_and_offline_rules_are_unchanged(self) -> None:
        self.assertIn('.live-cams[data-state="offline"] .live-cams-grid,\n.live-cams[data-state="offline"] .live-cams-credit,', self.css)
        self.assertIn('.live-cams[data-state="checking"] .live-cams-grid,\n.live-cams[data-state="checking"] .live-cams-credit {\n  display: none;', self.css)


class HomepageFaqTest(unittest.TestCase):
    """The collapsed FAQ and its FAQPage markup say exactly the same thing."""

    def setUp(self) -> None:
        self.page = (ROOT / "index.html").read_text(encoding="utf-8")
        self.app = (ROOT / "home.js").read_text(encoding="utf-8")

    def _visible(self) -> list[tuple[str, str]]:
        sec = re.search(r'<section class="faq" id="faq".*?</section>', self.page, re.S)
        self.assertIsNotNone(sec, "homepage needs the FAQ section")
        items = re.findall(
            r'<details class="faq-item">\s*<summary><span data-i18n="(faq\dq)">([^<]*)</span></summary>'
            r'\s*<p data-i18n="(faq\da)">([^<]*)</p>',
            sec.group(0),
        )
        return [(html.unescape(q), html.unescape(a)) for _, q, _, a in items]

    def _markup(self) -> list[tuple[str, str]]:
        import json
        for raw in re.findall(r'<script type="application/ld\+json">(.*?)</script>', self.page, re.S):
            data = json.loads(raw)
            if data.get("@type") == "FAQPage":
                return [(e["name"], e["acceptedAnswer"]["text"]) for e in data["mainEntity"]]
        self.fail("no FAQPage JSON-LD")

    def test_markup_matches_visible_text_exactly(self) -> None:
        visible = self._visible()
        self.assertGreaterEqual(len(visible), 3)
        self.assertEqual(visible, self._markup())

    def test_faq_is_collapsed_and_last_thing_in_main(self) -> None:
        self.assertNotRegex(self.page, r"<details[^>]*\sopen")
        main = self.page.split("<main", 1)[1].split("</main>", 1)[0]
        self.assertIn('class="faq"', main.split('class="disclaimer"', 1)[1])
        self.assertNotIn("<section", main.split('class="faq"', 1)[1].split("</section>", 1)[1])

    def test_every_faq_string_has_english_and_spanish(self) -> None:
        en = self.app.split('pageTitle: "', 2)[1]
        es = self.app.split('pageTitle: "', 2)[2]
        keys = ["faqTitle"] + [f"faq{i}{k}" for i in range(1, len(self._visible()) + 1) for k in "qa"]
        for key in keys:
            self.assertRegex(en, rf"\b{key}: \"")
            self.assertRegex(es, rf"\b{key}: \"")
        for i, (q, a) in enumerate(self._visible(), 1):
            m = re.search(rf'\bfaq{i}q: "((?:[^"\\]|\\.)*)"', en)
            self.assertEqual(m.group(1), q)
            m = re.search(rf'\bfaq{i}a: "((?:[^"\\]|\\.)*)"', en)
            self.assertEqual(m.group(1), a)


if __name__ == "__main__":
    unittest.main()
