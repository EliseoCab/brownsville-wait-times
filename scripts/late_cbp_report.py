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

RSS is only half the answer: CBP's JSON API sometimes has the hour first.
When RSS looks late, --live-url (the site's merged bwt-live.json) and then
--api-url (CBP's JSON) are checked. A bridge with this hour's report in any
of them is not late. Each is fetched at most once, and only while a bridge
still looks late. A lagging website never makes a report late. RSS fetch
failures are logged by the caller and must not be emailed as a late report.
There is no recovery notice.

The alert stays active through the 90th day after LATE_REPORT_ALERT_RENEWED_ON
(America/Chicago). After that last active day, late-report email stops.
Renewal reminders go only to DEFAULT_TEST_RECIPIENT.

Usage:
  python3 scripts/late_cbp_report.py --cbp /tmp/cbp.xml [--now ISO] \\
      [--live-url URL] [--api-url URL] [--state PATH] [--record-sent]
  python3 scripts/late_cbp_report.py --reminders [--now ISO] [--state PATH] [--send]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path

from bwt_rss import (
    BRIDGES,
    CHICAGO,
    DATE_RE,
    BridgeItem,
    HoursWindow,
    empty_item,
    hours_status,
    parse_bridge_items,
    parse_hours,
    parse_stamps,
    read,
    write_out,
)
from send_alert_email import deliver

CBP_FEED_URL = "https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43"
API_PORTS = {"535501": "bm", "535504": "gateway", "535502": "veterans", "535503": "los_indios"}
POST_CLOSE_GRACE_MIN = 45
DEFAULT_TEST_RECIPIENT = "eliseocab@gmail.com"
DEFAULT_STATE_PATH = ".late-cbp-report-state.json"
DEFAULT_ALERT_RENEWED_ON = date(2026, 12, 29)
ALERT_ACTIVE_DAYS = 90
REMINDER_14D = "14d"
REMINDER_3D = "3d"
REMINDER_EXPIRED = "expired"
RENEWED_ON_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
RENEW_SETTINGS_URL = (
    "https://github.com/EliseoCab/brownsville-wait-times/settings/variables/actions"
)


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
    """Comma-separated LATE_REPORT_ALERT_TO. Defaults to Eliseo's Gmail when blank."""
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
        if key in seen:
            continue
        seen.add(key)
        out.append(addr)
    return out or [DEFAULT_TEST_RECIPIENT]


def empty_reminders() -> dict:
    return {"renewed_on": "", "sent": []}


def empty_state() -> dict:
    return {"sent": [], "reminders": empty_reminders()}


def normalize_reminders(raw) -> dict:
    if not isinstance(raw, dict):
        return empty_reminders()
    renewed = raw.get("renewed_on")
    sent = raw.get("sent")
    return {
        "renewed_on": renewed if isinstance(renewed, str) else "",
        "sent": [str(x) for x in sent] if isinstance(sent, list) else [],
    }


def load_state(path: str | Path | None) -> dict:
    if not path:
        return empty_state()
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return empty_state()
    sent = data.get("sent") if isinstance(data, dict) else None
    reminders = normalize_reminders(data.get("reminders") if isinstance(data, dict) else None)
    if not isinstance(sent, list):
        return {"sent": [], "reminders": reminders}
    return {"sent": [str(x) for x in sent], "reminders": reminders}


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
    state["sent"] = sent[-200:]
    state["reminders"] = normalize_reminders(state.get("reminders"))
    save_state(path, state)
    return state


def record_reminder_sent(path: str | Path, renewed_on: str, kind: str) -> dict:
    state = load_state(path)
    reminders = normalize_reminders(state.get("reminders"))
    if reminders.get("renewed_on") != renewed_on:
        reminders = {"renewed_on": renewed_on, "sent": []}
    sent = list(reminders.get("sent") or [])
    if kind not in sent:
        sent.append(kind)
    state["reminders"] = {"renewed_on": renewed_on, "sent": sent}
    save_state(path, state)
    return state


def chicago_today(now: datetime | None = None) -> date:
    return chicago_now(now).date()


def last_active_day(renewed_on: date) -> date:
    return renewed_on + timedelta(days=ALERT_ACTIVE_DAYS)


def resolve_renewed_on(raw: str | None = None, now: datetime | None = None) -> date:
    text = raw if raw is not None else os.environ.get("LATE_REPORT_ALERT_RENEWED_ON")
    text = "" if text is None else str(text).strip()
    today = chicago_today(now)
    parsed: date | None = None
    if text and RENEWED_ON_RE.match(text):
        try:
            parsed = date.fromisoformat(text)
        except ValueError:
            parsed = None
    if parsed is None or parsed > today:
        print(
            "WARNING: LATE_REPORT_ALERT_RENEWED_ON is blank, malformed, or in the future; "
            f"using default {DEFAULT_ALERT_RENEWED_ON.isoformat()}."
        )
        return DEFAULT_ALERT_RENEWED_ON
    return parsed


def alert_expired(now: datetime | None = None, renewed_raw: str | None = None) -> bool:
    renewed = resolve_renewed_on(raw=renewed_raw, now=now)
    return chicago_today(now) > last_active_day(renewed)


def due_reminder_kind(today: date, last_active: date) -> str | None:
    if today > last_active:
        return REMINDER_EXPIRED
    days_left = (last_active - today).days
    if days_left <= 3:
        return REMINDER_3D
    if days_left <= 14:
        return REMINDER_14D
    return None


def reminder_already_sent(state: dict, renewed_on: str, kind: str) -> bool:
    reminders = normalize_reminders(state.get("reminders"))
    if reminders.get("renewed_on") != renewed_on:
        return False
    return kind in (reminders.get("sent") or [])


def format_renewal_reminder(kind: str, last_active: date, today: date) -> tuple[str, str]:
    end = last_active.isoformat()
    if kind == REMINDER_EXPIRED:
        subject = f"BWT: late-report alert ended {end}"
        lead = f"The late CBP report alert ended on {end}."
    else:
        subject = f"BWT: late-report alert ends {end}"
        lead = f"The late CBP report alert ends on {end}."
    body = (
        f"{lead}\n"
        "\n"
        "To renew it for 90 more days:\n"
        f"1. Open {RENEW_SETTINGS_URL}\n"
        "2. If LATE_REPORT_ALERT_RENEWED_ON is listed, tap the pencil icon. "
        "If not, tap New repository variable and use that name.\n"
        f"3. Set the value to {today.isoformat()} and save.\n"
        "\n"
        "To let it end, do nothing.\n"
    )
    return subject, body


def smtp_password_set() -> bool:
    return bool((os.environ.get("ALERT_SMTP_PASSWORD") or "").strip())


def run_reminders(state_path: str | Path, now: datetime | None, send: bool) -> int:
    today = chicago_today(now)
    renewed = resolve_renewed_on(now=now)
    last_active = last_active_day(renewed)
    kind = due_reminder_kind(today, last_active)
    if not alert_enabled():
        print("LATE_REPORT_ALERT_ENABLED is off; skip renewal reminder.")
        return 0
    if kind is None:
        print("No late-report renewal reminder is due.")
        return 0
    state = load_state(state_path)
    renewed_key = renewed.isoformat()
    if reminder_already_sent(state, renewed_key, kind):
        print(f"Renewal reminder {kind} already sent for {renewed_key}.")
        return 0
    subject, body = format_renewal_reminder(kind, last_active, today)
    print(subject)
    print(body)
    if not send:
        return 0
    if not smtp_password_set():
        print("ALERT_SMTP_PASSWORD unset; skip reminder SMTP.")
        return 0
    rc = deliver(subject, body, [DEFAULT_TEST_RECIPIENT], bcc_list=[])
    if rc == 0:
        record_reminder_sent(state_path, renewed_key, kind)
        print("Recorded renewal reminder:", kind)
    return rc


def live_bridge_items(text: str, now: datetime) -> dict[str, BridgeItem]:
    """Bridges in the site's bwt-live.json, which carries the merged feed as RSS."""
    return parse_bridge_items(json.loads(text)["rss"], now)


def api_bridge_items(text: str, now: datetime) -> dict[str, BridgeItem]:
    """Report times in CBP's JSON API, from lanes that have a wait."""
    items: dict[str, BridgeItem] = {}
    for port in json.loads(text):
        bridge_id = API_PORTS.get(str(port.get("port_number")))
        date_m = DATE_RE.search(f"Date: {port.get('date')}")
        if not bridge_id or not date_m:
            continue
        month, day, year = (int(x) for x in date_m.groups())
        times = " ".join(
            str(lane.get("update_time"))
            for group in port.values()
            if isinstance(group, dict)
            for lane in group.values()
            if isinstance(lane, dict) and str(lane.get("delay_minutes")).isdigit()
        )
        items[bridge_id] = BridgeItem(
            bridge_id=bridge_id,
            title=str(port.get("crossing_name")),
            hours_text=str(port.get("hours") or ""),
            date=(year, month, day),
            stamps=parse_stamps(times, (year, month, day), now),
            present=True,
        )
    return items


def fetch_items(url: str, parse, now: datetime) -> dict[str, BridgeItem]:
    """One try. A source that fails adds nothing, so RSS decides."""
    try:
        done = subprocess.run(["curl", "-fsSL", "--max-time", "30", url], capture_output=True, check=True)
        return parse(done.stdout.decode("utf-8"), now)
    except Exception as exc:  # noqa: BLE001 - any bad answer means "no extra data"
        print(f"{url} not used: {type(exc).__name__}")
        return {}


def evaluate_late_report(
    xml: str,
    now: datetime | None = None,
    grace_min: int = POST_CLOSE_GRACE_MIN,
    already_sent: list[str] | None = None,
    other_items: dict[str, BridgeItem] | None = None,
) -> LateReport:
    """other_items: bridges from another source, used only where they have this hour's report."""
    now = chicago_now(now)
    items = parse_bridge_items(xml or "", now)
    sent = set(already_sent or [])
    report = LateReport(now=now, expected_hour=expected_hour(now))

    for spec in BRIDGES:
        item = items.get(spec["id"]) or empty_item(spec)
        other = (other_items or {}).get(spec["id"])
        if other and not other.pending_only and stamp_is_current_hour(other.newest, now):
            item = other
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
    parser.add_argument("--live-url", default="", help="The site's bwt-live.json, checked when RSS is late.")
    parser.add_argument("--api-url", default="", help="CBP's JSON API, checked when a bridge still looks late.")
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
    parser.add_argument(
        "--reminders",
        action="store_true",
        help="Check and optionally send the 90-day renewal reminder.",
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

    if args.reminders:
        return run_reminders(args.state, parse_now(args.now), send=args.send)

    xml = read(args.cbp) if args.cbp else ""
    if not xml.strip():
        print("CBP feed missing or empty; log only, no late-report email.")
        write_out(alert="false", reason="fetch-failed", alert_subject="", alert_body="", late_keys="")
        return 0

    now = chicago_now(parse_now(args.now))
    state = load_state(args.state)
    others: dict[str, BridgeItem] = {}
    report = evaluate_late_report(xml, now=now, grace_min=args.grace, already_sent=state.get("sent"))
    for url, parse in ((args.live_url, live_bridge_items), (args.api_url, api_bridge_items)):
        if not url or not report.late:
            continue
        found = fetch_items(url, parse, now)
        others.update({b.bridge_id: found[b.bridge_id] for b in report.late if b.bridge_id in found})
        report = evaluate_late_report(
            xml, now=now, grace_min=args.grace, already_sent=state.get("sent"), other_items=others
        )
    subject, body = format_late_report_alert(report)
    keys = pending_keys(report)

    for bridge in report.bridges:
        if bridge.skipped:
            print(f"{bridge.name}: skipped ({bridge.skip_reason})")
        elif bridge.late:
            print(f"{bridge.name}: late ({bridge.latest_label})")
        else:
            print(f"{bridge.name}: current ({bridge.latest_label})")

    renewed = resolve_renewed_on(now=now)
    last_active = last_active_day(renewed)
    if chicago_today(now) > last_active:
        print(
            f"Late-report alert expired after {last_active.isoformat()}; "
            "no late-report email."
        )
        write_out(
            alert="false",
            reason="expired",
            alert_subject="",
            alert_body="",
            late_keys="",
        )
        return 0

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
