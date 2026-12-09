"""SES receipt-rule Lambda: forward mail for the ericreilly.com addresses (WS-4, T-05).

Adapted from GenCast's support forwarder (backend/app/support_forwarder/handler.py),
copied and trimmed, not referenced.

Flow: SES stores the raw message in S3 (`<FWD_PREFIX><SES messageId>` in
`FWD_BUCKET`), then invokes this function (Event). The function reads the raw
message, rewrites it and re-sends it through SES `SendRawEmail` to ONE
destination read at run time from the SSM SecureString named by
`FWD_DESTINATION_PARAM`. The destination is never in code, Terraform, tests or
logs.

Rewrite: From becomes `"<original display name> via <domain>" <FWD_SENDER>`,
Reply-To becomes the original sender, and `X-Ericreilly-Forwarded: 1` and
`X-Ericreilly-Original-Auth` (the SES receipt's spf/dkim/dmarc verdicts) are
added. Subject, body and attachments are kept. A sender that failed any
authentication check gets an `[unverified] ` prefix on the display name.

Drops (return, send nothing, never reply to the sender, `Dropped` EMF metric):
mail from the forwarder's own address, mail already carrying the forwarded
header, a null Return-Path, MAILER-DAEMON or postmaster senders, a FAIL spam or
virus verdict, no spam or virus verdict at all (fail closed), and a DMARC FAIL
whose sender policy is reject.

Failures (raw object missing, unparsable mail, destination unreadable, invalid
or on the forwarded domain itself, SES send error) RAISE a fixed-message error so
Lambda's async retry (once) and then the DLQ take over. The raw mail stays in
the bucket for the bucket's expiry. The cause is never chained (`from None`):
AWS error text can quote addresses.

Logs: ONE JSON line per mail with `message_id`, `size_bucket`,
`attachment_count`, `outcome`, `reason` and, on a failed send, `error_code` (the
AWS error code only). Never the event, a subject, a body, a header value or an
address.

Mail whose rewritten size is over `MAX_SEND_BYTES` (SendRawEmail accepts 10 MB)
is forwarded without attachments plus one notice line
(`reason = attachments_removed`).

Single module, standard library plus boto3 (in the Lambda runtime), imported
lazily so the unit tests need no AWS SDK.
"""

from __future__ import annotations

import json
import os
import re
import time
from email import policy
from email.headerregistry import Address
from email.message import EmailMessage
from email.parser import BytesParser
from typing import Any, Dict, Optional

FORWARDED_HEADER = "X-Ericreilly-Forwarded"
AUTH_HEADER = "X-Ericreilly-Original-Auth"
UNVERIFIED_PREFIX = "[unverified] "
MAX_SEND_BYTES = 9_500_000  # SES v1 SendRawEmail limit is 10 MB
NOTICE = "Notice: the attachments on this message were too large to forward and were removed."
EMF_NAMESPACE = "EricReillyWebsite/MailForwarder"

_BAD = r"\s,;<>\"'()\\@"
_DEST_RE = re.compile(rf"[^{_BAD}]+@[^{_BAD}]+\.[^{_BAD}]+")
_PLACEHOLDER_RE = re.compile(r"placeholder|change.?me|not.?set|todo|tbd", re.I)
_ID_RE = re.compile(r"[A-Za-z0-9._\-]{1,128}")
_CODE_RE = re.compile(r"[A-Za-z][A-Za-z0-9._\-]{0,63}")
_REWRITTEN_HEADERS = (
    "Return-Path",
    "Sender",
    "DKIM-Signature",
    "Authentication-Results",
    "Received-SPF",
    "Reply-To",
    "From",
    FORWARDED_HEADER,
    AUTH_HEADER,
)

_clients: Dict[str, Any] = {}


class ForwardError(Exception):
    """A failure that must retry then DLQ. The message is a fixed code, never mail content."""


def _client(name: str) -> Any:
    if name not in _clients:
        import boto3  # noqa: PLC0415 - lazy so tests run without the SDK

        _clients[name] = boto3.client(name)
    return _clients[name]


def _env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise ForwardError("config_missing")
    return value


def _size_bucket(n: Optional[int]) -> str:
    if n is None:
        return "unknown"
    if n < 1_000_000:
        return "lt1mb"
    if n < 10_000_000:
        return "1to10mb"
    if n < 25_000_000:
        return "10to25mb"
    return "gte25mb"


def _error_code(exc: BaseException) -> str:
    """A log-safe name for a failed send: the AWS error CODE, never the message."""
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        error = response.get("Error")
        code = error.get("Code") if isinstance(error, dict) else None
        if not code:
            return "UnknownErrorCode"
        if isinstance(code, str) and _CODE_RE.fullmatch(code):
            return code
        return "UnsafeErrorCode"
    name = type(exc).__name__
    return name if _CODE_RE.fullmatch(name) else "NonAwsError"


def _log(line: dict) -> None:
    print(json.dumps(line, sort_keys=True), flush=True)


def _emit_dropped() -> None:
    _log(
        {
            "_aws": {
                "Timestamp": int(time.time() * 1000),
                "CloudWatchMetrics": [
                    {
                        "Namespace": EMF_NAMESPACE,
                        "Dimensions": [[]],
                        "Metrics": [{"Name": "Dropped", "Unit": "Count"}],
                    }
                ],
            },
            "Dropped": 1,
        }
    )


def _is_attachment(part: EmailMessage) -> bool:
    if part.is_multipart():
        return False
    return part.get_content_disposition() == "attachment" or bool(part.get_filename())


def _attachment_count(msg: EmailMessage) -> int:
    return sum(1 for p in msg.walk() if _is_attachment(p))


def _strip_attachments(part: EmailMessage) -> None:
    if not part.is_multipart():
        return
    kept = [p for p in part.get_payload() if not _is_attachment(p)]
    part.set_payload(kept)
    for child in kept:
        _strip_attachments(child)


def _add_notice(msg: EmailMessage) -> None:
    plain = msg.get_body(("plain",))
    html = msg.get_body(("html",))
    if plain is not None:
        plain.set_content(plain.get_content().rstrip("\n") + "\n\n" + NOTICE + "\n")
    if html is not None:
        html.set_content(html.get_content() + "<p>" + NOTICE + "</p>", subtype="html")
    if plain is None and html is None:
        if msg.is_multipart():
            notice = EmailMessage()
            notice.set_content(NOTICE + "\n")
            msg.attach(notice)
        else:
            msg.set_content(NOTICE + "\n")


def _canonical(addr: str) -> str:
    """Lower-case address with any `+tag` removed from the local part."""
    local, _, domain = addr.strip().lower().rpartition("@")
    return f"{local.partition('+')[0]}@{domain}"


def _verdict(event_status: object, headers: object) -> Optional[str]:
    """One verdict kind from the SES receipt field and every header copy.

    Any FAIL wins. The receipt field (built by SES, not the sender) is
    authoritative when present; otherwise the topmost header copy, which SES
    prepends. None means no verdict at all.
    """
    receipt = (
        event_status.strip().upper()
        if isinstance(event_status, str) and event_status.strip()
        else None
    )
    copies = [h.strip().upper() for h in (headers or []) if isinstance(h, str) and h.strip()]
    if receipt == "FAIL" or "FAIL" in copies:
        return "FAIL"
    if receipt is not None:
        return receipt
    return copies[0] if copies else None


def _verdict_drop(msg: EmailMessage, receipt: dict) -> Optional[str]:
    results = {}
    for kind, key, hdr in (
        ("spam", "spamVerdict", "X-SES-Spam-Verdict"),
        ("virus", "virusVerdict", "X-SES-Virus-Verdict"),
    ):
        value = receipt.get(key)
        status = value.get("status") if isinstance(value, dict) else None
        results[kind] = _verdict(status, [str(h) for h in msg.get_all(hdr, [])])
    if results["spam"] == "FAIL":
        return "spam_fail"
    if results["virus"] == "FAIL":
        return "virus_fail"
    if results["spam"] is None or results["virus"] is None:
        return "verdict_missing"
    return None


def _auth_verdicts(receipt: dict) -> dict:
    """spf / dkim / dmarc statuses from the SES receipt only (never a header)."""
    out = {}
    for kind in ("spf", "dkim", "dmarc"):
        value = receipt.get(f"{kind}Verdict")
        status = value.get("status") if isinstance(value, dict) else None
        status = status.strip().upper() if isinstance(status, str) else ""
        out[kind] = status if re.fullmatch(r"[A-Z_]{1,32}", status) else "UNKNOWN"
    return out


def _drop_reason(msg: EmailMessage, sender_addr: str, from_addr: str) -> Optional[str]:
    if _canonical(from_addr) == _canonical(sender_addr):
        return "self_sender"
    if msg.get(FORWARDED_HEADER) is not None:
        return "already_forwarded"
    if str(msg.get("Return-Path", "")).strip() == "<>":
        return "null_return_path"
    if from_addr.partition("@")[0].lower() in ("mailer-daemon", "postmaster"):
        return "mailer_daemon"
    return None


def _host(addr: str) -> str:
    return addr.strip().lower().rpartition("@")[2].rstrip(".")


def _destination(own_domain: str) -> str:
    param = _env("FWD_DESTINATION_PARAM")
    try:
        value = _client("ssm").get_parameter(Name=param, WithDecryption=True)["Parameter"]["Value"]
    except Exception:
        raise ForwardError("destination_unavailable") from None
    value = value.strip() if isinstance(value, str) else ""
    if not _DEST_RE.fullmatch(value) or _PLACEHOLDER_RE.search(value):
        raise ForwardError("destination_invalid")
    host = _host(value)
    own = own_domain.strip().lower().rstrip(".")
    if host == own or host.endswith("." + own):
        # Forwarding into the forwarded domain would loop through this function.
        raise ForwardError("destination_refused")
    return value


def _clean_name(name: str) -> str:
    return re.sub(r"[\x00-\x1f\x7f]", " ", name).strip()


def _process(message_id: str, state: dict, receipt: dict) -> None:
    bucket = _env("FWD_BUCKET")
    prefix = os.environ.get("FWD_PREFIX", "")
    sender = _env("FWD_SENDER")
    own_domain = _host(sender)

    try:
        raw = _client("s3").get_object(Bucket=bucket, Key=prefix + message_id)["Body"].read()
    except Exception:
        raise ForwardError("raw_mail_unavailable") from None
    state["size_bucket"] = _size_bucket(len(raw))

    try:
        msg = BytesParser(policy=policy.SMTP).parsebytes(raw)
        del raw
        from_header = msg.get("From")
        addresses = from_header.addresses if from_header is not None else ()
        if len(addresses) < 1 or "@" not in addresses[0].addr_spec:
            raise ValueError("no from")
        original = addresses[0]
        state["attachment_count"] = _attachment_count(msg)
    except Exception:
        raise ForwardError("unparsable_mail") from None

    reason = _drop_reason(msg, sender, original.addr_spec)
    if reason is None:
        reason = _verdict_drop(msg, receipt)
    verdicts = _auth_verdicts(receipt)
    if (
        reason is None
        and verdicts["dmarc"] == "FAIL"
        and str(receipt.get("dmarcPolicy", "")).strip().lower() == "reject"
    ):
        reason = "dmarc_reject"
    if reason is not None:
        state.update(outcome="dropped", reason=reason)
        _emit_dropped()
        return

    destination = _destination(own_domain)

    try:
        for name in _REWRITTEN_HEADERS:
            del msg[name]
        display = _clean_name(original.display_name) or "Unknown sender"
        if "FAIL" in verdicts.values():
            display = UNVERIFIED_PREFIX + display
        msg["From"] = Address(display_name=f"{display} via {own_domain}", addr_spec=sender)
        msg["Reply-To"] = Address(addr_spec=original.addr_spec)
        msg[FORWARDED_HEADER] = "1"
        msg[AUTH_HEADER] = (
            f"spf={verdicts['spf']}; dkim={verdicts['dkim']}; dmarc={verdicts['dmarc']}"
        )
        data = msg.as_bytes()
        if len(data) > MAX_SEND_BYTES:
            _strip_attachments(msg)
            _add_notice(msg)
            data = msg.as_bytes()
            state["reason"] = "attachments_removed"
    except Exception:
        raise ForwardError("rewrite_failed") from None

    try:
        _client("ses").send_raw_email(
            Source=sender,
            Destinations=[destination],
            RawMessage={"Data": data},
        )
    except Exception as exc:
        state["error_code"] = _error_code(exc)
        raise ForwardError("send_failed") from None
    state["outcome"] = "forwarded"


def handler(event: dict, context: object) -> dict:
    records = event.get("Records") if isinstance(event, dict) else None
    if not records:
        raise ForwardError("bad_event")
    for record in records:
        try:
            message_id = str(record["ses"]["mail"]["messageId"])
            receipt = record["ses"].get("receipt")
            receipt = receipt if isinstance(receipt, dict) else {}
        except Exception:
            raise ForwardError("bad_event") from None
        if not _ID_RE.fullmatch(message_id):
            raise ForwardError("bad_event")
        state: dict = {
            "message_id": message_id,
            "size_bucket": "unknown",
            "attachment_count": 0,
            "outcome": "failed",
        }
        try:
            _process(message_id, state, receipt)
        except ForwardError as exc:
            # The message is one of the fixed codes above, never mail content.
            state["outcome"] = "failed"
            state["reason"] = str(exc)
            raise
        except BaseException:
            state["outcome"] = "failed"
            raise
        finally:
            _log(state)
    return {"disposition": "CONTINUE"}
