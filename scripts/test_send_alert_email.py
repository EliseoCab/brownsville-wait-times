#!/usr/bin/env python3
"""Tests for SMTP secret sanitization and alert-mail exit codes."""

from __future__ import annotations

import io
import os
import smtplib
import sys
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import send_alert_email as mail


class SanitizeSecretTests(unittest.TestCase):
    def test_nbsp_ends_become_stripped(self):
        raw = "\xa0abcd efgh ijkl mnop\u00a0"
        self.assertEqual(mail.sanitize_secret(raw), "abcd efgh ijkl mnop")

    def test_other_unicode_spaces_replaced_then_stripped(self):
        # thin space, ideographic space, narrow no-break space
        raw = "\u2009user\u3000name\u202f"
        self.assertEqual(mail.sanitize_secret(raw), "user name")

    def test_ascii_strip_unchanged(self):
        self.assertEqual(mail.sanitize_secret("  pass  "), "pass")

    def test_empty_and_none(self):
        self.assertEqual(mail.sanitize_secret(""), "")
        self.assertEqual(mail.sanitize_secret(None), "")
        self.assertEqual(mail.sanitize_secret("\xa0\u00a0"), "")


class SendExitCodeTests(unittest.TestCase):
    def _env(self, extra: dict[str, str] | None = None):
        env = {
            "ALERT_SUBJECT": "BWT alert email test",
            "ALERT_BODY": "manual SMTP test",
            "ALERT_SMTP_PASSWORD": "app-password",
            "ALERT_SMTP_USER": "eliseocab@gmail.com",
            "ALERT_TO": "eliseocab@gmail.com",
            "ALERT_FROM": "eliseocab@gmail.com",
        }
        if extra:
            env.update(extra)
        return patch.dict(os.environ, env, clear=False)

    def test_skip_without_password_is_zero(self):
        with self._env({"ALERT_SMTP_PASSWORD": ""}):
            self.assertEqual(mail.main(), 0)

    def test_expired_with_password_is_one(self):
        with self._env(), patch.object(mail, "mail_expired", return_value=True):
            self.assertEqual(mail.main(), 1)

    def test_sent_is_zero(self):
        smtp = MagicMock()
        with (
            self._env(),
            patch.object(mail, "mail_expired", return_value=False),
            patch.object(mail.smtplib, "SMTP_SSL") as ssl,
        ):
            ssl.return_value.__enter__.return_value = smtp
            self.assertEqual(mail.main(), 0)
        smtp.login.assert_called_once_with("eliseocab@gmail.com", "app-password")
        smtp.send_message.assert_called_once()

    def test_nbsp_password_and_user_are_sanitized_before_login(self):
        smtp = MagicMock()
        with (
            self._env(
                {
                    "ALERT_SMTP_PASSWORD": "\xa0app-password\u00a0",
                    "ALERT_SMTP_USER": "\u00a0eliseocab@gmail.com\xa0",
                }
            ),
            patch.object(mail, "mail_expired", return_value=False),
            patch.object(mail.smtplib, "SMTP_SSL") as ssl,
        ):
            ssl.return_value.__enter__.return_value = smtp
            self.assertEqual(mail.main(), 0)
        smtp.login.assert_called_once_with("eliseocab@gmail.com", "app-password")

    def test_smtp_failure_is_one(self):
        with (
            self._env(),
            patch.object(mail, "mail_expired", return_value=False),
            patch.object(mail.smtplib, "SMTP_SSL") as ssl,
        ):
            ssl.return_value.__enter__.side_effect = UnicodeEncodeError(
                "ascii", "\xa0", 0, 1, "ordinal not in range(128)"
            )
            self.assertEqual(mail.main(), 1)


TWO_RECIPIENTS = ["one@example.com", "two@example.com"]


def _capture_deliver(visible_list, smtp_setup):
    stdout = io.StringIO()
    stderr = io.StringIO()
    smtp = MagicMock()
    smtp_setup(smtp)
    with (
        patch.object(mail.smtplib, "SMTP_SSL") as ssl,
        patch("sys.stdout", stdout),
        patch("sys.stderr", stderr),
    ):
        ssl.return_value.__enter__.return_value = smtp
        rc = mail.deliver(
            "BWT late report",
            "body",
            visible_list,
            password="app-password",
            user="sender@example.com",
            from_addr="sender@example.com",
        )
    return rc, stdout.getvalue() + stderr.getvalue(), smtp


class RecipientLogPrivacyTests(unittest.TestCase):
    def test_successful_send_with_two_recipients_prints_no_address(self):
        def succeed(smtp):
            smtp.send_message.return_value = {}

        rc, logged, smtp = _capture_deliver(TWO_RECIPIENTS, succeed)
        self.assertEqual(rc, 0)
        smtp.send_message.assert_called_once()
        self.assertEqual(
            smtp.send_message.call_args.kwargs.get("to_addrs"),
            TWO_RECIPIENTS,
        )
        for addr in TWO_RECIPIENTS:
            self.assertNotIn(addr, logged)
        self.assertNotIn("@", logged)

    def test_smtp_recipients_refused_prints_no_address_and_returns_one(self):
        refused = {
            "one@example.com": (550, b"user unknown"),
            "two@example.com": (550, b"user unknown"),
        }

        def refuse(smtp):
            smtp.send_message.side_effect = smtplib.SMTPRecipientsRefused(refused)

        rc, logged, _smtp = _capture_deliver(TWO_RECIPIENTS, refuse)
        self.assertEqual(rc, 1)
        self.assertIn("SMTPRecipientsRefused", logged)
        for addr in TWO_RECIPIENTS:
            self.assertNotIn(addr, logged)
        self.assertNotIn("user unknown", logged)

    def test_generic_smtp_error_with_address_prints_no_address_and_returns_one(self):
        def fail(smtp):
            smtp.send_message.side_effect = smtplib.SMTPException(
                "mailbox unavailable for one@example.com"
            )

        rc, logged, _smtp = _capture_deliver(TWO_RECIPIENTS, fail)
        self.assertEqual(rc, 1)
        self.assertIn("SMTPException", logged)
        self.assertNotIn("one@example.com", logged)
        self.assertNotIn("two@example.com", logged)
        self.assertNotIn("mailbox unavailable", logged)

    def test_smtp_response_error_prints_class_and_numeric_code_only(self):
        def fail(smtp):
            smtp.login.side_effect = smtplib.SMTPAuthenticationError(
                535, b"auth failed for sender@example.com"
            )

        rc, logged, _smtp = _capture_deliver(TWO_RECIPIENTS, fail)
        self.assertEqual(rc, 1)
        self.assertIn("SMTPAuthenticationError", logged)
        self.assertIn("535", logged)
        self.assertNotIn("sender@example.com", logged)
        self.assertNotIn("auth failed", logged)


class ExpiryHelpersTests(unittest.TestCase):
    def test_not_expired_on_secret_date(self):
        self.assertFalse(mail.mail_expired(mail.SECRET_SET_ON))

    def test_expired_after_ttl(self):
        self.assertTrue(mail.mail_expired(date(2026, 12, 11)))


if __name__ == "__main__":
    unittest.main()
