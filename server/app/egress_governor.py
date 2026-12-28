"""In-process egress governance: rate limiters, concurrency caps, and token-bucket byte shaping."""

import asyncio
from collections import OrderedDict, deque
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, Iterator
from ipaddress import IPv4Address, IPv6Address, ip_address
import math
from threading import Lock
import time
from typing import Any

from anyio import CancelScope
from fastapi import Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from .access_guard import AccessError, raw_user_id
from .config import EgressConfig, egress_config, trusted_proxy_networks


def _parse_ip(raw: str) -> IPv4Address | IPv6Address | None:
    try:
        addr = ip_address(raw.strip())
    except ValueError:
        return None
    if isinstance(addr, IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped
    return addr


def resolve_client_ip(connection: Any) -> str:
    """Extract client IP respecting INKOS_TRUSTED_PROXY_CIDRS."""
    client = getattr(connection, "client", None)
    peer_host = client.host if client and client.host else ""
    if not peer_host:
        return "unknown"
    peer_ip = _parse_ip(peer_host)
    trusted = trusted_proxy_networks()
    if peer_ip is None or not trusted or not any(peer_ip in net for net in trusted):
        return str(peer_ip) if peer_ip is not None else peer_host

    headers = getattr(connection, "headers", None)
    if headers is None:
        return str(peer_ip)

    xff = headers.get("x-forwarded-for")
    if xff is not None:
        if not xff.strip():
            return str(peer_ip)
        for hop in reversed(xff.split(",")):
            hop_ip = _parse_ip(hop)
            if hop_ip is None:
                return str(peer_ip)
            if not any(hop_ip in net for net in trusted):
                return str(hop_ip)
        return str(peer_ip)

    real_ip = _parse_ip(headers.get("x-real-ip", ""))
    return str(real_ip) if real_ip is not None else str(peer_ip)


class RequestRateLimiter:
    """Generalized thread-safe sliding-window rate limiter for per-user or per-IP keys."""

    def __init__(
        self,
        limit: int,
        *,
        window_seconds: float = 60.0,
        code: str = "RATE_LIMITED",
        detail: str = "Rate limit exceeded",
        max_entries: int = 8192,
        clock: Callable[[], float] = time.monotonic,
    ):
        if limit < 1:
            raise ValueError("Rate limit must be a positive integer")
        if window_seconds <= 0:
            raise ValueError("Window seconds must be positive")
        self.limit = limit
        self.window_seconds = float(window_seconds)
        self.code = code
        self.detail = detail
        self.max_entries = max(1, max_entries)
        self.clock = clock
        self._requests: OrderedDict[str, deque[float]] = OrderedDict()
        self._lock = Lock()

    def check(self, key: str) -> None:
        with self._lock:
            now = self.clock()
            cutoff = now - self.window_seconds
            while self._requests and next(iter(self._requests.values()))[-1] <= cutoff:
                self._requests.popitem(last=False)
            requests = self._requests.get(key)
            if requests is None:
                while len(self._requests) >= self.max_entries:
                    self._requests.popitem(last=False)
                requests = deque()
                self._requests[key] = requests
            else:
                while requests and requests[0] <= cutoff:
                    requests.popleft()
            if len(requests) >= self.limit:
                retry_after = max(1, math.ceil(requests[0] + self.window_seconds - now))
                raise AccessError(
                    429,
                    self.code,
                    self.detail,
                    headers={"Retry-After": str(retry_after)},
                    limit_per_min=self.limit,
                    retry_after=retry_after,
                )
            requests.append(now)
            self._requests.move_to_end(key)


class ConcurrencySlot:
    """Idempotent lease for an active stream concurrency slot."""

    def __init__(self, release_fn: Callable[[], None]):
        self._release_fn = release_fn
        self._released = False
        self._lock = Lock()

    def release(self) -> None:
        with self._lock:
            if self._released:
                return
            self._released = True
        self._release_fn()

    def __enter__(self) -> "ConcurrencySlot":
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.release()


class _NoopSlot(ConcurrencySlot):
    def __init__(self) -> None:
        super().__init__(lambda: None)


NOOP_SLOT = _NoopSlot()


class StreamConcurrencyLimiter:
    """Non-blocking per-key active stream concurrency cap."""

    def __init__(
        self,
        max_concurrent: int,
        *,
        code: str = "STREAM_CONCURRENCY_LIMITED",
        detail: str = "Too many concurrent streams",
        retry_after: int = 2,
    ):
        if max_concurrent < 1:
            raise ValueError("max_concurrent must be a positive integer")
        self.max_concurrent = max_concurrent
        self.code = code
        self.detail = detail
        self.retry_after = max(1, retry_after)
        self._active: dict[str, int] = {}
        self._lock = Lock()

    def active_count(self, key: str) -> int:
        with self._lock:
            return self._active.get(key, 0)

    def acquire(self, key: str) -> ConcurrencySlot:
        with self._lock:
            current = self._active.get(key, 0)
            if current >= self.max_concurrent:
                raise AccessError(
                    429,
                    self.code,
                    self.detail,
                    headers={"Retry-After": str(self.retry_after)},
                    max_concurrent=self.max_concurrent,
                    retry_after=self.retry_after,
                )
            self._active[key] = current + 1

        def _release() -> None:
            with self._lock:
                remaining = self._active.get(key, 0) - 1
                if remaining > 0:
                    self._active[key] = remaining
                else:
                    self._active.pop(key, None)

        return ConcurrencySlot(_release)


class AsyncTokenBucket:
    """Async token bucket that computes pacing delays under a fast lock and sleeps outside it."""

    def __init__(
        self,
        rate_bytes_per_sec: float,
        burst_bytes: float,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ):
        self.rate = float(rate_bytes_per_sec)
        self.burst = float(max(1.0, burst_bytes))
        self.clock = clock
        self._sleep = sleep
        self._tokens = self.burst
        self._last_refill = clock()
        self._lock = Lock()

    async def consume(self, n_bytes: int) -> None:
        if n_bytes <= 0 or self.rate <= 0:
            return
        with self._lock:
            now = self.clock()
            elapsed = max(0.0, now - self._last_refill)
            self._tokens = min(self.burst, self._tokens + elapsed * self.rate)
            self._last_refill = now
            self._tokens -= n_bytes
            wait = 0.0 if self._tokens >= 0.0 else (-self._tokens) / self.rate
        if wait > 0.0:
            try:
                await self._sleep(wait)
            except BaseException:
                with self._lock:
                    self._tokens = min(self.burst, self._tokens + n_bytes)
                raise


class HierarchicalByteShaper:
    """Enforces a global bulk egress cap and a per-stream ceiling while yielding chunks smoothly."""

    def __init__(
        self,
        global_bytes_per_sec: float,
        stream_bytes_per_sec: float,
        *,
        global_burst_bytes: float,
        stream_burst_bytes: float,
        chunk_bytes: int = 16 * 1024,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ):
        self.global_bytes_per_sec = float(global_bytes_per_sec)
        self.stream_bytes_per_sec = float(stream_bytes_per_sec)
        self.global_burst_bytes = float(global_burst_bytes)
        self.stream_burst_bytes = float(stream_burst_bytes)
        self.chunk_bytes = max(1024, int(chunk_bytes))
        self.clock = clock
        self._sleep = sleep
        self.global_bucket = (
            AsyncTokenBucket(self.global_bytes_per_sec, self.global_burst_bytes, clock=clock, sleep=sleep)
            if self.global_bytes_per_sec > 0
            else None
        )

    def _new_stream_bucket(self, rate_override: float | None = None) -> AsyncTokenBucket | None:
        rate = self.stream_bytes_per_sec if rate_override is None else float(rate_override)
        if rate <= 0:
            return None
        burst = min(self.stream_burst_bytes, max(float(self.chunk_bytes), rate))
        return AsyncTokenBucket(rate, burst, clock=self.clock, sleep=self._sleep)

    async def shape_async(
        self,
        chunks: AsyncIterable[bytes],
        *,
        stream_rate_override: float | None = None,
    ) -> AsyncIterator[bytes]:
        stream_bucket = self._new_stream_bucket(stream_rate_override)
        slice_size = self.chunk_bytes
        try:
            async for chunk in chunks:
                if not chunk:
                    continue
                view = memoryview(chunk)
                offset = 0
                total = len(view)
                while offset < total:
                    piece = bytes(view[offset:min(offset + slice_size, total)])
                    offset += len(piece)
                    if stream_bucket is not None:
                        await stream_bucket.consume(len(piece))
                    if self.global_bucket is not None:
                        await self.global_bucket.consume(len(piece))
                    yield piece
        finally:
            aclose = getattr(chunks, "aclose", None)
            if callable(aclose):
                with CancelScope(shield=True):
                    await aclose()


class GovernedStreamingResponse(StreamingResponse):
    """StreamingResponse that guarantees immediate body_iterator.aclose() and slot release on disconnect."""

    def __init__(self, *args, slot: ConcurrencySlot | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self._slot = slot

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            aclose = getattr(self.body_iterator, "aclose", None)
            if callable(aclose):
                with CancelScope(shield=True):
                    await aclose()
            if self._slot is not None:
                self._slot.release()


class PacedJSONResponse(JSONResponse):
    """JSONResponse subclass that paces body delivery through EgressGovernor without re-encoding."""

    def __init__(
        self,
        response: JSONResponse,
        governor: "EgressGovernor",
        *,
        slot: ConcurrencySlot | None = None,
        stream_rate_override: float | None = None,
    ):
        self.status_code = response.status_code
        self.media_type = response.media_type
        self.background = response.background
        self.body = response.body
        self.raw_headers = list(response.raw_headers)
        self._governor = governor
        self._slot = slot
        self._stream_rate_override = stream_rate_override

    async def __call__(self, scope, receive, send) -> None:
        await send({
            "type": "http.response.start",
            "status": self.status_code,
            "headers": self.raw_headers,
        })
        if scope.get("method") == "HEAD":
            if self._slot is not None:
                self._slot.release()
            await send({"type": "http.response.body", "body": b"", "more_body": False})
        else:
            async for chunk in self._governor.shape_bytes(
                bytes(self.body), slot=self._slot, stream_rate_override=self._stream_rate_override,
            ):
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
            await send({"type": "http.response.body", "body": b"", "more_body": False})
        if self.background is not None:
            await self.background()


class EgressGovernor:
    """Unified in-process egress governor combining rate limits, concurrency caps, and shaping."""

    def __init__(
        self,
        config: EgressConfig | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ):
        self.config = config or egress_config()
        self.clock = clock
        self._sleep = sleep

        self.proxy_rate_limiter = RequestRateLimiter(
            self.config.proxy_rate_limit_per_min,
            code="PROXY_RATE_LIMITED",
            detail="External stream request rate limit exceeded",
            clock=clock,
        )
        self.pptx_rate_limiter = RequestRateLimiter(
            self.config.pptx_rate_limit_per_min,
            code="PPTX_RATE_LIMITED",
            detail="Presentation conversion rate limit exceeded",
            clock=clock,
        )
        self.blob_rate_limiter = RequestRateLimiter(
            self.config.blob_rate_limit_per_min,
            code="BLOB_RATE_LIMITED",
            detail="Blob download rate limit exceeded",
            clock=clock,
        )
        self.share_rate_limiter = RequestRateLimiter(
            self.config.share_rate_limit_per_min,
            code="SHARE_RATE_LIMITED",
            detail="Share endpoint rate limit exceeded",
            clock=clock,
        )
        self.sync_rate_limiter = RequestRateLimiter(
            self.config.sync_rate_limit_per_min,
            code="SYNC_RATE_LIMITED",
            detail="Sync request rate limit exceeded",
            clock=clock,
        )

        self.proxy_concurrency = StreamConcurrencyLimiter(
            self.config.proxy_max_concurrent,
            code="PROXY_CONCURRENCY_LIMITED",
            detail="Too many concurrent external streams",
        )
        self.blob_concurrency = StreamConcurrencyLimiter(
            self.config.blob_max_concurrent,
            code="BLOB_CONCURRENCY_LIMITED",
            detail="Too many concurrent downloads",
        )
        self.pptx_concurrency = StreamConcurrencyLimiter(
            self.config.pptx_max_concurrent,
            code="PPTX_CONCURRENCY_LIMITED",
            detail="Too many concurrent presentation conversions",
        )

        self.shaper = HierarchicalByteShaper(
            self.config.bulk_bytes_per_sec,
            self.config.stream_bytes_per_sec,
            global_burst_bytes=self.config.burst_bytes,
            stream_burst_bytes=self.config.stream_burst_bytes,
            chunk_bytes=self.config.chunk_bytes,
            clock=clock,
            sleep=sleep,
        )

    @property
    def enabled(self) -> bool:
        return self.config.enabled

    @property
    def should_shape_blobs(self) -> bool:
        return self.config.enabled and self.config.shape_local_blobs

    @staticmethod
    def user_key(account: str) -> str:
        return f"user:{raw_user_id(account)}"

    @staticmethod
    def caller_key(request: Request, account: str | None = None) -> str:
        if account:
            return f"user:{raw_user_id(account)}"
        return f"ip:{resolve_client_ip(request)}"

    def check_proxy_rate_limit(self, account: str) -> None:
        if self.enabled:
            self.proxy_rate_limiter.check(self.user_key(account))

    def acquire_proxy_slot(self, account: str) -> ConcurrencySlot:
        if not self.enabled:
            return NOOP_SLOT
        return self.proxy_concurrency.acquire(self.user_key(account))

    def check_pptx_rate_limit(self, account: str) -> None:
        if self.enabled:
            self.pptx_rate_limiter.check(self.user_key(account))

    def acquire_pptx_slot(self, account: str) -> ConcurrencySlot:
        if not self.enabled:
            return NOOP_SLOT
        return self.pptx_concurrency.acquire(self.user_key(account))

    def check_blob_rate_limit(self, key: str) -> None:
        if self.enabled:
            self.blob_rate_limiter.check(key)

    def acquire_blob_slot(self, key: str) -> ConcurrencySlot:
        if not self.enabled:
            return NOOP_SLOT
        return self.blob_concurrency.acquire(key)

    def check_share_rate_limit(self, key: str) -> None:
        if self.enabled:
            self.share_rate_limiter.check(key)

    def check_sync_rate_limit(self, account: str) -> None:
        if self.enabled:
            self.sync_rate_limiter.check(self.user_key(account))

    def shape_async_stream(
        self,
        chunks: AsyncIterable[bytes],
        *,
        slot: ConcurrencySlot | None = None,
        on_close: Callable[[], Awaitable[None]] | None = None,
        stream_rate_override: float | None = None,
    ) -> AsyncIterator[bytes]:
        async def _generator() -> AsyncIterator[bytes]:
            source = (
                self.shaper.shape_async(chunks, stream_rate_override=stream_rate_override)
                if self.enabled
                else chunks
            )
            try:
                async for piece in source:
                    yield piece
            finally:
                try:
                    for iterator in (source, chunks):
                        aclose = getattr(iterator, "aclose", None)
                        if callable(aclose):
                            with CancelScope(shield=True):
                                await aclose()
                    if on_close is not None:
                        with CancelScope(shield=True):
                            await on_close()
                finally:
                    if slot is not None:
                        slot.release()

        return _generator()

    def streaming_response(
        self,
        chunks: AsyncIterable[bytes],
        *,
        status_code: int = 200,
        headers: dict[str, str] | None = None,
        media_type: str | None = None,
        background=None,
        slot: ConcurrencySlot | None = None,
        on_close: Callable[[], Awaitable[None]] | None = None,
        stream_rate_override: float | None = None,
    ) -> GovernedStreamingResponse:
        return GovernedStreamingResponse(
            self.shape_async_stream(
                chunks,
                slot=slot,
                on_close=on_close,
                stream_rate_override=stream_rate_override,
            ),
            status_code=status_code,
            headers=headers,
            media_type=media_type,
            background=background,
            slot=slot,
        )

    def shape_sync_stream(
        self,
        chunks: Iterator[bytes],
        *,
        slot: ConcurrencySlot | None = None,
        stream_rate_override: float | None = None,
    ) -> AsyncIterator[bytes]:
        async def _raw_chunks() -> AsyncIterator[bytes]:
            iterator = iter(chunks)
            try:
                while True:
                    chunk = await run_in_threadpool(next, iterator, None)
                    if chunk is None:
                        break
                    yield chunk
            finally:
                close_fn = getattr(iterator, "close", None)
                if callable(close_fn):
                    await run_in_threadpool(close_fn)

        return self.shape_async_stream(
            _raw_chunks(),
            slot=slot,
            stream_rate_override=stream_rate_override,
        )

    def shape_bytes(
        self,
        data: bytes,
        *,
        slot: ConcurrencySlot | None = None,
        stream_rate_override: float | None = None,
    ) -> AsyncIterator[bytes]:
        async def _single() -> AsyncIterator[bytes]:
            if data:
                yield data

        return self.shape_async_stream(
            _single(),
            slot=slot,
            stream_rate_override=stream_rate_override,
        )

    def govern_response(self, response: Response, *, slot: ConcurrencySlot | None = None) -> Response:
        if isinstance(response, GovernedStreamingResponse):
            return response
        if isinstance(response, StreamingResponse):
            governed = GovernedStreamingResponse(
                response.body_iterator,
                status_code=response.status_code,
                media_type=response.media_type,
                background=response.background,
                slot=slot,
            )
            governed.raw_headers = list(response.raw_headers)
            return governed
        if slot is not None:
            slot.release()
        return response

    def pace_response(
        self,
        response: Response,
        *,
        slot: ConcurrencySlot | None = None,
        stream_rate_override: float | None = None,
    ) -> Response:
        if (
            not self.enabled
            or isinstance(response, StreamingResponse)
            or response.status_code in (204, 304)
            or not getattr(response, "body", None)
        ):
            if slot is not None:
                slot.release()
            return response

        if isinstance(response, JSONResponse):
            return PacedJSONResponse(
                response, self, slot=slot, stream_rate_override=stream_rate_override,
            )
        body = bytes(response.body)
        headers = {k: v for k, v in response.headers.items()}
        headers.setdefault("content-length", str(len(body)))
        return GovernedStreamingResponse(
            self.shape_bytes(body, slot=slot, stream_rate_override=stream_rate_override),
            status_code=response.status_code,
            media_type=response.media_type,
            headers=headers,
            background=response.background,
            slot=slot,
        )
