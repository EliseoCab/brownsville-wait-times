#!/usr/bin/env python3
"""Tests for the late CBP wait-time report alert.

Each test names the regression it catches. Times are explicit; nothing
here depends on the wall clock or the network.
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import late_cbp_report as late
import send_alert_email as mail

CHICAGO = late.CHICAGO
ROOT = Path(__file__).resolve().parent.parent


def chicago(y, mo, d, h, mi=0):
    return datetime(y, mo, d, h, mi, tzinfo=CHICAGO)


def item(title: str, hours: str, date: str, body: str) -> str:
    return (
        f"<item><title>{title}</title>"
        f"<description>Hours: {hours} <br/> Date: {date} <br/> {body}"
        f"</description></item>"
    )


def feed(*items: str, pub="Thu, 10 Dec 2026 20:15:06 EST") -> str:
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

FRESH_2PM = "General Lanes: At 2:00 pm CST 10 min delay 1 lane(s) open"
OLD_1PM = "General Lanes: At 1:00 pm CST 10 min delay 1 lane(s) open"
PENDING = "General Lanes: Update Pending"
NO_STAMP = "General Lanes: 10 min delay 1 lane(s) open"
FRESH_6AM = "General Lanes: At 6:00 am CST 5 min delay 1 lane(s) open"
OLD_5AM = "General Lanes: At 5:00 am CST 5 min delay 1 lane(s) open"
FRESH_9PM = "General Lanes: At 9:00 pm CST 5 min delay 1 lane(s) open"
FRESH_11PM = "General Lanes: At 11:00 pm CST 5 min delay 1 lane(s) open"

DATE = "12/10/2026"
AT_215 = chicago(2026, 12, 10, 14, 15)
AT_615 = chicago(2026, 12, 10, 6, 15)
AT_1015PM = chicago(2026, 12, 10, 22, 15)
AT_1115PM = chicago(2026, 12, 10, 23, 15)
AT_1215AM = chicago(2026, 12, 11, 0, 15)


def four_bridges(bm=FRESH_2PM, gw=FRESH_2PM, va=FRESH_2PM, li=FRESH_2PM, date=DATE, pub=None):
    kwargs = {}
    if pub is not None:
        kwargs["pub"] = pub
    return feed(
        item(BM, "24 hrs/day", date, bm),
        item(GW, "24 hrs/day", date, gw),
        item(VA, "6 am-Midnight", date, va),
        item(LI, "6 am-10 pm", date, li),
        **kwargs,
    )


class FeedAndClockTests(unittest.TestCase):
    def test_uses_filtered_brownsville_rss_url_not_all_ports_xml(self):
        self.assertEqual(
            late.CBP_FEED_URL,
            "https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43",
        )
        self.assertNotIn("/xml/bwt.xml", late.CBP_FEED_URL)

    def test_fresh_pubdate_does_not_hide_previous_hour_stamps(self):
        xml = four_bridges(bm=OLD_1PM, gw=OLD_1PM, pub="Thu, 10 Dec 2026 20:15:06 EST")
        report = late.evaluate_late_report(xml, now=AT_215)
        late_ids = [b.bridge_id for b in report.late]
        self.assertEqual(late_ids, ["bm", "gateway"])

    def test_current_hour_stamp_is_not_late_at_215(self):
        report = late.evaluate_late_report(four_bridges(), now=AT_215)
        self.assertEqual(report.late, [])
        self.assertEqual([b.bridge_id for b in report.current], ["bm", "gateway", "veterans", "los_indios"])


class LateDetectionTests(unittest.TestCase):
    def test_previous_hour_stamp_is_late(self):
        report = late.evaluate_late_report(four_bridges(bm=OLD_1PM), now=AT_215)
        self.assertEqual([b.name for b in report.late], ["B&M"])
        self.assertEqual(report.late[0].latest_label, "1:00 PM CST")

    def test_update_pending_is_late(self):
        report = late.evaluate_late_report(four_bridges(gw=PENDING), now=AT_215)
        self.assertEqual([b.name for b in report.late], ["Gateway"])
        self.assertTrue(report.late[0].pending)

    def test_missing_stamp_is_late(self):
        report = late.evaluate_late_report(four_bridges(va=NO_STAMP), now=AT_215)
        self.assertEqual([b.name for b in report.late], ["Veterans"])
        self.assertIsNone(report.late[0].stamp)
        self.assertFalse(report.late[0].pending)

    def test_missing_bridge_item_is_late_when_open(self):
        xml = feed(
            item(GW, "24 hrs/day", DATE, FRESH_2PM),
            item(VA, "6 am-Midnight", DATE, FRESH_2PM),
            item(LI, "6 am-10 pm", DATE, FRESH_2PM),
        )
        report = late.evaluate_late_report(xml, now=AT_215)
        self.assertEqual([b.name for b in report.late], ["B&M"])
        self.assertEqual(report.late[0].latest_label, "no stamp")

    def test_site_lag_is_irrelevant_because_only_cbp_xml_is_read(self):
        # A current CBP stamp must not alert even if a caller had a stale site copy.
        report = late.evaluate_late_report(four_bridges(), now=AT_215)
        subject, body = late.format_late_report_alert(report)
        self.assertEqual(subject, "")
        self.assertEqual(body, "")


class HoursSkipTests(unittest.TestCase):
    def test_los_indios_skipped_during_post_close_grace(self):
        xml = four_bridges(
            bm=FRESH_9PM,
            gw=FRESH_9PM,
            va=FRESH_9PM,
            li="General Lanes: At 9:00 pm CST 5 min delay 1 lane(s) open",
        )
        report = late.evaluate_late_report(xml, now=AT_1015PM)
        skipped = {b.bridge_id: b.skip_reason for b in report.bridges if b.skipped}
        self.assertEqual(skipped.get("los_indios"), "post-close grace")
        self.assertNotIn("los_indios", [b.bridge_id for b in report.late])

    def test_los_indios_skipped_after_grace_when_closed(self):
        xml = four_bridges(
            bm=FRESH_11PM,
            gw=FRESH_11PM,
            va=FRESH_11PM,
            li="General Lanes: At 9:00 pm CST 5 min delay 1 lane(s) open",
        )
        report = late.evaluate_late_report(xml, now=AT_1115PM)
        li = next(b for b in report.bridges if b.bridge_id == "los_indios")
        self.assertTrue(li.skipped)
        self.assertEqual(li.skip_reason, "outside operating hours")
        self.assertFalse(li.late)

    def test_veterans_skipped_during_post_midnight_grace(self):
        xml = feed(
            item(BM, "24 hrs/day", "12/11/2026", "General Lanes: At 12:00 am CST 5 min delay 1 lane(s) open"),
            item(GW, "24 hrs/day", "12/11/2026", "General Lanes: At 12:00 am CST 5 min delay 1 lane(s) open"),
            item(VA, "6 am-Midnight", "12/10/2026", "General Lanes: At 11:00 pm CST 5 min delay 1 lane(s) open"),
            item(LI, "6 am-10 pm", "12/10/2026", "General Lanes: At 9:00 pm CST 5 min delay 1 lane(s) open"),
        )
        report = late.evaluate_late_report(xml, now=AT_1215AM)
        skipped = {b.bridge_id: b.skip_reason for b in report.bridges if b.skipped}
        self.assertEqual(skipped.get("veterans"), "post-close grace")
        self.assertEqual(skipped.get("los_indios"), "outside operating hours")
        self.assertEqual(report.late, [])

    def test_open_limited_hours_bridge_at_615_needs_6am_stamp(self):
        xml = four_bridges(bm=FRESH_6AM, gw=FRESH_6AM, va=OLD_5AM, li=FRESH_6AM)
        report = late.evaluate_late_report(xml, now=AT_615)
        self.assertEqual([b.name for b in report.late], ["Veterans"])

    def test_bm_and_gateway_still_checked_overnight(self):
        xml = feed(
            item(BM, "24 hrs/day", "12/11/2026", "General Lanes: At 1:00 am CST 5 min delay 1 lane(s) open"),
            item(GW, "24 hrs/day", "12/11/2026", "General Lanes: At 2:00 am CST 5 min delay 1 lane(s) open"),
            item(VA, "6 am-Midnight", "12/10/2026", "General Lanes: At 11:00 pm CST 5 min delay 1 lane(s) open"),
            item(LI, "6 am-10 pm", "12/10/2026", "General Lanes: At 9:00 pm CST 5 min delay 1 lane(s) open"),
        )
        report = late.evaluate_late_report(xml, now=chicago(2026, 12, 11, 2, 15))
        self.assertEqual([b.name for b in report.late], ["B&M"])
        skipped = {b.bridge_id for b in report.bridges if b.skipped}
        self.assertEqual(skipped, {"veterans", "los_indios"})


class EmailCopyTests(unittest.TestCase):
    def test_approved_wording_for_two_late_bridges(self):
        xml = four_bridges(bm=OLD_1PM, gw=OLD_1PM, va=FRESH_2PM, li=FRESH_2PM)
        report = late.evaluate_late_report(xml, now=AT_215)
        subject, body = late.format_late_report_alert(report)
        self.assertEqual(subject, "BWT: CBP wait-time report not updated for 2:00 PM")
        self.assertEqual(
            body,
            "Checked at 2:15 PM CST.\n"
            "\n"
            "CBP's raw wait-time report has not posted the 2:00 PM update for these bridges:\n"
            "\n"
            "- B&M: latest report is 1:00 PM CST\n"
            "- Gateway: latest report is 1:00 PM CST\n"
            "\n"
            "These bridges are current:\n"
            "\n"
            "- Veterans: 2:00 PM CST\n"
            "- Los Indios: 2:00 PM CST\n",
        )
        self.assertNotIn("test notice", body.lower())

    def test_pending_and_missing_stamp_wording(self):
        xml = four_bridges(bm=PENDING, gw=NO_STAMP)
        report = late.evaluate_late_report(xml, now=AT_215)
        _subject, body = late.format_late_report_alert(report)
        self.assertIn("- B&M: Update Pending\n", body)
        self.assertIn("- Gateway: no stamp\n", body)
        self.assertNotIn("latest report is", body.split("These bridges are current:")[0])

    def test_omits_current_section_when_no_open_bridge_is_current(self):
        xml = four_bridges(bm=OLD_1PM, gw=OLD_1PM, va=OLD_1PM, li=OLD_1PM)
        report = late.evaluate_late_report(xml, now=AT_215)
        _subject, body = late.format_late_report_alert(report)
        self.assertNotIn("These bridges are current:", body)

    def test_no_recovery_notice_when_report_is_current(self):
        report = late.evaluate_late_report(four_bridges(), now=AT_215)
        self.assertEqual(late.format_late_report_alert(report), ("", ""))

    def test_alert_lists_closed_and_post_close_grace_bridges_after_current(self):
        """Regression: closed bridges were omitted from the alert email body."""
        now = chicago(2027, 1, 2, 0, 15)
        xml = feed(
            item(BM, "24 hrs/day", "01/02/2027", "General Lanes: At 12:00 am CST 10 min delay 1 lane(s) open"),
            item(GW, "24 hrs/day", "01/01/2027", FRESH_11PM),
            item(VA, "6 am-Midnight", "01/01/2027", FRESH_11PM),
            item(LI, "6 am-10 pm", "01/01/2027", FRESH_9PM),
        )
        report = late.evaluate_late_report(xml, now=now)
        report.audit = [late.SourceAudit(name="CBP RSS", url=late.CBP_FEED_URL, fetched_at=now, outcome="ok")]
        _subject, body = late.format_late_report_alert(report)
        self.assertEqual(
            body,
            "Checked at 12:15 AM CST.\n"
            "\n"
            "CBP's raw wait-time report has not posted the 12:00 AM update for these bridges:\n"
            "\n"
            "- Gateway: latest report is 11:00 PM CST\n"
            "\n"
            "These bridges are current:\n"
            "\n"
            "- B&M: 12:00 AM CST\n"
            "\n"
            "These bridges are closed:\n"
            "\n"
            "- Veterans: closed (post-close grace)\n"
            "- Los Indios: closed (outside operating hours)\n"
            "\n" + late.format_audit(report.audit),
        )

        now = chicago(2027, 1, 2, 1, 15)
        xml = four_bridges(
            bm="General Lanes: At 12:00 am CST 10 min delay 1 lane(s) open",
            gw="General Lanes: At 12:00 am CST 10 min delay 1 lane(s) open",
            date="01/02/2027",
        )
        report = late.evaluate_late_report(
            xml, now=now, already_sent=[late.missed_hour_key("bm", now)]
        )
        _subject, body = late.format_late_report_alert(report)
        self.assertEqual(
            body,
            "Checked at 1:15 AM CST.\n"
            "\n"
            "CBP's raw wait-time report has not posted the 1:00 AM update for these bridges:\n"
            "\n"
            "- Gateway: latest report is 12:00 AM CST\n"
            "\n"
            "These bridges are closed:\n"
            "\n"
            "- Veterans: closed (outside operating hours)\n"
            "- Los Indios: closed (outside operating hours)\n",
        )

    def test_alert_omits_closed_section_when_no_bridges_are_closed(self):
        """Regression: an empty closed section, or one listing already-notified bridges."""
        xml = four_bridges(bm=OLD_1PM, gw=OLD_1PM)
        report = late.evaluate_late_report(
            xml, now=AT_215, already_sent=[late.missed_hour_key("bm", AT_215)]
        )
        _subject, body = late.format_late_report_alert(report)
        self.assertNotIn("These bridges are closed:", body)
        self.assertNotIn("B&M", body)
        self.assertIn("- Gateway: latest report is 1:00 PM CST", body)

class DedupAndRecipientTests(unittest.TestCase):
    def test_second_notice_for_same_bridge_and_missed_hour_is_suppressed(self):
        xml = four_bridges(bm=OLD_1PM, gw=FRESH_2PM)
        first = late.evaluate_late_report(xml, now=AT_215)
        self.assertEqual([b.bridge_id for b in first.late], ["bm"])
        keys = late.pending_keys(first)
        second = late.evaluate_late_report(xml, now=AT_215, already_sent=keys)
        self.assertEqual(second.late, [])
        bm = next(b for b in second.bridges if b.bridge_id == "bm")
        self.assertEqual(bm.skip_reason, "already notified for this missed hour")

    def test_next_missed_hour_can_notify_the_same_bridge_again(self):
        xml = four_bridges(
            bm="General Lanes: At 1:00 pm CST 10 min delay 1 lane(s) open",
            gw=FRESH_2PM,
            va=FRESH_2PM,
            li=FRESH_2PM,
        )
        first = late.evaluate_late_report(xml, now=AT_215)
        later_xml = four_bridges(
            bm="General Lanes: At 2:00 pm CST 10 min delay 1 lane(s) open",
            gw="General Lanes: At 3:00 pm CST 10 min delay 1 lane(s) open",
            va="General Lanes: At 3:00 pm CST 10 min delay 1 lane(s) open",
            li="General Lanes: At 3:00 pm CST 10 min delay 1 lane(s) open",
        )
        later = late.evaluate_late_report(
            later_xml,
            now=chicago(2026, 12, 10, 15, 15),
            already_sent=late.pending_keys(first),
        )
        self.assertEqual([b.bridge_id for b in later.late], ["bm"])

    def test_default_recipient_is_testing_gmail_when_blank(self):
        self.assertEqual(late.alert_recipients(""), ["eliseocab@gmail.com"])
        with patch.dict(os.environ, {"LATE_REPORT_ALERT_TO": ""}, clear=False):
            self.assertEqual(late.alert_recipients(), ["eliseocab@gmail.com"])

    def test_cbp_dhs_gov_address_is_kept_alongside_gmail(self):
        # Regression: LATE_REPORT_ALERT_TO used to drop @cbp.dhs.gov addresses,
        # so a CBP mailbox never received the late-report alert.
        mixed = late.alert_recipients(
            "eliseocab@gmail.com, eliseo.cabrera@cbp.dhs.gov"
        )
        self.assertEqual(
            mixed,
            ["eliseocab@gmail.com", "eliseo.cabrera@cbp.dhs.gov"],
        )
        cbp_only = late.alert_recipients(
            "eliseo.cabrera@cbp.dhs.gov,Brownsvilleopscenter@cbp.dhs.gov"
        )
        self.assertEqual(
            cbp_only,
            ["eliseo.cabrera@cbp.dhs.gov", "Brownsvilleopscenter@cbp.dhs.gov"],
        )

    def test_feature_flag_defaults_off(self):
        self.assertFalse(late.alert_enabled(""))
        self.assertFalse(late.alert_enabled("false"))
        self.assertTrue(late.alert_enabled("true"))


class FetchFailureAndCliTests(unittest.TestCase):
    def test_empty_feed_does_not_build_a_late_alert(self):
        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "missing.xml")
            with patch("sys.stdout", buf):
                rc = late.main(["--cbp", missing, "--now", "2026-12-10T14:15:00-06:00"])
        self.assertEqual(rc, 0)
        out = buf.getvalue()
        self.assertIn("no late-report email", out)
        self.assertNotIn("BWT: CBP wait-time report not updated", out)

    def test_cli_does_not_send_without_flag_or_password(self):
        xml = four_bridges(bm=OLD_1PM)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cbp.xml"
            path.write_text(xml, encoding="utf-8")
            state = Path(tmp) / "state.json"
            env = {
                "LATE_REPORT_ALERT_ENABLED": "true",
                "ALERT_SMTP_PASSWORD": "",
                "LATE_REPORT_ALERT_TO": "eliseocab@gmail.com",
            }
            with patch.dict(os.environ, env, clear=False), patch.object(mail.smtplib, "SMTP_SSL") as smtp:
                rc = late.main(
                    [
                        "--cbp",
                        str(path),
                        "--now",
                        "2026-12-10T14:15:00-06:00",
                        "--state",
                        str(state),
                        "--send",
                    ]
                )
            self.assertEqual(rc, 0)
            smtp.assert_not_called()
            self.assertFalse(state.exists())

    def test_blank_secret_sends_to_default_test_recipient(self):
        smtp = unittest.mock.MagicMock()
        env = {
            "LATE_REPORT_ALERT_ENABLED": "true",
            "LATE_REPORT_ALERT_TO": "",
            "ALERT_SMTP_PASSWORD": "app-password",
            "ALERT_SMTP_USER": "sender@example.com",
            "ALERT_FROM": "sender@example.com",
        }
        buf = io.StringIO()
        err = io.StringIO()
        with (
            patch.dict(os.environ, env, clear=False),
            patch.object(mail.smtplib, "SMTP_SSL") as ssl,
            patch("sys.stdout", buf),
            patch("sys.stderr", err),
        ):
            ssl.return_value.__enter__.return_value = smtp
            rc = late.send_late_report_email("BWT late report", "body")
        self.assertEqual(rc, 0)
        to_addrs = smtp.send_message.call_args.kwargs.get("to_addrs")
        self.assertEqual(to_addrs, [late.DEFAULT_TEST_RECIPIENT])
        logged = buf.getvalue() + err.getvalue()
        self.assertNotIn("@", logged)


LIVE_URL = "https://site.test/bwt-live.json"
API_URL = "https://cbp.test/bwtnew"


def api_json(date=DATE, minutes="10", **times):
    ports = {"bm": "535501", "gw": "535504", "va": "535502", "li": "535503"}
    lane = {"operational_status": "delay", "delay_minutes": minutes, "lanes_open": "1"}
    closed = {"operational_status": "Lanes Closed", "update_time": "", "delay_minutes": "", "lanes_open": ""}
    return json.dumps(
        [{"port_number": "070801", "date": date}]
        + [
            {
                "port_number": ports[key],
                "crossing_name": key,
                "date": date,
                "passenger_vehicle_lanes": {
                    "maximum_lanes": "4",
                    "standard_lanes": {**lane, "update_time": f"At {time} CST"},
                    "ready_lanes": closed,
                },
            }
            for key, time in times.items()
        ]
    )


class OtherSourcesTests(unittest.TestCase):
    """The alert means RSS, the site's merged file and CBP's JSON are all late."""

    def run_check(self, xml, live=None, api=None, now="2026-12-10T14:15:00-06:00"):
        answers = {LIVE_URL: live, API_URL: api}
        self.fetched = []

        def fake_curl(cmd, **_kwargs):
            url = cmd[-1]
            self.fetched.append(url)
            if answers[url] is None:
                raise late.subprocess.CalledProcessError(22, "curl")
            return unittest.mock.Mock(stdout=answers[url].encode("utf-8"))

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cbp.xml"
            path.write_text(xml, encoding="utf-8")
            out = Path(tmp) / "out.txt"
            args = ["--cbp", str(path), "--now", now, "--state", str(Path(tmp) / "state.json")]
            with (
                patch.dict(os.environ, {"GITHUB_OUTPUT": str(out), "LATE_REPORT_ALERT_RENEWED_ON": "2026-12-01"}),
                patch.object(late.subprocess, "run", fake_curl),
                patch("sys.stdout", io.StringIO()),
            ):
                self.assertEqual(late.main(args + ["--live-url", LIVE_URL, "--api-url", API_URL]), 0)
            return out.read_text(encoding="utf-8")

    def test_no_extra_downloads_when_rss_is_current(self):
        self.assertIn("alert=false", self.run_check(four_bridges()))
        self.assertEqual(self.fetched, [])

    def test_quiet_when_the_merged_file_is_current(self):
        live = json.dumps({"bridges": {}, "rss": four_bridges()})
        self.assertIn("alert=false", self.run_check(four_bridges(bm=OLD_1PM), live=live))
        self.assertEqual(self.fetched, [LIVE_URL])

    def test_quiet_when_only_the_json_api_is_current(self):
        # At :15 the merged file is from :00, so it alone would raise a false alarm.
        live = json.dumps({"bridges": {}, "rss": four_bridges(bm=OLD_1PM)})
        out = self.run_check(four_bridges(bm=OLD_1PM), live=live, api=api_json(bm="2:00 pm"))
        self.assertIn("alert=false", out)
        self.assertEqual(self.fetched, [LIVE_URL, API_URL])

    def test_fires_when_every_source_is_late(self):
        live = json.dumps({"bridges": {}, "rss": four_bridges(bm=OLD_1PM)})
        out = self.run_check(four_bridges(bm=OLD_1PM), live=live, api=api_json(bm="1:00 pm", gw="2:00 pm"))
        self.assertIn("alert_subject=BWT: CBP wait-time report not updated for 2:00 PM", out)
        self.assertIn("- B&M: latest report is 1:00 PM CST", out)
        self.assertIn("late_bridges=B&M\n", out)

    def test_only_the_bridge_late_everywhere_is_named(self):
        # Two sources each cover a different bridge; neither may undo the other.
        live = json.dumps({"bridges": {}, "rss": four_bridges(bm=FRESH_2PM, gw=OLD_1PM, va=OLD_1PM)})
        xml = four_bridges(bm=OLD_1PM, gw=OLD_1PM, va=OLD_1PM)
        out = self.run_check(xml, live=live, api=api_json(gw="2:00 pm", va="1:00 pm", bm="1:00 pm"))
        self.assertIn("late_bridges=Veterans\n", out)

    def test_failed_or_broken_sources_leave_the_rss_answer(self):
        for live, api in ((None, None), ("<html>", "[]"), ("{}", '{"port_number": 1}'), ("[]", "[null]")):
            with self.subTest(live=live, api=api):
                out = self.run_check(four_bridges(bm=OLD_1PM), live=live, api=api)
                self.assertIn("alert=true", out)
                self.assertEqual(self.fetched, [LIVE_URL, API_URL])

    def test_yesterdays_json_at_the_same_clock_hour_is_still_late(self):
        out = self.run_check(four_bridges(bm=OLD_1PM), api=api_json(date="12/9/2026", bm="2:00 pm"))
        self.assertIn("alert=true", out)

    def test_json_lane_without_a_wait_is_not_a_report(self):
        out = self.run_check(four_bridges(bm=OLD_1PM), api=api_json(minutes="", bm="2:00 pm"))
        self.assertIn("alert=true", out)

    def test_workflow_passes_both_sources(self):
        text = (ROOT / ".github/workflows/check-cbp-late-report.yml").read_text(encoding="utf-8")
        self.assertIn("--live-url https://brownsvillewaittimes.com/data/bwt-live.json", text)
        self.assertIn("--api-url https://bwt.cbp.gov/api/bwtnew", text)


class WorkflowGuardTests(unittest.TestCase):
    def test_old_alert_workflows_are_removed(self):
        workflows = ROOT / ".github/workflows"
        self.assertFalse((workflows / "check-data-freshness.yml").exists())
        self.assertFalse((workflows / "test-alert-email.yml").exists())
        self.assertFalse((workflows / "check-veterans-sentri.yml").exists())

    def test_late_report_workflow_has_no_schedule_and_defaults_recipient(self):
        text = (ROOT / ".github/workflows/check-cbp-late-report.yml").read_text(encoding="utf-8")
        self.assertNotIn("schedule:", text)
        self.assertIn("workflow_dispatch:", text)
        self.assertIn(late.CBP_FEED_URL, text)
        self.assertNotIn("https://bwt.cbp.gov/xml/bwt.xml", text)
        self.assertIn("LATE_REPORT_ALERT_ENABLED", text)
        # Blank LATE_REPORT_ALERT_TO still falls back in alert_recipients().
        self.assertEqual(late.alert_recipients(""), [late.DEFAULT_TEST_RECIPIENT])
        self.assertNotIn("Brownsvilleopscenter@cbp.dhs.gov", text)
        self.assertNotIn("eliseo.cabrera@cbp.dhs.gov", text)

    def test_late_report_workflow_reads_recipient_secret_not_variable(self):
        text = (ROOT / ".github/workflows/check-cbp-late-report.yml").read_text(encoding="utf-8")
        self.assertIn("LATE_REPORT_ALERT_TO: ${{ secrets.LATE_REPORT_ALERT_TO }}", text)
        self.assertNotIn("vars.LATE_REPORT_ALERT_TO", text)
        self.assertIn('print("Late-report recipients:", len(recipients))', text)
        self.assertNotIn('", ".join(recipients)', text)

    def test_late_report_cron_is_not_moved_into_bwt_updater(self):
        # Regression: the alert is merged into bwt-updater, or its own :15 cron is lost when the updater's changes.
        updater = (ROOT / "cloudflare/updater/wrangler.toml").read_text(encoding="utf-8")
        self.assertIn('\ncrons = ["0,5,10,15,20,30,45 * * * *"]\n', updater)
        self.assertNotIn("late-report", updater)
        alert = (ROOT / "cloudflare/late-report/wrangler.toml").read_text(encoding="utf-8")
        self.assertIn('\ncrons = ["15 * * * *"]\n', alert)

    def test_backup_proxy_worker_was_not_edited_for_this_alert(self):
        text = (ROOT / "worker/wrangler.toml").read_text(encoding="utf-8")
        self.assertIn('name = "brownsville-bwt"', text)
        for source in (ROOT / "worker/src").glob("*.js"):
            if source.name.endswith(".test.js"):
                continue
            self.assertNotIn("check-cbp-late-report.yml", source.read_text(encoding="utf-8"))

    def test_late_report_workflow_runs_reminders_even_when_fetch_fails(self):
        text = (ROOT / ".github/workflows/check-cbp-late-report.yml").read_text(encoding="utf-8")
        self.assertIn("LATE_REPORT_ALERT_RENEWED_ON", text)
        self.assertIn("--reminders", text)
        reminder_block = text.split("Send late-report renewal reminder", 1)[1]
        reminder_block = reminder_block.split("Save late-report send state", 1)[0]
        self.assertNotIn("steps.fetch.outputs.ok", reminder_block)
        self.assertIn("LATE_REPORT_ALERT_ENABLED", reminder_block)
        self.assertNotIn("LATE_REPORT_ALERT_TO", reminder_block)


# Default renewed-on 2026-12-29; last active day is 2027-03-29.
# 14-day reminder: 2027-03-15. 3-day reminder: 2027-03-26. Expired: 2027-03-30.
RENEWED_ON = "2026-12-29"
DAY_90_LATE = chicago(2027, 3, 29, 23, 59)
DAY_91_MIDNIGHT = chicago(2027, 3, 30, 0, 0)
DAY_91_CHECK = chicago(2027, 3, 30, 0, 15)
UTC_STILL_DAY_90 = datetime(2027, 3, 30, 4, 59, tzinfo=timezone.utc)
UTC_DAY_91 = datetime(2027, 3, 30, 5, 0, tzinfo=timezone.utc)
REMIND_14 = chicago(2027, 3, 15, 10, 15)
REMIND_14_NEXT = chicago(2027, 3, 16, 10, 15)
REMIND_3 = chicago(2027, 3, 26, 10, 15)
BEFORE_REMINDERS = chicago(2027, 3, 14, 10, 15)


def late_feed_for(now):
    local = now.astimezone(CHICAGO) if now.tzinfo else now.replace(tzinfo=CHICAGO)
    stamp_hour = (local.hour - 1) % 24
    ampm = "am" if stamp_hour < 12 else "pm"
    hour12 = stamp_hour % 12 or 12
    body = f"General Lanes: At {hour12}:00 {ampm} CST 10 min delay 1 lane(s) open"
    date = f"{local.month}/{local.day}/{local.year}"
    return four_bridges(bm=body, gw=body, va=body, li=body, date=date)


def reminder_env(**extra):
    env = {
        "LATE_REPORT_ALERT_ENABLED": "true",
        "LATE_REPORT_ALERT_RENEWED_ON": RENEWED_ON,
        "LATE_REPORT_ALERT_TO": "ops@example.com,eliseo.cabrera@cbp.dhs.gov",
        "ALERT_SMTP_PASSWORD": "app-password",
        "ALERT_SMTP_USER": "eliseocab@gmail.com",
    }
    env.update(extra)
    return env


class AlertExpiryTests(unittest.TestCase):
    def test_default_renewed_on_makes_last_active_day_2027_03_29(self):
        self.assertEqual(late.DEFAULT_ALERT_RENEWED_ON.isoformat(), "2026-12-29")
        self.assertEqual(late.last_active_day(late.DEFAULT_ALERT_RENEWED_ON).isoformat(), "2027-03-29")

    def test_active_on_day_90_around_chicago_midnight(self):
        with patch.dict(os.environ, reminder_env(), clear=False):
            self.assertFalse(late.alert_expired(DAY_90_LATE))
            self.assertFalse(late.alert_expired(UTC_STILL_DAY_90))
            self.assertEqual(late.chicago_today(UTC_STILL_DAY_90).isoformat(), "2027-03-29")

    def test_expired_on_day_91_around_chicago_midnight(self):
        with patch.dict(os.environ, reminder_env(), clear=False):
            self.assertTrue(late.alert_expired(DAY_91_MIDNIGHT))
            self.assertTrue(late.alert_expired(DAY_91_CHECK))
            self.assertTrue(late.alert_expired(UTC_DAY_91))
            self.assertEqual(late.chicago_today(UTC_DAY_91).isoformat(), "2027-03-30")

    def test_blank_malformed_and_future_dates_use_the_default(self):
        today = chicago(2026, 12, 30, 12, 0)
        for raw in ("", "   ", "12/29/2026", "2026-13-01", "2026-02-30", "not-a-date", "2026-12-31"):
            buf = io.StringIO()
            with patch.dict(os.environ, {"LATE_REPORT_ALERT_RENEWED_ON": raw}, clear=False), patch(
                "sys.stdout", buf
            ):
                renewed = late.resolve_renewed_on(now=today)
            self.assertEqual(renewed, late.DEFAULT_ALERT_RENEWED_ON, raw)
            self.assertIn("WARNING", buf.getvalue())
            self.assertIn("2026-12-29", buf.getvalue())

    def test_late_report_alert_still_builds_on_day_90(self):
        xml = late_feed_for(DAY_90_LATE)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cbp.xml"
            path.write_text(xml, encoding="utf-8")
            buf = io.StringIO()
            with patch.dict(os.environ, reminder_env(), clear=False), patch("sys.stdout", buf):
                rc = late.main(
                    [
                        "--cbp",
                        str(path),
                        "--now",
                        DAY_90_LATE.isoformat(),
                    ]
                )
            self.assertEqual(rc, 0)
            self.assertIn("BWT: CBP wait-time report not updated", buf.getvalue())
            self.assertNotIn("expired", buf.getvalue().lower())

    def test_no_late_report_email_after_expiration(self):
        xml = late_feed_for(DAY_91_CHECK)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cbp.xml"
            path.write_text(xml, encoding="utf-8")
            state = Path(tmp) / "state.json"
            buf = io.StringIO()
            with (
                patch.dict(os.environ, reminder_env(), clear=False),
                patch.object(late, "deliver", return_value=0) as deliver,
                patch("sys.stdout", buf),
            ):
                rc = late.main(
                    [
                        "--cbp",
                        str(path),
                        "--now",
                        DAY_91_CHECK.isoformat(),
                        "--state",
                        str(state),
                        "--send",
                    ]
                )
            self.assertEqual(rc, 0)
            out = buf.getvalue()
            self.assertIn("expired", out.lower())
            subjects = [call.args[0] for call in deliver.call_args_list]
            self.assertFalse(any("wait-time report not updated" in subject for subject in subjects))


class ReminderEmailTests(unittest.TestCase):
    def _run_reminders(self, now, state, env=None, deliver_rc=0):
        buf = io.StringIO()
        with (
            patch.dict(os.environ, env or reminder_env(), clear=False),
            patch.object(late, "deliver", return_value=deliver_rc) as deliver,
            patch("sys.stdout", buf),
        ):
            rc = late.main(
                [
                    "--reminders",
                    "--now",
                    now.isoformat(),
                    "--state",
                    str(state),
                    "--send",
                ]
            )
        return rc, deliver, buf.getvalue()

    def test_each_reminder_sends_once_per_renewal_period(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            rc, deliver, _out = self._run_reminders(REMIND_14, state)
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[0], "BWT: late-report alert ends 2027-03-29")
            self.assertEqual(deliver.call_args.args[2], [late.DEFAULT_TEST_RECIPIENT])

            rc, deliver, _out = self._run_reminders(REMIND_14_NEXT, state)
            self.assertEqual(rc, 0)
            deliver.assert_not_called()

            rc, deliver, _out = self._run_reminders(REMIND_3, state)
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[0], "BWT: late-report alert ends 2027-03-29")

            rc, deliver, _out = self._run_reminders(chicago(2027, 3, 27, 10, 15), state)
            self.assertEqual(rc, 0)
            deliver.assert_not_called()

            rc, deliver, out = self._run_reminders(DAY_91_CHECK, state)
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[0], "BWT: late-report alert ended 2027-03-29")
            body = deliver.call_args.args[1]
            self.assertIn("2027-03-29", body)
            self.assertIn("https://github.com/EliseoCab/brownsville-wait-times/settings/variables/actions", body)
            self.assertIn("LATE_REPORT_ALERT_RENEWED_ON", body)
            self.assertIn("2027-03-30", body)
            self.assertIn("do nothing", body.lower())

            rc, deliver, _out = self._run_reminders(chicago(2027, 3, 31, 10, 15), state)
            self.assertEqual(rc, 0)
            deliver.assert_not_called()

    def test_missed_run_sends_only_the_latest_due_reminder(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            rc, deliver, _out = self._run_reminders(REMIND_3, state)
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[0], "BWT: late-report alert ends 2027-03-29")
            recorded = json.loads(state.read_text(encoding="utf-8"))
            self.assertEqual(recorded["reminders"]["sent"], ["3d"])
            self.assertNotIn("14d", recorded["reminders"]["sent"])

            rc, deliver, _out = self._run_reminders(DAY_91_CHECK, state)
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[0], "BWT: late-report alert ended 2027-03-29")
            recorded = json.loads(state.read_text(encoding="utf-8"))
            self.assertIn("expired", recorded["reminders"]["sent"])
            self.assertNotIn("14d", recorded["reminders"]["sent"])

    def test_renewing_resets_reminders_for_the_new_period(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            rc, deliver, _out = self._run_reminders(REMIND_14, state)
            self.assertEqual(deliver.call_count, 1)

            renewed_env = reminder_env(LATE_REPORT_ALERT_RENEWED_ON="2027-03-15")
            # New last active day is 2027-06-13; 14 days before is 2027-05-30.
            rc, deliver, _out = self._run_reminders(
                chicago(2027, 5, 30, 10, 15), state, env=renewed_env
            )
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[0], "BWT: late-report alert ends 2027-06-13")
            recorded = json.loads(state.read_text(encoding="utf-8"))
            self.assertEqual(recorded["reminders"]["renewed_on"], "2027-03-15")
            self.assertEqual(recorded["reminders"]["sent"], ["14d"])

    def test_failed_send_or_missing_password_is_not_recorded(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            rc, deliver, _out = self._run_reminders(REMIND_14, state, deliver_rc=1)
            self.assertEqual(rc, 1)
            self.assertEqual(deliver.call_count, 1)
            self.assertFalse(state.exists() and "14d" in state.read_text(encoding="utf-8"))

            missing = reminder_env(ALERT_SMTP_PASSWORD="")
            rc, deliver, _out = self._run_reminders(REMIND_14, state, env=missing)
            self.assertEqual(rc, 0)
            deliver.assert_not_called()
            if state.exists():
                self.assertNotIn("14d", state.read_text(encoding="utf-8"))

            rc, deliver, _out = self._run_reminders(REMIND_14, state)
            self.assertEqual(rc, 0)
            self.assertEqual(deliver.call_count, 1)
            recorded = json.loads(state.read_text(encoding="utf-8"))
            self.assertEqual(recorded["reminders"]["sent"], ["14d"])

    def test_reminders_go_only_to_default_test_recipient(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            rc, deliver, _out = self._run_reminders(REMIND_14, state)
            self.assertEqual(rc, 0)
            recipients = deliver.call_args.args[2]
            self.assertEqual(recipients, ["eliseocab@gmail.com"])
            self.assertNotIn("ops@example.com", recipients)
            self.assertNotIn("eliseo.cabrera@cbp.dhs.gov", recipients)
            kwargs = deliver.call_args.kwargs
            self.assertEqual(kwargs.get("bcc_list", []), [])

    def test_reminders_still_run_when_cbp_fetch_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "missing.xml")
            state = Path(tmp) / "state.json"
            buf = io.StringIO()
            with (
                patch.dict(os.environ, reminder_env(), clear=False),
                patch.object(late, "deliver", return_value=0) as deliver,
                patch("sys.stdout", buf),
            ):
                fetch_rc = late.main(
                    ["--cbp", missing, "--now", REMIND_14.isoformat(), "--state", str(state)]
                )
                reminder_rc = late.main(
                    [
                        "--reminders",
                        "--now",
                        REMIND_14.isoformat(),
                        "--state",
                        str(state),
                        "--send",
                    ]
                )
            self.assertEqual(fetch_rc, 0)
            self.assertEqual(reminder_rc, 0)
            self.assertIn("no late-report email", buf.getvalue())
            self.assertEqual(deliver.call_count, 1)
            self.assertEqual(deliver.call_args.args[2], [late.DEFAULT_TEST_RECIPIENT])

    def test_reminders_run_when_no_report_is_late(self):
        xml = four_bridges()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cbp.xml"
            path.write_text(xml, encoding="utf-8")
            state = Path(tmp) / "state.json"
            buf = io.StringIO()
            with (
                patch.dict(os.environ, reminder_env(), clear=False),
                patch.object(late, "deliver", return_value=0) as deliver,
                patch("sys.stdout", buf),
            ):
                current_rc = late.main(
                    [
                        "--cbp",
                        str(path),
                        "--now",
                        AT_215.isoformat(),
                        "--state",
                        str(state),
                    ]
                )
                reminder_rc = late.main(
                    [
                        "--reminders",
                        "--now",
                        REMIND_14.isoformat(),
                        "--state",
                        str(state),
                        "--send",
                    ]
                )
            self.assertEqual(current_rc, 0)
            self.assertEqual(reminder_rc, 0)
            self.assertIn("OK: CBP raw report is current", buf.getvalue())
            self.assertEqual(deliver.call_count, 1)

    def test_reminders_send_nothing_when_alert_flag_is_off(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            env = reminder_env(LATE_REPORT_ALERT_ENABLED="false")
            rc, deliver, _out = self._run_reminders(REMIND_14, state, env=env)
            self.assertEqual(rc, 0)
            deliver.assert_not_called()
            self.assertFalse(state.exists())

    def test_no_reminder_before_the_14_day_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            rc, deliver, _out = self._run_reminders(BEFORE_REMINDERS, state)
            self.assertEqual(rc, 0)
            deliver.assert_not_called()


class ReminderStateTests(unittest.TestCase):
    def test_old_state_file_still_loads(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            path.write_text('{"sent":["bm:2026-12-10T14"]}\n', encoding="utf-8")
            state = late.load_state(path)
            self.assertEqual(state["sent"], ["bm:2026-12-10T14"])
            self.assertEqual(state["reminders"]["sent"], [])

    def test_recording_a_late_report_keeps_the_reminder_records(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            path.write_text(
                json.dumps(
                    {
                        "sent": ["bm:2026-12-10T14"],
                        "reminders": {"renewed_on": RENEWED_ON, "sent": ["14d"]},
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            late.record_sent(path, ["gateway:2026-12-10T14"])
            state = late.load_state(path)
            self.assertEqual(state["sent"], ["bm:2026-12-10T14", "gateway:2026-12-10T14"])
            self.assertEqual(state["reminders"]["renewed_on"], RENEWED_ON)
            self.assertEqual(state["reminders"]["sent"], ["14d"])

    def test_recording_a_reminder_keeps_the_late_report_list(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            path.write_text('{"sent":["bm:2026-12-10T14"]}\n', encoding="utf-8")
            late.record_reminder_sent(path, RENEWED_ON, "14d")
            state = late.load_state(path)
            self.assertEqual(state["sent"], ["bm:2026-12-10T14"])
            self.assertEqual(state["reminders"]["sent"], ["14d"])


class AuditTrailTests(unittest.TestCase):
    """Every run records what each source, especially CBP's JSON API, returned."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def run_audit(self, xml=None, api=None, live="fixture", extra=None, missing=False):
        old = four_bridges(bm=OLD_1PM, gw=OLD_1PM, va=OLD_1PM, li=FRESH_2PM)
        xml = old if xml is None else xml
        if live == "fixture":
            live = json.dumps({"bridges": {}, "rss": xml})
        answers = {
            late.DEFAULT_LIVE_URL: live,
            late.DEFAULT_API_URL: api if api is not None else api_json(bm="1:00 pm"),
        }
        self.calls = []

        def fake_curl(cmd, **_kwargs):
            self.calls.append(cmd)
            answer = answers[cmd[-1]]
            if isinstance(answer, Exception):
                raise answer
            return unittest.mock.Mock(stdout=answer.encode("utf-8"))

        path = self.root / "cbp.xml"
        if not missing:
            path.write_text(xml, encoding="utf-8")
        else:
            path.unlink(missing_ok=True)
        log = io.StringIO()
        ticks = iter(
            [
                datetime(2026, 12, 30, 20, 15, 3, tzinfo=timezone.utc),
                datetime(2026, 12, 30, 20, 15, 4, tzinfo=timezone.utc),
            ]
        )
        env = {
            "GITHUB_OUTPUT": "",
            "LATE_REPORT_ALERT_RENEWED_ON": "2026-12-29",
            "LATE_REPORT_ALERT_ENABLED": "true",
            "ALERT_SMTP_PASSWORD": "fixture-smtp-secret",
            "LATE_REPORT_ALERT_TO": "first@example.com,second@example.com",
        }
        captured = []
        original = late.format_late_report_alert

        def capture(report):
            captured.append(report)
            return original(report)

        with (
            patch.dict(os.environ, env),
            patch.object(late.subprocess, "run", side_effect=fake_curl),
            patch("socket.socket", side_effect=AssertionError("network is blocked in tests")),
            patch.object(late, "audit_now", side_effect=lambda: next(ticks)),
            patch.object(late, "format_late_report_alert", side_effect=capture),
            patch.object(late, "deliver", return_value=0) as deliver,
            patch("sys.stdout", log),
        ):
            rc = late.main(
                [
                    "--cbp", str(path),
                    "--now", "2026-12-30T14:15:00-06:00",
                    "--state", str(self.root / "state.json"),
                    "--live-url", late.DEFAULT_LIVE_URL,
                    "--api-url", late.DEFAULT_API_URL,
                    "--rss-fetched-at", "2026-12-30T20:15:01+0000",
                    "--rss-outcome", "ok" if not missing else "HTTP error 503",
                ] + (extra or [])
            )
            self.deliveries = list(deliver.call_args_list)
        self.assertEqual(rc, 0)
        self.log = log.getvalue()
        self.report = captured[0] if captured else None
        return original(self.report) if self.report else ("", "")

    def test_audit_lists_api_outcome_and_each_bridges_newest_stamp(self):
        # Regression: an alert gave no record of what CBP's API returned for each bridge.
        ports = json.loads(api_json(date="12/30/2026", bm="1:00 pm", va="1:00 pm", gw="2:00 pm"))
        bm = ports[1]
        bm["pedestrian_lanes"] = {
            "standard_lanes": {"delay_minutes": "0", "update_time": "At 1:05 pm CST"},
            "ready_lanes": {"delay_minutes": "", "update_time": "At 2:00 pm CST"},
        }
        xml = four_bridges(bm=OLD_1PM, gw=OLD_1PM, va=OLD_1PM, li=OLD_1PM, date="12/30/2026")
        _subject, body = self.run_audit(xml=xml, api=json.dumps(ports))
        self.assertIn("\n\nCBP API audit trail\n- RSS:", body)
        lines = body.split("CBP API audit trail\n", 1)[1].splitlines()
        self.assertEqual(len(lines), 7)
        self.assertEqual(
            lines[:3],
            [
                "- RSS: fetched 2026-12-30 2:15:01 PM CST | ok",
                "- bwt-live.json: fetched 2026-12-30 2:15:03 PM CST | ok",
                "- CBP API: fetched 2026-12-30 2:15:04 PM CST | ok",
            ],
        )
        self.assertEqual(
            lines[3],
            "- 535501 B&M: date=12/30/2026; update_time=[passenger standard=At 1:00 pm CST, "
            "pedestrian standard=At 1:05 pm CST]; newest=2026-12-30 1:05:00 PM CST; "
            "API current for 2026-12-30 2:00 PM CST: no",
        )
        self.assertIn("- 535502 Veterans International:", lines[4])
        self.assertIn("newest=2026-12-30 1:00:00 PM CST", lines[4])
        self.assertEqual(
            lines[5],
            "- 535503 Los Indios: not in API response; newest none; API current for 2026-12-30 2:00 PM CST: no",
        )
        self.assertIn("- 535504 Gateway:", lines[6])
        self.assertTrue(lines[6].endswith("newest=2026-12-30 2:00:00 PM CST; API current for 2026-12-30 2:00 PM CST: yes"))
        self.assertIn("CBP API audit trail\n" + "\n".join(lines) + "\n", self.log)

    def test_audit_email_and_log_contain_no_links(self):
        # Regression: the late-report email and workflow log showed URLs in the audit trail.
        ports = json.loads(api_json(date="12/30/2026", bm="1:00 pm"))
        bm = next(port for port in ports if port["port_number"] == "535501")
        bm["passenger_vehicle_lanes"]["standard_lanes"]["update_time"] = (
            "At 1:00 pm CST https://example.test/lane,1,2"
        )
        bm["passenger_vehicle_lanes"]["ready_lanes"] = {
            "delay_minutes": "5", "update_time": "HTTPS://example.test/ready www.example.test/wait"
        }
        xml = four_bridges(bm=OLD_1PM, date="12/30/2026")
        for missing in (False, True):
            with self.subTest(missing=missing):
                _subject, body = self.run_audit(
                    xml=xml,
                    api=json.dumps(ports),
                    missing=missing,
                    extra=["--rss-outcome", "ok https://example.test/outcome"],
                )
                log_lines = self.log.splitlines()
                start = log_lines.index("CBP API audit trail")
                audit = "\n".join(log_lines[start:start + (4 if missing else 8)])
                audits = [audit]
                if not missing:
                    audits.append("CBP API audit trail\n" + body.split("CBP API audit trail\n", 1)[1])
                for text in audits:
                    self.assertNotIn("http", text.lower())
                    self.assertNotIn("example.test", text)
                    self.assertIn("- RSS: fetched 2026-12-30 2:15:01 PM CST | ok", text)
                if not missing:
                    self.assertIn("passenger standard=At 1:00 pm CST", audits[0])
                    self.assertIn("- CBP API: fetched 2026-12-30 2:15:04 PM CST | ok", body)

    def test_api_failure_is_recorded_once_and_alert_still_sends(self):
        # Regression: a failed API call either lost its error details or stopped the late alert.
        cases = [
            (
                late.subprocess.CalledProcessError(
                    22, "curl", stderr=b"curl: (22) The requested URL returned error: 503 fixture-private-detail"
                ),
                "HTTP error 503",
            ),
            (late.subprocess.CalledProcessError(28, "curl"), "timeout"),
            ("<html>bad response</html>", "parse error (JSONDecodeError)"),
        ]
        xml = four_bridges(bm=OLD_1PM, date="12/30/2026")
        for error, outcome in cases:
            with self.subTest(outcome=outcome):
                (self.root / "state.json").unlink(missing_ok=True)
                subject, body = self.run_audit(xml=xml, api=error, extra=["--send"])
                self.assertEqual(subject, "BWT: CBP wait-time report not updated for 2:00 PM")
                self.assertIn(
                    f"- CBP API: fetched 2026-12-30 2:15:04 PM CST | {outcome}\n",
                    body,
                )
                api_calls = [cmd for cmd in self.calls if cmd[-1] == late.DEFAULT_API_URL]
                self.assertEqual(api_calls, [["curl", "-fsSL", "--max-time", "30", late.DEFAULT_API_URL]])
                self.assertEqual(len(self.deliveries), 1)
                self.assertIn(outcome, self.log)
                for private in ("fixture-private-detail", "fixture-smtp-secret", "first@example.com", "second@example.com"):
                    self.assertNotIn(private, body)
                    self.assertNotIn(private, self.log)

    def test_audit_does_not_change_email_subject_or_recipients(self):
        # Regression: adding the audit trail changed the alert subject or who received it.
        xml = four_bridges(bm=OLD_1PM, date="12/30/2026")
        subject, body = self.run_audit(
            xml=xml, api=api_json(date="12/30/2026", bm="1:00 pm"), extra=["--send"]
        )
        self.assertEqual(subject, "BWT: CBP wait-time report not updated for 2:00 PM")
        self.assertTrue(body.startswith("Checked at 2:15 PM CST.\n\nCBP's raw wait-time report has not posted"))
        self.assertEqual(len(self.deliveries), 1)
        call = self.deliveries[0]
        self.assertEqual(call.args, (subject, body, ["first@example.com", "second@example.com"]))
        self.assertEqual(call.kwargs, {"bcc_list": []})

    def test_runs_without_email_log_why_api_was_not_fetched(self):
        # Regression: a current RSS feed left no Actions log entry explaining that the API was skipped.
        self.run_audit(xml=four_bridges(date="12/30/2026"))
        self.assertEqual(self.calls, [])
        self.assertIn(
            "- CBP API: fetched - | not fetched because not needed",
            self.log,
        )
        self.run_audit(xml=four_bridges(bm=OLD_1PM, date="12/30/2026"), live=json.dumps({"rss": four_bridges(date="12/30/2026")}))
        self.assertEqual([cmd[-1] for cmd in self.calls], [late.DEFAULT_LIVE_URL])
        self.assertIn("- CBP API: fetched - | not fetched because not needed", self.log)

        self.run_audit(missing=True)
        self.assertEqual(self.calls, [])
        self.assertIn("- RSS: fetched 2026-12-30 2:15:01 PM CST | HTTP error 503", self.log)
        self.assertIn("not fetched because RSS unavailable", self.log)

    def test_audit_marks_closed_bridges_and_distinguishes_lagging_api(self):
        # Regression: "current: no" did not say whether the bridge itself was closed
        # or only CBP's API was behind an otherwise current report.
        def at(clock):
            return f"General Lanes: At {clock} CST 10 min delay 1 lane(s) open"

        date = "1/2/2027"
        xml = feed(
            item(BM, "24 hrs/day", date, at("1:00 am")),
            item(GW, "24 hrs/day", date, at("2:00 am")),
            item(VA, "6 am-Midnight", date, at("11:00 pm")),
            item(LI, "6 am-Midnight", date, at("11:00 pm")),
        )
        api = api_json(date=date, bm="1:00 am", gw="1:00 am", va="1:00 am", li="1:00 am")
        subject, body = self.run_audit(xml=xml, api=api, extra=["--now", "2027-01-02T02:15:00-06:00"])
        lines = {
            line.split()[1]: line
            for line in body.split("CBP API audit trail\n", 1)[1].splitlines()
            if line.startswith("- 535")
        }
        expected = "API current for 2027-01-02 2:00 AM CST: no"
        self.assertEqual(set(lines), set(late.API_PORTS))
        self.assertIn("passenger standard=At 1:00 am CST", lines["535504"])
        self.assertTrue(lines["535501"].endswith(expected))
        self.assertTrue(lines["535504"].endswith(expected))
        for port in ("535501", "535504"):
            self.assertNotIn("(bridge closed)", lines[port])
        for port in ("535502", "535503"):
            self.assertTrue(lines[port].endswith(expected + " (bridge closed)"))
        self.assertEqual(body.count("(bridge closed)"), 2)
        self.assertEqual([b.name for b in self.report.late], ["B&M"])
        self.assertEqual([b.name for b in self.report.current], ["Gateway"])
        self.assertEqual(subject, "BWT: CBP wait-time report not updated for 2:00 AM")
        self.assertEqual([cmd[-1] for cmd in self.calls], [late.DEFAULT_LIVE_URL, late.DEFAULT_API_URL])
        self.assertIn("CBP API audit trail\n" + body.split("CBP API audit trail\n", 1)[1], self.log)

        # Closed bridges, including the post-close grace period, are labeled even when absent from the API.
        _subject, missing = self.run_audit(
            xml=xml, api=api_json(date=date, bm="1:00 am"), extra=["--now", "2027-01-02T02:15:00-06:00"]
        )
        self.assertIn(
            "- 535502 Veterans International: not in API response; newest none; " + expected + " (bridge closed)\n",
            missing,
        )
        grace_xml = feed(
            item(BM, "24 hrs/day", "1/1/2027", at("11:00 pm")),
            item(GW, "24 hrs/day", "1/1/2027", at("11:00 pm")),
            item(VA, "6 am-Midnight", "1/1/2027", at("11:00 pm")),
            item(LI, "6 am-Midnight", "1/1/2027", at("11:00 pm")),
        )
        _subject, grace = self.run_audit(
            xml=grace_xml,
            api=api_json(date="1/1/2027", bm="11:00 pm", va="11:00 pm", li="11:00 pm", gw="11:00 pm"),
            extra=["--now", "2027-01-02T00:15:00-06:00"],
        )
        self.assertEqual(
            [b.status for b in self.report.bridges if b.bridge_id in ("veterans", "los_indios")],
            ["grace", "grace"],
        )
        self.assertEqual(grace.split("CBP API audit trail\n", 1)[1].count("(bridge closed)"), 2)


    def test_workflow_records_rss_fetch_time_and_failure(self):
        # Regression: RSS is downloaded by the workflow, so its actual time and error must reach the audit.
        import subprocess
        import textwrap

        workflow = (ROOT / ".github/workflows/check-cbp-late-report.yml").read_text(encoding="utf-8")
        block = workflow.split("      - name: Fetch CBP raw Brownsville RSS\n", 1)[1]
        block = block.split("      - name: Evaluate CBP report freshness\n", 1)[0]
        script = textwrap.dedent(block.split("        run: |\n", 1)[1]).replace("/tmp/cbp.xml", str(self.root / "rss.xml"))
        fake = r'''curl() {
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-o" ]; then out="$2"; shift; fi
    shift
  done
  printf '<rss><item>fixture</item></rss>' > "$out"
  printf '%s' "$FAKE_HTTP"
  return "$FAKE_RC"
}
date() { printf '2026-12-30T14:15:01-0600\n'; }
'''
        for rc, http, ok, outcome in (
            ("0", "200", "true", "ok"),
            ("22", "503", "false", "HTTP error 503"),
            ("28", "000", "false", "timeout"),
        ):
            with self.subTest(outcome=outcome):
                output = self.root / "github-output"
                output.write_text("", encoding="utf-8")
                env = dict(os.environ, GITHUB_OUTPUT=str(output), CBP_URL=late.CBP_FEED_URL, FAKE_RC=rc, FAKE_HTTP=http)
                subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", fake + script], env=env, check=True, capture_output=True)
                self.assertEqual(
                    output.read_text(encoding="utf-8").splitlines(),
                    [f"ok={ok}", "fetched_at=2026-12-30T14:15:01-0600", f"outcome={outcome}"],
                )
        self.assertIn('--rss-fetched-at "$RSS_FETCHED_AT"', workflow)
        self.assertIn("Log audit trail for failed RSS fetch", workflow)


class EarlyStampTests(unittest.TestCase):
    """CBP sometimes stamps a report with the next hour before that hour begins."""

    def assert_all_sources(self, now, stamp, expected):
        def body(dt):
            return f"Ready Lanes: At {dt.strftime('%I:%M %p').lstrip('0').lower()} {dt.tzname()} 10 min delay 1 lane(s) open"

        def date_of(dt):
            return dt.strftime("%m/%d/%Y")

        def report(gateway):
            bm = body(now)
            return feed(
                item(BM, "24 hrs/day", date_of(now), bm),
                item(GW, "24 hrs/day", date_of(gateway), body(gateway)),
            )

        previous = now - timedelta(hours=1)
        for source in ("rss", "live", "api"):
            with self.subTest(source=source):
                stale = report(previous)
                xml = report(stamp) if source == "rss" else stale
                live = report(stamp) if source == "live" else stale
                api = [p for p in json.loads(api_json(date=date_of(stamp), gw=stamp.strftime("%I:%M %p").lstrip("0").lower())) if p["port_number"] == "535504"]
                answers = {
                    LIVE_URL: json.dumps({"bridges": {}, "rss": live}),
                    API_URL: json.dumps(api) if source == "api" else "[]",
                }

                def fake_curl(cmd, **_kwargs):
                    return unittest.mock.Mock(stdout=answers[cmd[-1]].encode("utf-8"))

                log = io.StringIO()
                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "cbp.xml"
                    path.write_text(xml, encoding="utf-8")
                    with (
                        patch.dict(os.environ, {"GITHUB_OUTPUT": "", "LATE_REPORT_ALERT_RENEWED_ON": "2027-01-01"}),
                        patch.object(late.subprocess, "run", fake_curl),
                        patch("socket.socket", side_effect=AssertionError("network is blocked in tests")),
                        patch.object(late, "deliver", side_effect=AssertionError("email is blocked in tests")),
                        patch("sys.stdout", log),
                    ):
                        rc = late.main([
                            "--cbp", str(path), "--now", now.isoformat(),
                            "--state", str(Path(tmp) / "state.json"),
                            "--live-url", LIVE_URL, "--api-url", API_URL,
                        ])
                self.assertEqual(rc, 0, log.getvalue())
                status = "current" if expected else "late"
                self.assertIn(f"\nGateway: {status} (", "\n" + log.getvalue())
                if source == "api":
                    lines = [line for line in log.getvalue().splitlines() if line.startswith("- 535504 Gateway:")]
                    self.assertTrue(lines, log.getvalue())
                    hour = f"{now.date().isoformat()} {late.clock_ampm_tz(late.expected_hour(now))}"
                    for line in lines:
                        self.assertTrue(line.endswith(f"API current for {hour}: {'yes' if expected else 'no'}"), line)

    def test_next_hour_stamp_does_not_trigger_false_late_alert(self):
        # Regression: on Jan 2, 2027 at 8:15 AM, Gateway's early 9:00 AM stamp caused a false late alert.
        self.assert_all_sources(chicago(2027, 1, 2, 8, 15), chicago(2027, 1, 2, 9, 0), True)

    def test_next_hour_stamp_across_midnight_is_current(self):
        # Regression: accepting next-hour stamps must include midnight on the next day and year.
        self.assert_all_sources(chicago(2026, 12, 31, 23, 15), chicago(2027, 1, 1, 0, 0), True)

    def test_stamp_two_hours_ahead_is_still_late(self):
        # Regression: accepting a stamp two or more hours ahead would hide a missing current report.
        self.assert_all_sources(chicago(2027, 1, 2, 8, 15), chicago(2027, 1, 2, 10, 0), False)

    def test_current_hour_and_other_dates_keep_existing_behavior(self):
        # Regression: widening the window must not reject this hour or accept an earlier or unrelated date.
        cases = [
            ("current hour", chicago(2027, 1, 2, 8, 15), chicago(2027, 1, 2, 8, 0), True),
            ("previous hour", chicago(2027, 1, 2, 8, 15), chicago(2027, 1, 2, 7, 0), False),
            ("same hour next day", chicago(2027, 1, 2, 8, 15), chicago(2027, 1, 3, 8, 0), False),
            ("next hour wrong day", chicago(2026, 12, 31, 23, 15), chicago(2027, 1, 2, 0, 0), False),
            ("midnight earlier that day", chicago(2026, 12, 31, 23, 15), chicago(2026, 12, 31, 0, 0), False),
        ]
        for name, now, stamp, expected in cases:
            with self.subTest(name=name):
                self.assert_all_sources(now, stamp, expected)


if __name__ == "__main__":
    unittest.main()
