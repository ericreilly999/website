"""Unit tests for the mail forwarder Lambda (WS-4, T-05).

No AWS: the S3, SSM and SES clients are stubs placed in the handler's client
cache, so neither boto3 nor credentials are needed. Runs under pytest
(`python -m pytest terraform/modules/mail_forwarder/tests`) or the standard
library (`python -m unittest discover -s terraform/modules/mail_forwarder/tests`).

Every address here is a made-up example.net / example.org address. The real
destination is never in this repo.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import unittest
from email import policy
from email.parser import BytesParser
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import forwarder  # noqa: E402

DEST = "owner.inbox@example.net"
SENDER = "forwarder@ericreilly.com"
ORIGINAL = "alice@example.org"
SUBJECT = "Secret project subject line"
BODY = "This body text must never reach a log line."
PARAM = "/eric-reilly-website/prod/mail-forward-destination"
ENV = {
    "FWD_BUCKET": "raw-bucket",
    "FWD_PREFIX": "inbound/",
    "FWD_DESTINATION_PARAM": PARAM,
    "FWD_SENDER": SENDER,
}
PASS_RECEIPT = {
    "spamVerdict": {"status": "PASS"},
    "virusVerdict": {"status": "PASS"},
    "spfVerdict": {"status": "PASS"},
    "dkimVerdict": {"status": "PASS"},
    "dmarcVerdict": {"status": "PASS"},
}


def raw_mail(
    from_header: str = f"Alice Example <{ORIGINAL}>",
    extra_headers: str = "",
    body: str = BODY,
    attachment_bytes: int = 0,
) -> bytes:
    headers = (
        f"From: {from_header}\r\n"
        "To: eric@ericreilly.com\r\n"
        f"Subject: {SUBJECT}\r\n"
        "Message-ID: <abc123@example.org>\r\n"
        "Return-Path: <alice@example.org>\r\n"
        "DKIM-Signature: v=1; d=example.org; s=sel; b=xyz\r\n"
        f"{extra_headers}"
        "MIME-Version: 1.0\r\n"
    )
    if not attachment_bytes:
        return (headers + "Content-Type: text/plain; charset=utf-8\r\n\r\n" + body + "\r\n").encode()
    blob = "A" * attachment_bytes
    return (
        headers
        + 'Content-Type: multipart/mixed; boundary="b1"\r\n\r\n'
        + "--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n"
        + body
        + "\r\n--b1\r\nContent-Type: application/octet-stream\r\n"
        + 'Content-Disposition: attachment; filename="big.bin"\r\n'
        + "Content-Transfer-Encoding: base64\r\n\r\n"
        + blob
        + "\r\n--b1--\r\n"
    ).encode()


def event(message_id: str = "msg-0001", receipt: dict | None = None) -> dict:
    return {
        "Records": [
            {
                "ses": {
                    "mail": {"messageId": message_id},
                    "receipt": PASS_RECEIPT if receipt is None else receipt,
                }
            }
        ]
    }


class FakeBody:
    def __init__(self, data: bytes):
        self._data = data

    def read(self) -> bytes:
        return self._data


class FakeS3:
    def __init__(self, data: bytes | None):
        self.data = data
        self.calls = []

    def get_object(self, Bucket, Key):  # noqa: N803 - boto3 argument names
        self.calls.append((Bucket, Key))
        if self.data is None:
            raise RuntimeError("NoSuchKey for alice@example.org")
        return {"Body": FakeBody(self.data)}


class FakeSSM:
    def __init__(self, value: str | None = DEST):
        self.value = value
        self.calls = []

    def get_parameter(self, Name, WithDecryption):  # noqa: N803
        self.calls.append((Name, WithDecryption))
        if self.value is None:
            raise RuntimeError("ParameterNotFound")
        return {"Parameter": {"Value": self.value}}


class FakeClientError(Exception):
    def __init__(self, code: str):
        super().__init__(f"Email address is not verified: {DEST}")
        self.response = {"Error": {"Code": code, "Message": f"not verified: {DEST}"}}


class FakeSES:
    def __init__(self, error: Exception | None = None):
        self.error = error
        self.sent = []

    def send_raw_email(self, Source, Destinations, RawMessage):  # noqa: N803
        if self.error is not None:
            raise self.error
        self.sent.append({"Source": Source, "Destinations": Destinations, "Data": RawMessage["Data"]})
        return {"MessageId": "out-1"}


class ForwarderTestCase(unittest.TestCase):
    def setUp(self):
        self.env = mock.patch.dict(os.environ, ENV, clear=False)
        self.env.start()
        self.addCleanup(self.env.stop)
        self.s3 = FakeS3(raw_mail())
        self.ssm = FakeSSM()
        self.ses = FakeSES()
        forwarder._clients.clear()
        forwarder._clients.update({"s3": self.s3, "ssm": self.ssm, "ses": self.ses})
        self.addCleanup(forwarder._clients.clear)

    def run_handler(self, evt=None):
        out = io.StringIO()
        error = None
        with contextlib.redirect_stdout(out):
            try:
                forwarder.handler(event() if evt is None else evt, None)
            except forwarder.ForwardError as exc:
                error = exc
        lines = [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]
        return error, lines, out.getvalue()

    def outcome_line(self, lines):
        found = [line for line in lines if "outcome" in line]
        self.assertEqual(len(found), 1, lines)
        return found[0]

    def sent_message(self):
        self.assertEqual(len(self.ses.sent), 1)
        return BytesParser(policy=policy.SMTP).parsebytes(self.ses.sent[0]["Data"])

    def assert_log_is_clean(self, text: str):
        for needle in (DEST, ORIGINAL, "alice", SUBJECT, BODY, "Alice Example"):
            self.assertNotIn(needle, text)


class TestForward(ForwarderTestCase):
    def test_forwards_to_destination_from_verified_sender(self):
        error, lines, _ = self.run_handler()
        self.assertIsNone(error)
        sent = self.ses.sent[0]
        self.assertEqual(sent["Source"], SENDER)
        self.assertEqual(sent["Destinations"], [DEST])
        self.assertEqual(self.s3.calls, [("raw-bucket", "inbound/msg-0001")])
        self.assertEqual(self.ssm.calls, [(PARAM, True)])
        self.assertEqual(self.outcome_line(lines)["outcome"], "forwarded")

    def test_rewrites_from_and_reply_to(self):
        self.run_handler()
        msg = self.sent_message()
        frm = msg["From"].addresses
        self.assertEqual(len(frm), 1)
        self.assertEqual(frm[0].addr_spec, SENDER)
        self.assertEqual(frm[0].display_name, "Alice Example via ericreilly.com")
        self.assertEqual([a.addr_spec for a in msg["Reply-To"].addresses], [ORIGINAL])
        self.assertEqual(msg["Subject"], SUBJECT)
        self.assertIn(BODY, msg.get_body(("plain",)).get_content())

    def test_strips_original_signature_and_return_path_and_marks(self):
        self.run_handler()
        msg = self.sent_message()
        self.assertIsNone(msg["DKIM-Signature"])
        self.assertIsNone(msg["Return-Path"])
        self.assertEqual(msg[forwarder.FORWARDED_HEADER], "1")
        self.assertEqual(msg[forwarder.AUTH_HEADER], "spf=PASS; dkim=PASS; dmarc=PASS")

    def test_missing_display_name_uses_placeholder(self):
        self.s3.data = raw_mail(from_header=ORIGINAL)
        self.run_handler()
        self.assertEqual(
            self.sent_message()["From"].addresses[0].display_name,
            "Unknown sender via ericreilly.com",
        )

    def test_auth_failure_marks_sender_unverified(self):
        receipt = dict(PASS_RECEIPT, spfVerdict={"status": "FAIL"})
        self.run_handler(event(receipt=receipt))
        display = self.sent_message()["From"].addresses[0].display_name
        self.assertTrue(display.startswith(forwarder.UNVERIFIED_PREFIX), display)

    def test_log_line_has_ids_and_outcome_only(self):
        _, lines, text = self.run_handler()
        line = self.outcome_line(lines)
        self.assertEqual(
            set(line), {"message_id", "size_bucket", "attachment_count", "outcome"}
        )
        self.assertEqual(line["message_id"], "msg-0001")
        self.assert_log_is_clean(text)

    def test_oversized_mail_is_sent_without_attachments(self):
        self.s3.data = raw_mail(attachment_bytes=4000)
        with mock.patch.object(forwarder, "MAX_SEND_BYTES", 2000):
            error, lines, text = self.run_handler()
        self.assertIsNone(error)
        msg = self.sent_message()
        self.assertEqual(forwarder._attachment_count(msg), 0)
        self.assertIn(forwarder.NOTICE, msg.get_body(("plain",)).get_content())
        line = self.outcome_line(lines)
        self.assertEqual(line["reason"], "attachments_removed")
        self.assertEqual(line["attachment_count"], 1)
        self.assertNotIn("big.bin", text)


class TestDrops(ForwarderTestCase):
    def assert_dropped(self, reason, evt=None):
        error, lines, text = self.run_handler(evt)
        self.assertIsNone(error)
        self.assertEqual(self.ses.sent, [])
        line = self.outcome_line(lines)
        self.assertEqual((line["outcome"], line["reason"]), ("dropped", reason))
        self.assertTrue(any("_aws" in entry for entry in lines), "no Dropped metric")
        self.assert_log_is_clean(text)

    def test_own_sender_is_dropped_case_and_tag_insensitive(self):
        self.s3.data = raw_mail(from_header="Fwd <Forwarder+x@EricReilly.com>")
        self.assert_dropped("self_sender")

    def test_already_forwarded_is_dropped(self):
        self.s3.data = raw_mail(extra_headers=f"{forwarder.FORWARDED_HEADER}: 1\r\n")
        self.assert_dropped("already_forwarded")

    def test_null_return_path_is_dropped(self):
        self.s3.data = raw_mail().replace(b"Return-Path: <alice@example.org>", b"Return-Path: <>")
        self.assert_dropped("null_return_path")

    def test_mailer_daemon_is_dropped(self):
        self.s3.data = raw_mail(from_header="MAILER-DAEMON@example.org")
        self.assert_dropped("mailer_daemon")

    def test_spam_fail_is_dropped(self):
        self.assert_dropped("spam_fail", event(receipt=dict(PASS_RECEIPT, spamVerdict={"status": "FAIL"})))

    def test_virus_fail_is_dropped(self):
        self.assert_dropped("virus_fail", event(receipt=dict(PASS_RECEIPT, virusVerdict={"status": "FAIL"})))

    def test_spam_fail_in_header_is_dropped_even_if_receipt_passes(self):
        self.s3.data = raw_mail(extra_headers="X-SES-Spam-Verdict: FAIL\r\n")
        self.assert_dropped("spam_fail")

    def test_missing_verdicts_fail_closed(self):
        self.assert_dropped("verdict_missing", event(receipt={}))

    def test_dmarc_reject_is_dropped(self):
        receipt = dict(PASS_RECEIPT, dmarcVerdict={"status": "FAIL"}, dmarcPolicy="REJECT")
        self.assert_dropped("dmarc_reject", event(receipt=receipt))

    def test_drop_reads_no_destination(self):
        self.s3.data = raw_mail(from_header="postmaster@example.org")
        self.run_handler()
        self.assertEqual(self.ssm.calls, [])


class TestFailures(ForwarderTestCase):
    def assert_failed(self, code, evt=None):
        error, lines, text = self.run_handler(evt)
        self.assertIsInstance(error, forwarder.ForwardError)
        self.assertEqual(str(error), code)
        self.assertIsNone(error.__cause__)
        self.assertEqual(self.ses.sent, [])
        line = self.outcome_line(lines)
        self.assertEqual((line["outcome"], line["reason"]), ("failed", code))
        self.assert_log_is_clean(text)
        return line

    def test_missing_raw_object_raises(self):
        self.s3.data = None
        self.assert_failed("raw_mail_unavailable")

    def test_unparsable_from_raises(self):
        self.s3.data = b"Subject: no sender\r\n\r\nhello\r\n"
        self.assert_failed("unparsable_mail")

    def test_unreadable_destination_raises(self):
        self.ssm.value = None
        self.assert_failed("destination_unavailable")

    def test_placeholder_destination_raises(self):
        self.ssm.value = "placeholder@example.net"
        self.assert_failed("destination_invalid")

    def test_malformed_destination_raises(self):
        self.ssm.value = "not an address"
        self.assert_failed("destination_invalid")

    def test_destination_on_forwarded_domain_is_refused(self):
        for value in ("eric@ericreilly.com", "x@mail.EricReilly.com"):
            with self.subTest(value=value):
                self.ssm.value = value
                self.assert_failed("destination_refused")

    def test_send_error_logs_code_only(self):
        self.ses.error = FakeClientError("MessageRejected")
        line = self.assert_failed("send_failed")
        self.assertEqual(line["error_code"], "MessageRejected")

    def test_send_error_with_unsafe_code_is_masked(self):
        self.ses.error = FakeClientError(f"bad code {DEST}")
        line = self.assert_failed("send_failed")
        self.assertEqual(line["error_code"], "UnsafeErrorCode")

    def test_missing_config_raises(self):
        with mock.patch.dict(os.environ, {"FWD_SENDER": ""}):
            self.assert_failed("config_missing")

    def test_bad_events_raise(self):
        for evt in ({}, {"Records": []}, {"Records": [{"ses": {}}]}, event(message_id="../etc/passwd")):
            with self.subTest(evt=evt):
                with self.assertRaises(forwarder.ForwardError) as ctx:
                    forwarder.handler(evt, None)
                self.assertEqual(str(ctx.exception), "bad_event")


class TestHelpers(unittest.TestCase):
    def test_size_buckets(self):
        self.assertEqual(forwarder._size_bucket(None), "unknown")
        self.assertEqual(forwarder._size_bucket(10), "lt1mb")
        self.assertEqual(forwarder._size_bucket(5_000_000), "1to10mb")
        self.assertEqual(forwarder._size_bucket(20_000_000), "10to25mb")
        self.assertEqual(forwarder._size_bucket(30_000_000), "gte25mb")

    def test_verdict_receipt_beats_header_unless_fail(self):
        self.assertEqual(forwarder._verdict("PASS", ["GRAY"]), "PASS")
        self.assertEqual(forwarder._verdict("PASS", ["FAIL"]), "FAIL")
        self.assertEqual(forwarder._verdict(None, ["GRAY", "PASS"]), "GRAY")
        self.assertIsNone(forwarder._verdict(None, []))

    def test_clean_name_removes_control_characters(self):
        self.assertEqual(forwarder._clean_name("Eve\r\nBcc: x"), "Eve  Bcc: x")


if __name__ == "__main__":
    unittest.main()
