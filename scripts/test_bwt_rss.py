#!/usr/bin/env python3
"""Unit tests for shared CBP Brownsville RSS helpers in bwt_rss.py.

These cases used to live next to the lag-alarm and Veterans SENTRI
checkers. The helpers are still used by the late-report checker and the
static wait baker. Times are explicit; nothing here depends on the wall
clock or the network.
"""

from __future__ import annotations

import sys
import unittest
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bwt_rss as rss

CHICAGO = rss.CHICAGO


def chicago(y, mo, d, h, mi=0):
    return datetime(y, mo, d, h, mi, tzinfo=CHICAGO)


def item(title: str, hours: str, date: str, body: str) -> str:
    return (
        f"<item><title>{title}</title>"
        f"<description>Hours: {hours} &lt;br/&gt; Date: {date} &lt;br/&gt; {body}"
        f"</description></item>"
    )


def feed(*items: str, pub="Thu, 10 Sep 2026 16:00:00 EST") -> str:
    return (
        "<?xml version='1.0' encoding='UTF-8'?>"
        "<rss version='2.0'><channel>"
        "<title>CBP Border Wait Times</title>"
        f"<pubDate>{pub}</pubDate>"
        + "".join(items)
        + "</channel></rss>"
    )


BM = "Brownsville - B&amp;M"
GW = "Brownsville - Gateway"
VA = "Brownsville - Veterans International"
LI = "Brownsville - Los Indios"

FRESH = "General Lanes: At 2:00 pm CDT 10 min delay 1 lane(s) open"
NOON = "General Lanes: At Noon CDT 5 min delay 1 lane(s) open"
PENDING = "General Lanes: Update Pending"


def four_bridges(bm=FRESH, gw=FRESH, va=FRESH, li=FRESH, date="9/10/2026"):
    return feed(
        item(BM, "24 hrs/day", date, bm),
        item(GW, "24 hrs/day", date, gw),
        item(VA, "6 am-Midnight", date, va),
        item(LI, "6 am-10 pm", date, li),
    )


def veterans_feed(sentri_body: str, hours: str = "6 am-Midnight", extra_commercial: str = "") -> str:
    comm = extra_commercial or (
        "<h4><b> Commercial Vehicles </b></h4> "
        "Maximum Lanes: 4 <br/>General Lanes: At 2:00 pm CDT 0 min delay 2 lane(s) open  "
        "<br/>Fast Lanes: At 2:00 pm CDT 90 min delay 1 lane(s) open  <br/>"
    )
    return (
        "<?xml version='1.0'?><rss><channel>"
        "<pubDate>Thu, 10 Sep 2026 16:00:00 EST</pubDate>"
        "<item><title>Brownsville - Veterans International</title>"
        f"<description>Hours: {hours} &lt;br/&gt; Date: 9/10/2026 &lt;br/&gt; "
        f"{comm}"
        "<h4><b> Passenger Vehicles </b></h4>  Maximum Lanes: 8 <br/>"
        "General Lanes: At 2:00 pm CDT 10 min delay 1 lane(s) open  <br/>"
        f"Sentri Lanes: {sentri_body}  <br/>"
        "Ready Lanes: At 2:00 pm CDT 10 min delay 2 lane(s) open  <br/>"
        "</description></item>"
        "<item><title>Brownsville - B&amp;M</title>"
        "<description>Hours: 24 hrs/day <br/> Date: 9/10/2026 <br/> "
        "Sentri Lanes: At 2:00 pm CDT 90 min delay 1 lane(s) open</description></item>"
        "</channel></rss>"
    )


AFTERNOON = chicago(2026, 9, 10, 14, 30)  # all four open
PREDWN = chicago(2026, 9, 11, 2, 0)  # Veterans + Los Indios closed


class HoursParsingTests(unittest.TestCase):
    def test_24_hours(self):
        w = rss.parse_hours("24 hrs/day")
        self.assertTrue(w.always)
        self.assertEqual(rss.hours_status(w, AFTERNOON, 45), "open")
        self.assertEqual(rss.hours_status(w, PREDWN, 45), "open")

    def test_los_indios_range(self):
        w = rss.parse_hours("6 am-10 pm")
        self.assertFalse(w.always)
        self.assertEqual(w.open_min, 6 * 60)
        self.assertEqual(w.close_min, 22 * 60)
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 6, 0), 45), "open")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 21, 59), 45), "open")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 22, 0), 45), "grace")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 22, 44), 45), "grace")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 22, 45), 45), "closed")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 5, 59), 45), "closed")

    def test_veterans_midnight(self):
        w = rss.parse_hours("6 am-Midnight")
        self.assertEqual(w.open_min, 6 * 60)
        self.assertEqual(w.close_min, 0)
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 10, 23, 59), 45), "open")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 11, 0, 0), 45), "grace")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 11, 0, 44), 45), "grace")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 11, 0, 45), 45), "closed")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 11, 2, 0), 45), "closed")
        self.assertEqual(rss.hours_status(w, chicago(2026, 9, 11, 6, 0), 45), "open")

    def test_clock_variants(self):
        self.assertEqual(rss.parse_clock_to_minutes("Noon"), 12 * 60)
        self.assertEqual(rss.parse_clock_to_minutes("midnight"), 0)
        self.assertEqual(rss.parse_clock_to_minutes("6:00 am"), 6 * 60)
        self.assertEqual(rss.parse_clock_to_minutes("10 p.m."), 22 * 60)
        w = rss.parse_hours("6:00 AM to 10:00 PM")
        self.assertEqual((w.open_min, w.close_min), (6 * 60, 22 * 60))


class StampAndPendingTests(unittest.TestCase):
    def test_noon_and_numeric_stamps(self):
        xml = four_bridges(bm=NOON, date="9/10/2026")
        items = rss.parse_bridge_items(xml, AFTERNOON)
        stamp = items["bm"].newest.astimezone(CHICAGO)
        self.assertEqual(stamp.hour, 12)
        self.assertEqual(stamp.minute, 0)

    def test_pending_only(self):
        xml = four_bridges(li=PENDING)
        items = rss.parse_bridge_items(xml, AFTERNOON)
        self.assertTrue(items["los_indios"].pending_only)
        self.assertFalse(items["bm"].pending_only)

    def test_pending_plus_delay_is_not_pending_only(self):
        body = "General Lanes: At 2:00 pm CDT 10 min delay 1 lane(s) open Ready: Update Pending"
        xml = four_bridges(li=body)
        items = rss.parse_bridge_items(xml, AFTERNOON)
        self.assertFalse(items["los_indios"].pending_only)

    def test_no_channel_pubdate_fallback_per_item(self):
        xml = four_bridges(li=PENDING)
        items = rss.parse_bridge_items(xml, AFTERNOON)
        self.assertIsNone(items["los_indios"].newest)

    def test_live_repo_mirror_parses_four_bridges(self):
        xml = Path(__file__).resolve().parents[1].joinpath("data", "bwt.xml").read_text()
        items = rss.parse_bridge_items(xml, AFTERNOON)
        self.assertEqual(set(items), {"bm", "gateway", "veterans", "los_indios"})
        for spec in rss.BRIDGES:
            it = items[spec["id"]]
            self.assertTrue(it.hours_text)
            self.assertTrue(it.stamps or it.pending_only)


class PassengerSentriParseTests(unittest.TestCase):
    def test_reads_passenger_not_commercial_fast(self):
        xml = veterans_feed("At 4:00 pm CDT 5 min delay 3 lane(s) open")
        items = rss.parse_bridge_items(xml, AFTERNOON)
        lane = rss.passenger_sentri(items["veterans"].description)
        self.assertIsNotNone(lane)
        self.assertEqual(lane.delay_minutes, 5)
        self.assertEqual(lane.lanes_open, 3)
        self.assertFalse(lane.pending)

    def test_does_not_use_commercial_fast_lanes(self):
        xml = veterans_feed(
            "N/A",
            extra_commercial=(
                "<h4><b> Commercial Vehicles </b></h4> "
                "Fast Lanes: At 2:00 pm CDT 90 min delay 1 lane(s) open <br/>"
            ),
        )
        lane = rss.passenger_sentri(rss.parse_bridge_items(xml, AFTERNOON)["veterans"].description)
        self.assertTrue(lane.na)
        self.assertIsNone(lane.delay_minutes)

    def test_live_repo_mirror_has_veterans_sentri(self):
        xml = Path(__file__).resolve().parents[1].joinpath("data", "bwt.xml").read_text()
        items = rss.parse_bridge_items(xml, AFTERNOON)
        lane = rss.passenger_sentri(items["veterans"].description)
        self.assertIsNotNone(lane)
        self.assertIsNotNone(lane.delay_minutes)
        self.assertIsNotNone(lane.lanes_open)


if __name__ == "__main__":
    unittest.main()
