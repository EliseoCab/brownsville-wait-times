#!/usr/bin/env python3
"""Alert when CBP's raw Brownsville wait-time report is late.

Reads the same filtered RSS feed the website uses:
  https://bwt.cbp.gov/api/bwtRss/HTML/44,43/42,45,44,43/42,45,43

Freshness comes from each bridge item's `At H:MM am/pm CST` stamp.
RSS pubDate and the site KV last-fetch time are ignored.

At :15 America/Chicago, an open bridge should show the current hour's
stamp or the next hour's. A bridge is late if it still shows the previous hour,
shows Update Pending, or has no stamp. Closed bridges, plus a short post-close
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
DEFAULT_LIVE_URL = "https://brownsvillewaittimes.com/data/bwt-live.json"
DEFAULT_API_URL = "https://bwt.cbp.gov/api/bwtnew"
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
class SourceAudit:
    name: str
    url: str
    fetched_at: datetime | None = None
    outcome: str = "not fetched because not needed"
    bridges: list[str] = field(default_factory=list)
    api_data: tuple[str, dict[str, BridgeItem]] | None = field(default=None, repr=False)


@dataclass
class LateReport:
    now: datetime
    expected_hour: datetime
    bridges: list[BridgeLateCheck] = field(default_factory=list)
    audit: list[SourceAudit] = field(default_factory=list)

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
    # CBP sometimes posts the next hour's report early. Use wall-clock hours.
    next_hour = local_now.replace(tzinfo=None) + timedelta(hours=1)
    stamp_hour = (local_stamp.date(), local_stamp.hour)
    return stamp_hour in ((local_now.date(), local_now.hour), (next_hour.date(), next_hour.hour))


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


def api_lane_times(port: dict) -> list[tuple[str, str]]:
    """update_time of each lane that has a wait, the only times the check reads."""
    groups = {
        "commercial_vehicle_lanes": "commercial",
        "passenger_vehicle_lanes": "passenger",
        "pedestrian_lanes": "pedestrian",
    }
    return [
        (f"{groups.get(group_name, group_name)} {lane_name.removesuffix('_lanes')}", str(lane.get("update_time")))
        for group_name, group in port.items()
        if isinstance(group, dict)
        for lane_name, lane in group.items()
        if isinstance(lane, dict) and str(lane.get("delay_minutes")).isdigit()
    ]


def api_bridge_items(text: str, now: datetime) -> dict[str, BridgeItem]:
    """Report times in CBP's JSON API, from lanes that have a wait."""
    items: dict[str, BridgeItem] = {}
    for port in json.loads(text):
        bridge_id = API_PORTS.get(str(port.get("port_number")))
        date_m = DATE_RE.search(f"Date: {port.get('date')}")
        if not bridge_id or not date_m:
            continue
        month, day, year = (int(x) for x in date_m.groups())
        times = " ".join(time for _lane, time in api_lane_times(port))
        items[bridge_id] = BridgeItem(
            bridge_id=bridge_id,
            title=str(port.get("crossing_name")),
            hours_text=str(port.get("hours") or ""),
            date=(year, month, day),
            stamps=parse_stamps(times, (year, month, day), now),
            present=True,
        )
    return items


def audit_now() -> datetime:
    return datetime.now(CHICAGO)


def audit_datetime(dt: datetime) -> str:
    local = chicago_now(dt)
    ampm = "AM" if local.hour < 12 else "PM"
    return (
        f"{local.date().isoformat()} {local.hour % 12 or 12}:{local.minute:02d}:"
        f"{local.second:02d} {ampm} {local.tzname() or 'CT'}"
    )


AUDIT_LINK_RE = re.compile(
    r"""(?:\b[a-z][a-z0-9+.-]*://|(?<!:)//|\bwww\.)[^\s;<>"']*""",
    re.IGNORECASE,
)


def without_audit_links(text: str) -> str:
    cleaned, count = AUDIT_LINK_RE.subn("", text)
    if not count:
        return text
    return re.sub(r"[ \t]+", " ", cleaned).strip()


def audit_text(value, limit: int = 120) -> str:
    """One safe line from external data."""
    text = "".join(ch if ch.isprintable() else " " for ch in str(value))
    text = re.sub(r"\s+", " ", text).strip().replace("BWTALERT", "BWT_ALERT")
    text = without_audit_links(text)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def fetch_failure(exc: Exception) -> str:
    if isinstance(exc, subprocess.CalledProcessError):
        stderr = exc.stderr or b""
        if isinstance(stderr, bytes):
            stderr = stderr.decode("utf-8", errors="replace")
        if exc.returncode == 28:
            return "timeout"
        if exc.returncode == 22:
            status = re.search(r"returned error:?\s*(\d{3})", str(stderr))
            return f"HTTP error {status.group(1)}" if status else "HTTP error"
        return f"fetch error (curl exit {exc.returncode})"
    if isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)):
        return "timeout"
    return f"fetch error ({type(exc).__name__})"


def api_audit_bridges(
    text: str, items: dict[str, BridgeItem], now: datetime, report: LateReport | None = None
) -> list[str]:
    ports: dict[str, dict] = {}
    for port in json.loads(text):
        number = str(port.get("port_number"))
        if number in API_PORTS:
            # A later duplicate without a valid date does not replace the parsed entry.
            if number not in ports or DATE_RE.search(f"Date: {port.get('date')}"):
                ports[number] = port
    names = {spec["id"]: spec["short"] for spec in BRIDGES}
    names["veterans"] = "Veterans International"
    closed_bridges = {
        b.bridge_id for b in (report.bridges if report else []) if b.skipped and b.status in ("closed", "grace")
    }
    local = chicago_now(now)
    hour = f"{local.date().isoformat()} {clock_ampm_tz(expected_hour(local))}"
    lines = []
    for number in sorted(API_PORTS):
        bridge_id = API_PORTS[number]
        label = f"- {number} {names[bridge_id]}:"
        port = ports.get(number)
        closed = " (bridge closed)" if bridge_id in closed_bridges else ""
        if port is None:
            lines.append(f"{label} not in API response; newest none; API current for {hour}: no{closed}")
            continue
        item = items.get(bridge_id)
        times = ", ".join(
            f"{audit_text(lane, 40)}={audit_text(time) or '(empty)'}" for lane, time in api_lane_times(port)
        )
        newest = item.newest if item else None
        current = bool(item and not item.pending_only and stamp_is_current_hour(newest, now))
        api_date = "missing" if port.get("date") is None else audit_text(port.get("date"))
        lines.append(
            f"{label} date={api_date}; update_time=[{times or 'none'}]; "
            f"newest={audit_datetime(newest) if newest else 'none'}; "
            f"API current for {hour}: {'yes' if current else 'no'}{closed}"
        )
    return lines


def fetch_items(
    url: str, parse, now: datetime, audit: SourceAudit | None = None, is_api: bool = False
) -> dict[str, BridgeItem]:
    """One try. A source that fails adds nothing, so RSS decides."""
    parsing = False
    if audit is not None:
        audit.fetched_at = audit_now()
    try:
        done = subprocess.run(["curl", "-fsSL", "--max-time", "30", url], capture_output=True, check=True)
        parsing = True
        text = done.stdout.decode("utf-8")
        found = parse(text, now)
    except Exception as exc:  # noqa: BLE001 - any bad answer means "no extra data"
        print(f"{url} not used: {type(exc).__name__}")
        if audit is not None:
            audit.outcome = f"parse error ({type(exc).__name__})" if parsing else fetch_failure(exc)
        return {}
    if audit is not None:
        audit.outcome = "ok"
        if is_api:
            audit.api_data = (text, found)
    return found


def record_api_audit(audit: SourceAudit, now: datetime, report: LateReport) -> None:
    if audit.api_data is None:
        return
    try:
        text, items = audit.api_data
        audit.bridges = api_audit_bridges(text, items, now, report)
    except Exception as exc:  # noqa: BLE001 - auditing must not stop the alert
        audit.bridges = [f"- CBP API bridge details unavailable ({type(exc).__name__})"]
    audit.api_data = None


def format_audit(audit: list[SourceAudit]) -> str:
    lines = ["CBP API audit trail"]
    for source in audit:
        fetched = f"fetched {audit_datetime(source.fetched_at)}" if source.fetched_at else "fetched -"
        lines.append(f"- {source.name}: {fetched} | {audit_text(source.outcome)}")
    for source in audit:
        lines.extend(source.bridges)
    return "\n".join(without_audit_links(line) for line in lines) + "\n"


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
    closed = [
        bridge for bridge in report.bridges
        if bridge.skipped and bridge.skip_reason in ("outside operating hours", "post-close grace")
    ]
    if closed:
        lines.extend(["", "These bridges are closed:", ""])
        for bridge in closed:
            lines.append(f"- {bridge.name}: closed ({bridge.skip_reason})")
    body = "\n".join(lines) + "\n"
    if report.audit:
        body += "\n" + format_audit(report.audit)
    return subject, body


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
    parser.add_argument("--rss-fetched-at", default="", help="When the workflow downloaded the RSS feed (ISO datetime).")
    parser.add_argument("--rss-outcome", default="", help="Result of the workflow's RSS download.")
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
    rss_audit = SourceAudit("RSS", CBP_FEED_URL, outcome="ok")
    live_audit = SourceAudit("bwt-live.json", args.live_url or DEFAULT_LIVE_URL, outcome="not fetched")
    api_audit = SourceAudit("CBP API", args.api_url or DEFAULT_API_URL, outcome="not fetched")
    audit = [rss_audit, live_audit, api_audit]
    try:
        if args.rss_fetched_at:
            rss_audit.fetched_at = parse_now(args.rss_fetched_at)
        elif args.cbp and Path(args.cbp).is_file():
            rss_audit.fetched_at = datetime.fromtimestamp(Path(args.cbp).stat().st_mtime, CHICAGO)
    except (ValueError, OSError, OverflowError):
        rss_audit.fetched_at = None
    if args.rss_outcome:
        rss_audit.outcome = args.rss_outcome

    if not xml.strip():
        if not args.rss_outcome or args.rss_outcome == "ok":
            rss_audit.outcome = "parse error (missing or empty feed)"
        live_audit.outcome = api_audit.outcome = "not fetched because RSS unavailable"
        print(format_audit(audit), end="")
        print("CBP feed missing or empty; log only, no late-report email.")
        write_out(alert="false", reason="fetch-failed", alert_subject="", alert_body="", late_keys="")
        return 0

    now = chicago_now(parse_now(args.now))
    state = load_state(args.state)
    others: dict[str, BridgeItem] = {}
    try:
        if not parse_bridge_items(xml, now):
            rss_audit.outcome = "parse error (no bridge items)"
    except Exception as exc:  # noqa: BLE001 - record the failure, then keep the original behavior
        rss_audit.outcome = f"parse error ({type(exc).__name__})"
        live_audit.outcome = api_audit.outcome = "not fetched because RSS unavailable"
        print(format_audit(audit), end="")
        raise

    try:
        report = evaluate_late_report(xml, now=now, grace_min=args.grace, already_sent=state.get("sent"))
        for url, parse, entry in (
            (args.live_url, live_bridge_items, live_audit),
            (args.api_url, api_bridge_items, api_audit),
        ):
            if not report.late:
                entry.outcome = "not fetched because not needed"
                continue
            if not url:
                entry.outcome = "not fetched (no URL configured)"
                continue
            found = fetch_items(url, parse, now, audit=entry, is_api=entry is api_audit)
            others.update({b.bridge_id: found[b.bridge_id] for b in report.late if b.bridge_id in found})
            report = evaluate_late_report(
                xml, now=now, grace_min=args.grace, already_sent=state.get("sent"), other_items=others
            )
        record_api_audit(api_audit, now, report)
        report.audit = audit
        subject, body = format_late_report_alert(report)
    finally:
        if api_audit.api_data is not None:
            record_api_audit(api_audit, now, report)
        print(format_audit(audit), end="")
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
