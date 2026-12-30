#!/usr/bin/env python3
"""robots.txt keeps training crawlers off / and search/answer bots on /.

Regression: a robots.txt edit that drops a Disallow for a training
crawler, or that blocks Googlebot, Bingbot, or an AI answer bot from /,
would let training crawls through or hide the site from search and
answers. Parses the local file only; no network and no clock.
"""

from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ROBOTS = ROOT / "robots.txt"
SITEMAP_LINE = "Sitemap: https://brownsvillewaittimes.com/sitemap.xml"

BLOCKED = (
    "GPTBot",
    "ClaudeBot",
    "anthropic-ai",
    "CCBot",
    "Bytespider",
    "Google-Extended",
    "meta-externalagent",
    "Applebot-Extended",
)
ALLOWED = (
    "Googlebot",
    "Bingbot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "PerplexityBot",
    "Perplexity-User",
    "Claude-SearchBot",
    "Claude-User",
)


def _parse_groups(text: str) -> list[dict]:
    groups: list[dict] = []
    current: dict | None = None
    collecting_agents = False
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip().lower()
        value = value.strip()
        if key == "user-agent":
            if current is None or not collecting_agents:
                current = {"agents": set(), "rules": []}
                groups.append(current)
            current["agents"].add(value.casefold())
            collecting_agents = True
            continue
        collecting_agents = False
        if current is None:
            continue
        if key in ("allow", "disallow"):
            current["rules"].append((key == "allow", value))
    return groups


def _groups_for(groups: list[dict], agent: str) -> list[dict]:
    token = agent.casefold()
    specific = [group for group in groups if token in group["agents"]]
    if specific:
        return specific
    return [group for group in groups if "*" in group["agents"]]


def _pattern_matches(pattern: str, path: str) -> bool:
    if pattern == "":
        return False
    if pattern.endswith("$"):
        return path == pattern[:-1]
    return path.startswith(pattern)


def can_fetch(text: str, agent: str, path: str) -> bool:
    rules: list[tuple[bool, str]] = []
    for group in _groups_for(_parse_groups(text), agent):
        rules.extend(group["rules"])
    best: tuple[int, bool] | None = None
    for allow, pattern in rules:
        if not _pattern_matches(pattern, path):
            continue
        length = len(pattern[:-1] if pattern.endswith("$") else pattern)
        if best is None or length > best[0] or (length == best[0] and allow):
            best = (length, allow)
    if best is None:
        return True
    return best[1]


class RobotsTxtTest(unittest.TestCase):
    def test_training_crawlers_blocked_search_and_answer_bots_allowed(self) -> None:
        text = ROBOTS.read_text(encoding="utf-8")
        self.assertIn(SITEMAP_LINE, text.splitlines())
        self.assertIn("User-agent: *\nAllow: /", text)
        for agent in BLOCKED:
            self.assertFalse(
                can_fetch(text, agent, "/"),
                f"{agent} must be disallowed from /",
            )
        for agent in ALLOWED:
            self.assertTrue(
                can_fetch(text, agent, "/"),
                f"{agent} must be allowed to fetch /",
            )


if __name__ == "__main__":
    unittest.main()
