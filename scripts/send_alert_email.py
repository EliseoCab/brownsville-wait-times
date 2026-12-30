#!/usr/bin/env python3
"""Send the concise alert.

No-op (exit 0) if ALERT_SMTP_PASSWORD is unset. Exit 0 only after a
successful send when a password is present; exit 1 if that password is
set but send does not happen (expired, SMTP error, no recipients).
"""

from __future__ import annotations

import os
import smtplib
import sys
import unicodedata
from datetime import date, datetime, timedelta
from email.message import EmailMessage
from zoneinfo import ZoneInfo

DEFAULT_FROM = "eliseocab@gmail.com"
DEFAULT_TO = "eliseo.cabrera@cbp.dhs.gov,Brownsvilleopscenter@cbp.dhs.gov"
DEFAULT_BCC = ""
SMTP_HOST = "smtp.gmail.com"
SMTP_PORT = 465
CHICAGO = ZoneInfo("America/Chicago")

# GMAIL repo secret added/rotated 2026-09-20. Bump this date when you rotate it.
# Automated messaging (email alerts) set to active for 30 days from this date.
SECRET_SET_ON = date(2026, 9, 20)
ALERT_TTL_DAYS = 30


def expires_on() -> date:
    return SECRET_SET_ON + timedelta(days=ALERT_TTL_DAYS)


def mail_expired(today: date | None = None) -> bool:
    if today is None:
        today = date.today()
    return today > expires_on()


def recipients(raw: str) -> list[str]:
    return [p.strip() for p in (raw or "").split(",") if p.strip()]


def sanitize_secret(value: str | None) -> str:
    """Replace Unicode spaces (incl. NBSP) with ASCII space, then strip.

    Copy-paste from a browser or password manager can insert \\xa0 / \\u00a0
    (and other Zs spaces). Those survive str.strip() and break smtp.login
    with UnicodeEncodeError.
    """
    if not value:
        return ""
    normalized = [" " if unicodedata.category(ch) == "Zs" else ch for ch in value]
    return "".join(normalized).strip()


def smtp_failure_log(exc: BaseException) -> str:
    """Log-safe SMTP failure text: class name and numeric code only.

    SMTPRecipientsRefused and similar exceptions include recipient
    addresses in their message. GitHub masks a secret only when the
    whole value appears, so one address from a list would leak.
    """
    name = type(exc).__name__
    code = getattr(exc, "smtp_code", None)
    if type(code) is int:
        return f"SMTP send failed: {name} {code}"
    return f"SMTP send failed: {name}"


def deliver(
    subject: str,
    body: str,
    visible_list: list[str],
    bcc_list: list[str] | None = None,
    from_addr: str | None = None,
    reply_to: str | None = None,
    user: str | None = None,
    password: str | None = None,
) -> int:
    """Send one SMTP message. Does not apply the CBP-alert TTL.

    Callers that still use the original CBP/SENTRI path should keep using
    main(), which enforces mail_expired(). The late CBP report alert uses
    this helper with an explicit recipient list.
    """
    password = sanitize_secret(password if password is not None else os.environ.get("ALERT_SMTP_PASSWORD"))
    user = sanitize_secret(user if user is not None else os.environ.get("ALERT_SMTP_USER")) or DEFAULT_FROM
    if not password:
        print("ALERT_SMTP_PASSWORD unset; skip SMTP (GitHub failure mail only).")
        return 0

    from_addr = (from_addr if from_addr is not None else (os.environ.get("ALERT_FROM") or "")).strip() or DEFAULT_FROM
    reply_to = (reply_to if reply_to is not None else (os.environ.get("ALERT_REPLY_TO") or "")).strip()
    bcc_list = list(bcc_list or [])

    all_recipients = list(visible_list) + bcc_list
    if not all_recipients:
        print("No ALERT_TO or ALERT_BCC recipients; skip send.")
        return 1

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = from_addr
    if reply_to:
        msg["Reply-To"] = reply_to

    if visible_list:
        msg["To"] = ", ".join(visible_list)
    if bcc_list:
        msg["Bcc"] = ", ".join(bcc_list)

    msg.set_content(body)

    try:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=20) as smtp:
            smtp.login(user, password)
            smtp.send_message(msg, to_addrs=all_recipients)
    except Exception as exc:
        print(smtp_failure_log(exc), file=sys.stderr)
        return 1
    print("Sent:", subject)
    return 0


def main() -> int:
    subject = (os.environ.get("ALERT_SUBJECT") or "").strip()
    body = (os.environ.get("ALERT_BODY") or "").strip()
    if not subject or not body:
        print("No ALERT_SUBJECT/ALERT_BODY; skip send.")
        return 0

    password = sanitize_secret(os.environ.get("ALERT_SMTP_PASSWORD"))
    if not password:
        print("ALERT_SMTP_PASSWORD unset; skip SMTP (GitHub failure mail only).")
        return 0

    today = datetime.now(CHICAGO).date()
    if mail_expired(today):
        print(
            f"Alert mail expired {expires_on().isoformat()} "
            f"({ALERT_TTL_DAYS} days after {SECRET_SET_ON.isoformat()}). "
            "Rotate the GMAIL secret and bump SECRET_SET_ON; skip send."
        )
        return 1

    visible_list = recipients(os.environ.get("ALERT_TO") or DEFAULT_TO)
    bcc_list = recipients(os.environ.get("ALERT_BCC") or DEFAULT_BCC)
    return deliver(subject, body, visible_list, bcc_list=bcc_list, password=password)


if __name__ == "__main__":
    sys.exit(main())
