#!/usr/bin/env python3
"""Tests for the late CBP wait-time report alert.

Each test names the regression it catches. Times are explicit; nothing
here depends on the wall clock or the network.
"""

from __future__ import annotations

import io
import os
import sys
import tempfile
import unittest
from datetime import datetime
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
        self.assertIn("eliseocab@gmail.com", text)
        self.assertNotIn("Brownsvilleopscenter@cbp.dhs.gov", text)
        self.assertNotIn("eliseo.cabrera@cbp.dhs.gov", text)

    def test_bwt_updater_schedule_file_was_not_given_a_15_minute_cron(self):
        text = (ROOT / "cloudflare/updater/wrangler.toml").read_text(encoding="utf-8")
        self.assertNotIn("15 * * * *", text)

    def test_backup_proxy_worker_was_not_edited_for_this_alert(self):
        text = (ROOT / "worker/wrangler.toml").read_text(encoding="utf-8")
        self.assertIn('name = "brownsville-bwt"', text)
        kick = (ROOT / "worker/src/lag-kick.js").read_text(encoding="utf-8")
        self.assertIn("check-data-freshness.yml", kick)
        self.assertNotIn("check-cbp-late-report.yml", kick)


if __name__ == "__main__":
    unittest.main()
