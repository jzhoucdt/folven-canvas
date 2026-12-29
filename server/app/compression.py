"""Content-aware ASGI gzip response compression middleware."""

from __future__ import annotations

import gzip
import os
import re
import zlib

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

DEFAULT_GZIP_MINIMUM_SIZE = 512
DEFAULT_GZIP_LEVEL = 6
_SKIP_STATUS_CODES = frozenset({204, 206, 304})
_SHARE_BLOB_PATH_RE = re.compile(r"^/api/share/[^/]+/blobs(?:/|$)")


def accepts_gzip(accept_encoding: str) -> bool:
    """Return True when the HTTP Accept-Encoding header permits gzip."""
    qualities: dict[str, float] = {}
    for entry in accept_encoding.split(","):
        coding, *parameters = entry.strip().lower().split(";")
        quality = 1.0
        for parameter in parameters:
            name, _, value = parameter.strip().partition("=")
            if name.strip() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        qualities[coding.strip()] = quality
    return 0 < qualities.get("gzip", qualities.get("*", 0)) <= 1


def configured_gzip_level(default: int = DEFAULT_GZIP_LEVEL) -> int:
    """Read gzip compression level from INKOS_GZIP_LEVEL (clamped to 1..9)."""
    raw = os.environ.get("INKOS_GZIP_LEVEL")
    if raw is None or not raw.strip():
        return default
    try:
        level = int(raw.strip())
    except ValueError:
        return default
    return max(1, min(9, level))


def configured_gzip_minimum_size(default: int = DEFAULT_GZIP_MINIMUM_SIZE) -> int:
    """Read minimum response size threshold from INKOS_GZIP_MIN_BYTES."""
    raw = os.environ.get("INKOS_GZIP_MIN_BYTES")
    if raw is None or not raw.strip():
        return default
    try:
        minimum_size = int(raw.strip())
    except ValueError:
        return default
    return max(0, minimum_size)


def _is_skipped_path(path: str) -> bool:
    return path.startswith("/api/blobs/") or bool(_SHARE_BLOB_PATH_RE.match(path))


_COMPRESSIBLE_MEDIA_TYPES = frozenset({
    "application/javascript",
    "application/x-javascript",
    "application/json",
    "application/manifest+json",
    "application/wasm",
    "application/x-ndjson",
    "application/xhtml+xml",
    "application/xml",
    "image/svg+xml",
})


def _is_compressible_media_type(content_type: str | None) -> bool:
    if not content_type:
        return False
    media_type = content_type.split(";", 1)[0].strip().lower()
    if not media_type or media_type == "text/event-stream":
        return False
    if media_type.startswith("text/") or media_type in _COMPRESSIBLE_MEDIA_TYPES:
        return True
    return media_type.endswith(("+json", "+xml"))


def _weaken_etag(headers: MutableHeaders) -> None:
    etag = headers.get("etag")
    if etag and not etag.startswith("W/"):
        headers["etag"] = f"W/{etag}"


class ContentAwareGZipMiddleware:
    """Pure ASGI gzip middleware compressing JSON and text/* responses safely."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        minimum_size: int = DEFAULT_GZIP_MINIMUM_SIZE,
        compresslevel: int = DEFAULT_GZIP_LEVEL,
    ) -> None:
        self.app = app
        self.minimum_size = max(0, int(minimum_size))
        self.compresslevel = max(1, min(9, int(compresslevel)))

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method", "")).upper()
        path = str(scope.get("path", ""))
        if method == "HEAD" or _is_skipped_path(path):
            await self.app(scope, receive, send)
            return

        request_headers = Headers(scope=scope)
        accept_encoding = ", ".join(request_headers.getlist("accept-encoding"))
        client_accepts_gzip = accepts_gzip(accept_encoding)

        responder = _GZipResponder(
            send,
            minimum_size=self.minimum_size,
            compresslevel=self.compresslevel,
            client_accepts_gzip=client_accepts_gzip,
        )
        await self.app(scope, receive, responder)


class _GZipResponder:
    def __init__(
        self,
        send: Send,
        *,
        minimum_size: int,
        compresslevel: int,
        client_accepts_gzip: bool,
    ) -> None:
        self.send = send
        self.minimum_size = minimum_size
        self.compresslevel = compresslevel
        self.client_accepts_gzip = client_accepts_gzip
        self.initial_message: Message | None = None
        self.passthrough = False
        self.started = False
        self.streaming_gzip = False
        self.buffer = bytearray()
        self.compressor: zlib._Compress | None = None

    async def __call__(self, message: Message) -> None:
        message_type = message["type"]
        if message_type == "http.response.start":
            await self._handle_start(message)
            return
        if message_type == "http.response.body":
            await self._handle_body(message)
            return
        await self.send(message)

    async def _handle_start(self, message: Message) -> None:
        status = int(message.get("status", 200))
        headers = MutableHeaders(raw=list(message.get("headers", ())))
        if (
            status < 200
            or status in _SKIP_STATUS_CODES
            or "content-encoding" in headers
            or "content-range" in headers
            or not _is_compressible_media_type(headers.get("content-type"))
        ):
            self.passthrough = True
            self.started = True
            await self.send(message)
            return

        headers.add_vary_header("Accept-Encoding")
        updated_message: Message = {**message, "headers": headers.raw}

        if not self.client_accepts_gzip:
            self.passthrough = True
            self.started = True
            await self.send(updated_message)
            return

        content_length_raw = headers.get("content-length")
        if content_length_raw is not None:
            try:
                if int(content_length_raw) < self.minimum_size:
                    self.passthrough = True
                    self.started = True
                    await self.send(updated_message)
                    return
            except ValueError:
                pass

        self.initial_message = updated_message

    async def _handle_body(self, message: Message) -> None:
        if self.passthrough:
            await self.send(message)
            return

        chunk = message.get("body", b"")
        more_body = bool(message.get("more_body", False))

        if not self.started:
            assert self.initial_message is not None
            if chunk:
                self.buffer.extend(chunk)
            if not more_body:
                self.started = True
                raw_body = bytes(self.buffer)
                self.buffer.clear()
                if len(raw_body) < self.minimum_size:
                    await self.send(self.initial_message)
                    await self.send({"type": "http.response.body", "body": raw_body, "more_body": False})
                    return
                compressed = gzip.compress(raw_body, compresslevel=self.compresslevel, mtime=0)
                headers = MutableHeaders(raw=list(self.initial_message.get("headers", ())))
                headers["content-encoding"] = "gzip"
                headers["content-length"] = str(len(compressed))
                headers.add_vary_header("Accept-Encoding")
                _weaken_etag(headers)
                await self.send({**self.initial_message, "headers": headers.raw})
                await self.send({"type": "http.response.body", "body": compressed, "more_body": False})
                return

            if len(self.buffer) >= self.minimum_size:
                self.started = True
                self.streaming_gzip = True
                self.compressor = zlib.compressobj(
                    level=self.compresslevel,
                    method=zlib.DEFLATED,
                    wbits=16 + zlib.MAX_WBITS,
                )
                headers = MutableHeaders(raw=list(self.initial_message.get("headers", ())))
                if "content-length" in headers:
                    del headers["content-length"]
                headers["content-encoding"] = "gzip"
                headers.add_vary_header("Accept-Encoding")
                _weaken_etag(headers)
                await self.send({**self.initial_message, "headers": headers.raw})
                compressed = self.compressor.compress(bytes(self.buffer))
                self.buffer.clear()
                if compressed:
                    await self.send({"type": "http.response.body", "body": compressed, "more_body": True})
            return

        if self.streaming_gzip:
            assert self.compressor is not None
            compressed = self.compressor.compress(chunk) if chunk else b""
            if not more_body:
                compressed += self.compressor.flush(zlib.Z_FINISH)
            if compressed or not more_body:
                await self.send({"type": "http.response.body", "body": compressed, "more_body": more_body})
            return

        await self.send(message)
