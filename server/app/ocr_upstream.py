"""Configuration and payload validation for the optional pure-OCR proxy."""

from __future__ import annotations

import base64
from dataclasses import dataclass
import logging
import os
from urllib.parse import urlsplit, urlunsplit

from sidecar import ocr_worker

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class OcrUpstream:
    base_url: str
    secret: str
    timeout: float

    @property
    def ocr_url(self) -> str:
        return f"{self.base_url}/api/ocr"

    @property
    def status_url(self) -> str:
        return f"{self.base_url}/api/ocr/status"

    @property
    def headers(self) -> dict[str, str]:
        if not self.secret:
            return {}
        return {"Authorization": f"Bearer {self.secret}", "X-Folven-OCR-Secret": self.secret}


def _env(canonical: str, alias: str) -> str:
    return os.getenv(canonical, "").strip() or os.getenv(alias, "").strip()


def load_upstream() -> OcrUpstream | None:
    raw_url = _env("INKOS_OCR_UPSTREAM_URL", "INKOS_UPSTREAM_OCR_URL")
    if not raw_url:
        return None
    try:
        parts = urlsplit(raw_url)
        if parts.scheme.lower() not in {"http", "https"} or not parts.hostname:
            raise ValueError("expected an http(s) URL with a hostname")
        # Accessing port validates malformed port numbers. Credentials are allowed
        # in environment configuration but are deliberately stripped from requests.
        port = parts.port
        host = parts.hostname
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        netloc = host + (f":{port}" if port is not None else "")
        path = parts.path.rstrip("/")
        for suffix in ("/api/ocr/status", "/api/ocr"):
            if path.endswith(suffix):
                path = path[:-len(suffix)].rstrip("/")
                break
        base_url = urlunsplit((parts.scheme.lower(), netloc, path, "", "")).rstrip("/")
    except (ValueError, UnicodeError) as exc:
        logger.warning("Ignoring invalid OCR upstream URL: %s", exc)
        return None
    try:
        timeout = float(_env("INKOS_OCR_UPSTREAM_TIMEOUT_SECONDS", "INKOS_UPSTREAM_OCR_TIMEOUT") or "15")
    except ValueError:
        logger.warning("Invalid OCR upstream timeout, using 15 seconds")
        timeout = 15.0
    timeout = min(120.0, max(1.0, timeout))
    secret = _env("INKOS_OCR_UPSTREAM_SECRET", "INKOS_UPSTREAM_OCR_SECRET")
    return OcrUpstream(base_url=base_url, secret=secret, timeout=timeout)


def validate_png_base64(encoded: str) -> None:
    """Validate the base64 and PNG IHDR without importing Pillow."""
    value = encoded.removeprefix("data:image/png;base64,")
    try:
        data = base64.b64decode(value, validate=True)
    except (ValueError, base64.binascii.Error) as exc:
        raise ValueError("Invalid OCR image base64") from exc
    if len(data) < 24 or data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        raise ValueError("Expected a PNG image")
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if not (0 < width <= ocr_worker.MAX_IMAGE_EDGE and 0 < height <= ocr_worker.MAX_IMAGE_EDGE):
        raise ValueError("OCR image exceeds the permitted pixel dimensions")
