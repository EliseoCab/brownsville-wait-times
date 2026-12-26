#!/usr/bin/env python3
"""Alert when CBP's raw Brownsville wait-time report is late.

Reads the same filtered RSS feed the website uses:
  https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43

Freshness comes from each bridge item's `At H:MM am/pm CST` stamp.
RSS pubDate and the site KV last-fetch time are ignored.

At :15 America/Chicago, an open bridge should show the current hour's
stamp. A bridge is late if it still shows the previous hour, shows
Update Pending, or has no stamp. Closed bridges, plus a short post-close
grace, are skipped because their last stamp stays frozen.

This checker never looks at the site mirror. A lagging website is not a
late CBP report. Fetch failures are logged by the caller and must not be
emailed as a late report. There is no recovery notice.

Usage:
  python3 scripts/late_cbp_report.py --cbp /tmp/cbp.xml [--now ISO] \\
      [--state PATH] [--record-sent]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from bwt_rss import (
    BRIDGES,
    CHICAGO,
    HoursWindow,
    empty_item,
    hours_status,
    parse_bridge_items,
    parse_hours,
    read,
    write_out,
)
from send_alert_email import deliver

CBP_FEED_URL = "https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43"
POST_CLOSE_GRACE_MIN = 45
DEFAULT_TEST_RECIPIENT = "eliseocab@gmail.com"
BLOCKED_CBP_RECIPIENTS = {
    "eliseo.cabrera@cbp.dhs.gov",
    "brownsvilleopscenter@cbp.dhs.gov",
}
DEFAULT_STATE_PATH = ".late-cbp-report-state.json"


@dataclass
class BridgeLateCheck:
    bridge_id: str
    name: str
    hours_text: str
    status: str
    skipped: bool
    skip_reason: str
    pending: bool
    stamp: datetime | None
    late: bool
    current: bool
    latest_label: str


@dataclass
class LateReport:
    now: datetime
    expected_hour: datetime
    bridges: list[BridgeLateCheck] = field(default_factory=list)

    @property
    def late(self) -> list[BridgeLateCheck]:
        return [b for b in self.bridges if b.late]

    @property
    def current(self) -> list[BridgeLateCheck]:
        return [b for b in self.bridges if b.current]


def chicago_now(now: datetime | None) -> datetime:
    if now is None:
        now = datetime.now(CHICAGO)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=CHICAGO)
    else:
        now = now.astimezone(CHICAGO)
    return now


def expected_hour(now: datetime) -> datetime:
    local = chicago_now(now)
    return local.replace(minute=0, second=0, microsecond=0)


def clock_ampm(dt: datetime) -> str:
    local = chicago_now(dt)
    hour12 = local.hour % 12 or 12
    ampm = "AM" if local.hour < 12 else "PM"
    return f"{hour12}:{local.minute:02d} {ampm}"


def clock_ampm_tz(dt: datetime) -> str:
    local = chicago_now(dt)
    tz = local.tzname() or "CT"
    return f"{clock_ampm(local)} {tz}"


def stamp_is_current_hour(stamp: datetime | None, now: datetime) -> bool:
    if stamp is None:
        return False
    local_stamp = chicago_now(stamp)
    local_now = chicago_now(now)
    return local_stamp.date() == local_now.date() and local_stamp.hour == local_now.hour


def latest_label(pending: bool, stamp: datetime | None) -> str:
    if pending:
        return "Update Pending"
    if stamp is None:
        return "no stamp"
    return clock_ampm_tz(stamp)


def missed_hour_key(bridge_id: str, now: datetime) -> str:
    hour = expected_hour(now)
    return f"{bridge_id}:{hour.strftime('%Y-%m-%dT%H')}"


def alert_enabled(raw: str | None = None) -> bool:
    value = raw if raw is not None else os.environ.get("LATE_REPORT_ALERT_ENABLED")
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def alert_recipients(raw: str | None = None) -> list[str]:
    """Testing recipient defaults to Eliseo's Gmail. CBP addresses are dropped."""
    text = raw if raw is not None else os.environ.get("LATE_REPORT_ALERT_TO")
    if text is None or not str(text).strip():
        text = DEFAULT_TEST_RECIPIENT
    out: list[str] = []
    seen: set[str] = set()
    for part in str(text).split(","):
        addr = part.strip()
        if not addr:
            continue
        key = addr.lower()
        if key in BLOCKED_CBP_RECIPIENTS or key in seen:
            continue
        seen.add(key)
        out.append(addr)
    return out or [DEFAULT_TEST_RECIPIENT]


def load_state(path: str | Path | None) -> dict:
    if not path:
        return {"sent": []}
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {"sent": []}
    sent = data.get("sent") if isinstance(data, dict) else None
    if not isinstance(sent, list):
        return {"sent": []}
    return {"sent": [str(x) for x in sent]}


def save_state(path: str | Path, state: dict) -> None:
    Path(path).write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def record_sent(path: str | Path, keys: list[str]) -> dict:
    state = load_state(path)
    sent = list(state.get("sent") or [])
    have = set(sent)
    for key in keys:
        if key not in have:
            sent.append(key)
            have.add(key)
    # Keep a short history so the file cannot grow without bound.
    state = {"sent": sent[-200:]}
    save_state(path, state)
    return state


def evaluate_late_report(
    xml: str,
    now: datetime | None = None,
    grace_min: int = POST_CLOSE_GRACE_MIN,
    already_sent: list[str] | None = None,
) -> LateReport:
    now = chicago_now(now)
    items = parse_bridge_items(xml or "", now)
    sent = set(already_sent or [])
    report = LateReport(now=now, expected_hour=expected_hour(now))

    for spec in BRIDGES:
        item = items.get(spec["id"]) or empty_item(spec)
        hours_text = item.hours_text or spec["default_hours"]
        window = parse_hours(hours_text) or parse_hours(spec["default_hours"])
        if window is None:
            window = HoursWindow(always=True)
        status = hours_status(window, now, grace_min)
        pending = bool(item.pending_only)
        stamp = item.newest
        check = BridgeLateCheck(
            bridge_id=spec["id"],
            name=spec["short"],
            hours_text=hours_text,
            status=status,
            skipped=False,
            skip_reason="",
            pending=pending,
            stamp=stamp,
            late=False,
            current=False,
            latest_label=latest_label(pending, stamp),
        )
        if status in ("closed", "grace"):
            check.skipped = True
            check.skip_reason = (
                "post-close grace" if status == "grace" else "outside operating hours"
            )
            report.bridges.append(check)
            continue

        current = (not pending) and stamp_is_current_hour(stamp, now)
        late = (not current) and missed_hour_key(spec["id"], now) not in sent
        # Already notified for this missed hour: still late in the feed, but
        # do not include the bridge in another notice.
        if (not current) and missed_hour_key(spec["id"], now) in sent:
            check.skipped = True
            check.skip_reason = "already notified for this missed hour"
            report.bridges.append(check)
            continue

        check.current = current
        check.late = late
        report.bridges.append(check)
    return report


def format_late_report_alert(report: LateReport) -> tuple[str, str]:
    late = report.late
    if not late:
        return "", ""
    expected = clock_ampm(report.expected_hour)
    checked = clock_ampm_tz(report.now)
    subject = f"BWT: CBP wait-time report not updated for {expected}"
    lines = [
        f"Checked at {checked}.",
        "",
        f"CBP's raw wait-time report has not posted the {expected} update for these bridges:",
        "",
    ]
    for bridge in late:
        if bridge.pending:
            lines.append(f"- {bridge.name}: Update Pending")
        elif bridge.stamp is None:
            lines.append(f"- {bridge.name}: no stamp")
        else:
            lines.append(f"- {bridge.name}: latest report is {clock_ampm_tz(bridge.stamp)}")
    current = report.current
    if current:
        lines.extend(["", "These bridges are current:", ""])
        for bridge in current:
            stamp = clock_ampm_tz(bridge.stamp) if bridge.stamp else clock_ampm_tz(report.expected_hour)
            lines.append(f"- {bridge.name}: {stamp}")
    return subject, "\n".join(lines) + "\n"


def pending_keys(report: LateReport) -> list[str]:
    return [missed_hour_key(b.bridge_id, report.now) for b in report.late]


def send_late_report_email(subject: str, body: str, recipients: list[str] | None = None) -> int:
    to_list = recipients if recipients is not None else alert_recipients()
    if not subject or not body:
        print("No late-report subject/body; skip send.")
        return 0
    if not alert_enabled():
        print("LATE_REPORT_ALERT_ENABLED is off; skip send.")
        return 0
    return deliver(subject, body, to_list, bcc_list=[])


def parse_now(raw: str) -> datetime | None:
    if not raw:
        return None
    now = datetime.fromisoformat(raw)
    if now.tzinfo is None:
        now = now.replace(tzinfo=CHICAGO)
    return now


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cbp", default="", help="Path to the raw CBP Brownsville RSS XML.")
    parser.add_argument("--now", default="", help="ISO datetime override for tests.")
    parser.add_argument("--state", default=os.environ.get("LATE_REPORT_STATE_PATH") or DEFAULT_STATE_PATH)
    parser.add_argument("--grace", type=int, default=POST_CLOSE_GRACE_MIN)
    parser.add_argument(
        "--record-sent",
        action="store_true",
        help="Record the last evaluated late keys as already notified.",
    )
    parser.add_argument(
        "--keys",
        default="",
        help="Comma-separated missed-hour keys to record with --record-sent.",
    )
    parser.add_argument(
        "--send",
        action="store_true",
        help="Send email when the report is late and the feature flag is on.",
    )
    args = parser.parse_args(argv)

    if args.record_sent:
        keys = [k.strip() for k in args.keys.split(",") if k.strip()]
        if not keys:
            print("No keys to record.")
            return 0
        record_sent(args.state, keys)
        print("Recorded sent keys:", ",".join(keys))
        return 0

    xml = read(args.cbp) if args.cbp else ""
    if not xml.strip():
        print("CBP feed missing or empty; log only, no late-report email.")
        write_out(alert="false", reason="fetch-failed", alert_subject="", alert_body="", late_keys="")
        return 0

    now = parse_now(args.now)
    state = load_state(args.state)
    report = evaluate_late_report(xml, now=now, grace_min=args.grace, already_sent=state.get("sent"))
    subject, body = format_late_report_alert(report)
    keys = pending_keys(report)

    for bridge in report.bridges:
        if bridge.skipped:
            print(f"{bridge.name}: skipped ({bridge.skip_reason})")
        elif bridge.late:
            print(f"{bridge.name}: late ({bridge.latest_label})")
        else:
            print(f"{bridge.name}: current ({bridge.latest_label})")

    if not subject:
        write_out(
            alert="false",
            reason="current",
            alert_subject="",
            alert_body="",
            late_keys="",
        )
        print("OK: CBP raw report is current for every open bridge.")
        return 0

    print(subject)
    print(body)
    write_out(
        alert="true",
        reason="late",
        alert_subject=subject,
        alert_body=body,
        late_keys=",".join(keys),
        late_bridges=",".join(b.name for b in report.late),
    )

    if args.send:
        rc = send_late_report_email(subject, body)
        if rc == 0 and alert_enabled() and os.environ.get("ALERT_SMTP_PASSWORD"):
            record_sent(args.state, keys)
        return rc
    return 0


if __name__ == "__main__":
    sys.exit(main())
