"""Unit and integration tests for the application-level egress governor."""

import asyncio
import hashlib
import time
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest

from server.app.access_guard import AccessError
from server.app.config import egress_config
from server.app.db import Database
from server.app.egress_governor import (
    HierarchicalByteShaper,
    RequestRateLimiter,
    StreamConcurrencyLimiter,
)
from server.app.main import create_app, token_digest


OWNER = {"Authorization": "Bearer owner-token"}
USER = {"Authorization": "Bearer user-token"}
PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
PPTX_BYTES = b"PK\x03\x04\x00fixture-pptx"


def _access(role: str = "owner") -> dict:
    return {
        "role": role,
        "status": "active",
        "entitlements": {"inkos": True, "dailyos": True, "ocr": True},
        "storage_quota_bytes": 10 * 1024 * 1024,
        "dailyos_used_bytes": 0,
        "max_file_bytes": 10 * 1024 * 1024,
    }


def _db(tmp_path) -> Database:
    return Database(f"sqlite:///{tmp_path / 'sync.db'}")


def _seed_sessions(db: Database) -> None:
    db.initialize()
    now = int(time.time())
    db.put_session(token_digest("owner-token"), "owner", now + 3600, now)
    db.put_session(token_digest("user-token"), "user", now + 3600, now)


# ---------------------------------------------------------------------------
# Unit tests: config profiles, rate limiter, concurrency limiter, byte shaper
# ---------------------------------------------------------------------------


def test_egress_config_profiles_r2_vs_origin_only(monkeypatch):
    for key in (
        "INKOS_EGRESS_PROFILE",
        "INKOS_EGRESS_ENABLED",
        "INKOS_EGRESS_LINK_BYTES_PER_SEC",
        "INKOS_EGRESS_BULK_BYTES_PER_SEC",
        "INKOS_EGRESS_STREAM_BYTES_PER_SEC",
        "INKOS_EGRESS_SHAPE_LOCAL_BLOBS",
        "INKOS_MEDIA_STORAGE_BACKEND",
        "INKOS_MEDIA_STORAGE_FACTORY",
    ):
        monkeypatch.delenv(key, raising=False)

    origin = egress_config(media_backend="local")
    assert origin.enabled is True
    assert origin.profile == "origin_only"
    assert origin.shape_local_blobs is True
    assert origin.bulk_bytes_per_sec < origin.link_bytes_per_sec
    assert origin.stream_bytes_per_sec <= origin.bulk_bytes_per_sec

    r2 = egress_config(media_backend="s3")
    assert r2.enabled is True
    assert r2.profile == "r2"
    assert r2.shape_local_blobs is False
    assert r2.bulk_bytes_per_sec < r2.link_bytes_per_sec
    assert r2.stream_bytes_per_sec <= r2.bulk_bytes_per_sec

    monkeypatch.setenv("INKOS_EGRESS_PROFILE", "r2")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "200000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "100000")
    custom = egress_config(media_backend="local")
    assert custom.profile == "r2"
    assert custom.bulk_bytes_per_sec == 200_000
    assert custom.stream_bytes_per_sec == 100_000
    assert custom.shape_local_blobs is False


def test_request_rate_limiter_sliding_window_and_retry_after():
    now = [1000.0]
    limiter = RequestRateLimiter(2, window_seconds=60.0, code="TEST_LIMIT", detail="Too many", clock=lambda: now[0])

    limiter.check("user:alice")
    now[0] += 10.0
    limiter.check("user:alice")
    now[0] += 5.0

    with pytest.raises(AccessError) as exc_info:
        limiter.check("user:alice")
    err = exc_info.value
    assert err.status == 429
    assert err.body["code"] == "TEST_LIMIT"
    assert err.headers == {"Retry-After": "45"}

    # Different key is unaffected.
    limiter.check("user:bob")

    # Advancing past the oldest entry allows the next request.
    now[0] = 1060.1
    limiter.check("user:alice")


def test_stream_concurrency_limiter_acquire_limit_and_idempotent_release():
    limiter = StreamConcurrencyLimiter(2, code="TOO_MANY", detail="Cap reached", retry_after=3)
    slot1 = limiter.acquire("user:alice")
    slot2 = limiter.acquire("user:alice")
    assert limiter.active_count("user:alice") == 2

    with pytest.raises(AccessError) as exc_info:
        limiter.acquire("user:alice")
    assert exc_info.value.status == 429
    assert exc_info.value.headers == {"Retry-After": "3"}

    # Independent user still succeeds.
    slot_bob = limiter.acquire("user:bob")
    assert limiter.active_count("user:bob") == 1

    # Release is idempotent and immediately frees capacity.
    slot1.release()
    slot1.release()
    assert limiter.active_count("user:alice") == 1
    slot3 = limiter.acquire("user:alice")
    assert limiter.active_count("user:alice") == 2

    slot2.release()
    slot3.release()
    slot_bob.release()
    assert limiter.active_count("user:alice") == 0
    assert limiter.active_count("user:bob") == 0


def test_hierarchical_byte_shaper_enforces_per_stream_and_global_caps():
    async def run():
        # Per-stream cap: 100 KB/s, Global cap: 150 KB/s.
        # Two concurrent 64 KB streams (128 KB total) with 16 KB burst:
        # Global budget must pace total transfer to >= (128 - 16) / 150 ~= 0.74s.
        # Single 64 KB stream with 16 KB burst must take >= (64 - 16) / 100 = 0.48s.
        shaper = HierarchicalByteShaper(
            global_bytes_per_sec=150_000,
            stream_bytes_per_sec=100_000,
            global_burst_bytes=16_000,
            stream_burst_bytes=16_000,
            chunk_bytes=8_000,
        )

        async def source(size: int):
            yield b"x" * size

        t0 = time.monotonic()
        received = bytearray()
        async for chunk in shaper.shape_async(source(64_000)):
            assert len(chunk) <= 8_000
            received.extend(chunk)
        single_elapsed = time.monotonic() - t0
        assert len(received) == 64_000
        assert single_elapsed >= 0.40

        # Fresh shaper for two concurrent streams sharing the global bucket.
        shaper2 = HierarchicalByteShaper(
            global_bytes_per_sec=150_000,
            stream_bytes_per_sec=120_000,
            global_burst_bytes=16_000,
            stream_burst_bytes=16_000,
            chunk_bytes=8_000,
        )

        async def consume_one() -> int:
            total = 0
            async for chunk in shaper2.shape_async(source(64_000)):
                total += len(chunk)
            return total

        t1 = time.monotonic()
        a, b = await asyncio.gather(consume_one(), consume_one())
        concurrent_elapsed = time.monotonic() - t1
        assert a == 64_000 and b == 64_000
        # 128 KB total minus 16 KB global burst at 150 KB/s => ~0.746s minimum.
        assert concurrent_elapsed >= 0.65

    asyncio.run(run())


# ---------------------------------------------------------------------------
# Integration tests: WebDAV, Baidu Netdisk, PPTX, Blobs, Share, Sync
# ---------------------------------------------------------------------------


def test_webdav_stream_shaping_range_rate_limit_concurrency_and_disconnect(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_INTEGRATION_SECRET", "fixture-secret")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "120000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "80000")
    monkeypatch.setenv("INKOS_EGRESS_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_CHUNK_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_PROXY_RATE_LIMIT_PER_MIN", "3")
    monkeypatch.setenv("INKOS_EGRESS_PROXY_MAX_CONCURRENT", "1")

    payload = b"0123456789abcdef" * 2048  # 32 KiB
    closed_streams = []

    class TrackedAsyncStream(httpx.AsyncByteStream):
        def __init__(self, data: bytes):
            self._data = data

        async def __aiter__(self):
            for offset in range(0, len(self._data), 4096):
                yield self._data[offset:offset + 4096]

        async def aclose(self):
            closed_streams.append(True)

    async def webdav_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "PROPFIND":
            return httpx.Response(207, text="<d:multistatus xmlns:d='DAV:'/>")
        range_hdr = request.headers.get("range")
        if range_hdr == "bytes=10-19":
            return httpx.Response(
                206,
                stream=TrackedAsyncStream(payload[10:20]),
                headers={
                    "Content-Type": "video/mp4",
                    "Content-Range": f"bytes 10-19/{len(payload)}",
                    "Content-Length": "10",
                    "Accept-Ranges": "bytes",
                },
            )
        return httpx.Response(
            200,
            stream=TrackedAsyncStream(payload),
            headers={"Content-Type": "video/mp4", "Content-Length": str(len(payload)), "Accept-Ranges": "bytes"},
        )

    db = _db(tmp_path)
    _seed_sessions(db)
    app = create_app(
        db,
        blob_dir=tmp_path / "blobs",
        require_auth=True,
        access_transport=lambda uid: _access("owner" if uid == "owner" else "user"),
        webdav_transport=httpx.MockTransport(webdav_handler),
    )

    with TestClient(app) as client:
        conn = client.post(
            "/api/integrations/webdav/connections",
            headers=OWNER,
            json={"label": "Drive", "base_url": "https://dav.example.test/root", "username": "u", "password": "p"},
        )
        assert conn.status_code == 201
        conn_id = conn.json()["id"]

        # 1) Full stream is shaped within per-stream cap (32 KiB - 8 KiB burst at 80 KB/s => >= 0.25s).
        t0 = time.monotonic()
        r1 = client.get(f"/api/integrations/webdav/{conn_id}/stream", params={"path": "/video.mp4"}, headers=OWNER)
        elapsed = time.monotonic() - t0
        assert r1.status_code == 200
        assert r1.content == payload
        assert elapsed >= 0.22
        assert app.state.egress_governor.proxy_concurrency.active_count("user:owner") == 0

        # 2) Range / 206 semantics preserved.
        r2 = client.get(
            f"/api/integrations/webdav/{conn_id}/stream",
            params={"path": "/video.mp4"},
            headers={**OWNER, "Range": "bytes=10-19"},
        )
        assert r2.status_code == 206
        assert r2.content == payload[10:20]
        assert r2.headers["content-range"] == f"bytes 10-19/{len(payload)}"

        # 3) Concurrency cap returns 429 + Retry-After when a slot is held.
        held_slot = app.state.egress_governor.acquire_proxy_slot("owner")
        try:
            r3 = client.get(f"/api/integrations/webdav/{conn_id}/stream", params={"path": "/video.mp4"}, headers=OWNER)
            assert r3.status_code == 429
            assert int(r3.headers["retry-after"]) >= 1
        finally:
            held_slot.release()

        # 4) Exceeding per-user request rate limit (3/min) returns 429 + Retry-After.
        r4 = client.get(f"/api/integrations/webdav/{conn_id}/stream", params={"path": "/video.mp4"}, headers=OWNER)
        assert r4.status_code == 429
        assert int(r4.headers["retry-after"]) >= 1

    # 5) Client disconnect mid-stream immediately releases concurrency slot and closes upstream.
    closed_before = len(closed_streams)

    async def exercise_disconnect():
        app.state.egress_governor.proxy_rate_limiter._requests.clear()
        active_during_stream = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            if message["type"] == "http.response.body" and message.get("body"):
                active_during_stream.append(app.state.egress_governor.proxy_concurrency.active_count("user:owner"))
                raise asyncio.CancelledError

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": f"/api/integrations/webdav/{conn_id}/stream",
            "raw_path": f"/api/integrations/webdav/{conn_id}/stream".encode(),
            "query_string": b"path=/video.mp4",
            "headers": [(b"authorization", b"Bearer owner-token")],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
        with pytest.raises(asyncio.CancelledError):
            await app(scope, receive, send)
        assert active_during_stream == [1]
        assert app.state.egress_governor.proxy_concurrency.active_count("user:owner") == 0
        assert len(closed_streams) > closed_before

    asyncio.run(exercise_disconnect())


def test_baidu_stream_and_download_shaping_range_rate_limit_and_disconnect(tmp_path, monkeypatch):
    from server.app.integrations import baidu_netdisk

    monkeypatch.setattr(baidu_netdisk, "_DLINK_CACHE", {})
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_INTEGRATION_SECRET", "fixture-secret")
    monkeypatch.setenv("BAIDU_NETDISK_APP_KEY", "k")
    monkeypatch.setenv("BAIDU_NETDISK_SECRET_KEY", "s")
    monkeypatch.setenv("BAIDU_NETDISK_REDIRECT_URI", "https://ink.example.test/cb")
    monkeypatch.setenv("BAIDU_NETDISK_OWNER_ONLY", "true")
    monkeypatch.setenv("BAIDU_WEB_STREAM_PROXY_MODE", "owner_only")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "120000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "80000")
    monkeypatch.setenv("INKOS_EGRESS_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_CHUNK_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_PROXY_RATE_LIMIT_PER_MIN", "3")
    monkeypatch.setenv("INKOS_EGRESS_PROXY_MAX_CONCURRENT", "1")

    payload = b"B" * 32768  # 32 KiB
    closed_streams = []

    class TrackedAsyncStream(httpx.AsyncByteStream):
        def __init__(self, data: bytes):
            self._data = data

        async def __aiter__(self):
            for offset in range(0, len(self._data), 4096):
                yield self._data[offset:offset + 4096]

        async def aclose(self):
            closed_streams.append(True)

    async def baidu_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={
                "access_token": "tok", "refresh_token": "ref", "scope": "basic,netdisk", "expires_in": 3600,
            })
        if request.url.path.endswith("/nas"):
            return httpx.Response(200, json={"netdisk_name": "Owner", "vip_type": 2})
        if request.url.path.endswith("/multimedia"):
            return httpx.Response(200, json={"list": [{
                "dlink": "https://d.pcs.baidu.com/file.mp4", "server_filename": "movie.mp4", "size": len(payload),
            }]})
        if request.url.host == "d.pcs.baidu.com":
            if request.headers.get("range"):
                return httpx.Response(
                    206,
                    stream=TrackedAsyncStream(payload[:16]),
                    headers={
                        "Content-Type": "video/mp4",
                        "Content-Range": f"bytes 0-15/{len(payload)}",
                        "Content-Length": "16",
                        "Accept-Ranges": "bytes",
                    },
                )
            return httpx.Response(
                200,
                stream=TrackedAsyncStream(payload),
                headers={"Content-Type": "video/mp4", "Content-Length": str(len(payload)), "Accept-Ranges": "bytes"},
            )
        raise AssertionError(f"Unexpected URL {request.url}")

    db = _db(tmp_path)
    _seed_sessions(db)
    app = create_app(
        db,
        blob_dir=tmp_path / "blobs",
        require_auth=True,
        access_transport=lambda uid: _access("owner" if uid == "owner" else "user"),
        baidu_transport=httpx.MockTransport(baidu_handler),
    )

    with TestClient(app) as client:
        auth_url = client.get("/api/integrations/baidu/auth-url", headers=OWNER).json()["auth_url"]
        state = parse_qs(urlsplit(auth_url).query)["state"][0]
        assert client.get("/api/integrations/baidu/callback", params={"code": "c", "state": state}).status_code == 200

        # 1) Shaped stream stays within per-stream cap.
        t0 = time.monotonic()
        r1 = client.get("/api/integrations/baidu/stream/11", headers=OWNER)
        elapsed = time.monotonic() - t0
        assert r1.status_code == 200
        assert r1.content == payload
        assert elapsed >= 0.22
        assert app.state.egress_governor.proxy_concurrency.active_count("user:owner") == 0

        # 2) Range / 206 preserved on /download/{fs_id}.
        r2 = client.get("/api/integrations/baidu/download/11", headers={**OWNER, "Range": "bytes=0-15"})
        assert r2.status_code == 206
        assert r2.content == payload[:16]
        assert "attachment" in r2.headers["content-disposition"]

        # 3) Concurrency cap -> 429 with Retry-After.
        held = app.state.egress_governor.acquire_proxy_slot("owner")
        try:
            r3 = client.get("/api/integrations/baidu/stream/11", headers=OWNER)
            assert r3.status_code == 429
            assert int(r3.headers["retry-after"]) >= 1
        finally:
            held.release()

        # 4) Rate limit -> 429 with Retry-After.
        r4 = client.get("/api/integrations/baidu/download/11", headers=OWNER)
        assert r4.status_code == 429
        assert int(r4.headers["retry-after"]) >= 1

    # 5) Disconnect mid-stream releases slot and closes upstream.
    closed_before = len(closed_streams)

    async def exercise_disconnect():
        app.state.egress_governor.proxy_rate_limiter._requests.clear()
        active_during_stream = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            if message["type"] == "http.response.body" and message.get("body"):
                active_during_stream.append(app.state.egress_governor.proxy_concurrency.active_count("user:owner"))
                raise asyncio.CancelledError

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/api/integrations/baidu/stream/11",
            "raw_path": b"/api/integrations/baidu/stream/11",
            "query_string": b"",
            "headers": [(b"authorization", b"Bearer owner-token")],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
        with pytest.raises(asyncio.CancelledError):
            await app(scope, receive, send)
        assert active_during_stream == [1]
        assert app.state.egress_governor.proxy_concurrency.active_count("user:owner") == 0
        assert len(closed_streams) > closed_before

    asyncio.run(exercise_disconnect())


def test_pptx_convert_paced_streaming_and_rate_limit(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_PPTX_CONVERTER_URL", "https://converter.example.test/convert")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "120000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "80000")
    monkeypatch.setenv("INKOS_EGRESS_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_CHUNK_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_PPTX_RATE_LIMIT_PER_MIN", "2")
    monkeypatch.setenv("INKOS_EGRESS_PPTX_MAX_CONCURRENT", "1")

    pdf_payload = b"%PDF-1.7\n" + (b"P" * 32759)  # 32 KiB total

    def pptx_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=pdf_payload, headers={"X-InkOS-Converter": "upstream"})

    app = create_app(
        _db(tmp_path),
        blob_dir=tmp_path / "blobs",
        require_auth=False,
        pptx_transport=httpx.MockTransport(pptx_handler),
    )

    with TestClient(app) as client:
        t0 = time.monotonic()
        r1 = client.post(
            "/api/convert/pptx?filename=slides.pptx",
            content=PPTX_BYTES,
            headers={"Content-Type": PPTX_TYPE},
        )
        elapsed = time.monotonic() - t0
        assert r1.status_code == 200
        assert r1.content == pdf_payload
        assert r1.headers["content-type"] == "application/pdf"
        assert r1.headers["x-inkos-converter"] == "upstream"
        assert r1.headers["content-length"] == str(len(pdf_payload))
        assert elapsed >= 0.22
        assert app.state.egress_governor.pptx_concurrency.active_count("user:local") == 0

        # Concurrency cap triggers 429 + Retry-After.
        held = app.state.egress_governor.acquire_pptx_slot("local")
        try:
            r2 = client.post(
                "/api/convert/pptx?filename=slides.pptx",
                content=PPTX_BYTES,
                headers={"Content-Type": PPTX_TYPE},
            )
            assert r2.status_code == 429
            assert int(r2.headers["retry-after"]) >= 1
        finally:
            held.release()

        # 3rd request exceeds 2/min limit -> 429 + Retry-After.
        r3 = client.post(
            "/api/convert/pptx?filename=slides.pptx",
            content=PPTX_BYTES,
            headers={"Content-Type": PPTX_TYPE},
        )
        assert r3.status_code == 429
        assert int(r3.headers["retry-after"]) >= 1


def test_blob_download_origin_only_shaping_range_and_rate_limit(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_EGRESS_PROFILE", "origin_only")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "120000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "80000")
    monkeypatch.setenv("INKOS_EGRESS_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_CHUNK_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_BLOB_RATE_LIMIT_PER_MIN", "3")

    data = b"Z" * 32768
    digest = hashlib.sha256(data).hexdigest()
    app = create_app(_db(tmp_path), blob_dir=tmp_path / "blobs", require_auth=False)

    with TestClient(app) as client:
        assert client.put(f"/api/blobs/{digest}", content=data).status_code == 200

        # 1) Full download is paced in origin_only profile.
        t0 = time.monotonic()
        r1 = client.get(f"/api/blobs/{digest}")
        elapsed = time.monotonic() - t0
        assert r1.status_code == 200
        assert r1.content == data
        assert elapsed >= 0.22
        assert app.state.egress_governor.blob_concurrency.active_count("user:local") == 0

        # 2) Range / 206 preserved.
        r2 = client.get(f"/api/blobs/{digest}", headers={"Range": "bytes=0-99"})
        assert r2.status_code == 206
        assert r2.content == data[:100]
        assert r2.headers["content-range"] == f"bytes 0-99/{len(data)}"

        # 3) /url counts toward blob rate limit, then 4th request returns 429 + Retry-After.
        r3 = client.get(f"/api/blobs/{digest}/url")
        assert r3.status_code == 200

        r4 = client.get(f"/api/blobs/{digest}")
        assert r4.status_code == 429
        assert int(r4.headers["retry-after"]) >= 1


def test_share_routes_rate_limits_and_shaping(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_EGRESS_PROFILE", "origin_only")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "120000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "80000")
    monkeypatch.setenv("INKOS_EGRESS_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BURST_BYTES", "8192")
    monkeypatch.setenv("INKOS_EGRESS_CHUNK_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_SHARE_RATE_LIMIT_PER_MIN", "5")

    db = _db(tmp_path)
    app = create_app(db, blob_dir=tmp_path / "blobs", require_auth=False)
    blob_data = b"S" * 32768
    blob_hash = hashlib.sha256(blob_data).hexdigest()

    with TestClient(app) as client:
        assert client.put(f"/api/blobs/{blob_hash}", content=blob_data).status_code == 200
        push = client.post(
            "/api/sync/ops",
            json={
                "operations": [
                    {
                        "opId": "op-ws",
                        "documentId": "ws-1",
                        "collection": "documents",
                        "entityId": "ws-1",
                        "action": "put",
                        "timestamp": 1,
                        "value": {
                            "id": "ws-1",
                            "title": "Shared Workspace",
                            "sourceSha256": blob_hash,
                            "updatedAt": 1,
                        },
                    },
                ],
            },
        )
        assert push.status_code == 200

        share = client.post("/api/shares", json={"workspaceId": "ws-1", "permission": "view"})
        assert share.status_code == 201
        token = share.json()["token"]

        # Hit all 5 share routes: bootstrap, skeleton, bundle, bundle/chunk, blobs.
        assert client.get(f"/api/share/{token}/bootstrap").status_code == 200
        assert client.get(f"/api/share/{token}/skeleton").status_code == 200
        bundle = client.get(f"/api/share/{token}/bundle")
        assert bundle.status_code == 200
        chunks = bundle.json()["snapshotChunks"]
        assert chunks
        chunk_resp = client.get(f"/api/share/{token}/bundle/chunk/{chunks[0]}")
        assert chunk_resp.status_code == 200

        t0 = time.monotonic()
        blob_resp = client.get(f"/api/share/{token}/blobs/{blob_hash}")
        elapsed = time.monotonic() - t0
        assert blob_resp.status_code == 200
        assert blob_resp.content == blob_data
        assert elapsed >= 0.20

        # 6th share request exceeds 5/min limit -> 429 + Retry-After.
        limited = client.get(f"/api/share/{token}/bootstrap")
        assert limited.status_code == 429
        assert int(limited.headers["retry-after"]) >= 1


def test_sync_routes_per_user_rate_limits(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_EGRESS_SYNC_RATE_LIMIT_PER_MIN", "4")

    db = _db(tmp_path)
    _seed_sessions(db)
    app = create_app(
        db,
        blob_dir=tmp_path / "blobs",
        require_auth=True,
        access_transport=lambda uid: _access("owner" if uid == "owner" else "user"),
    )

    with TestClient(app) as client:
        # 1) POST /api/sync/ops
        r1 = client.post(
            "/api/sync/ops",
            headers=OWNER,
            json={
                "operations": [{
                    "opId": "op-1", "documentId": "ws-1", "collection": "documents",
                    "entityId": "ws-1", "action": "put", "timestamp": 1,
                    "value": {"id": "ws-1", "title": "Desk", "updatedAt": 1},
                }],
            },
        )
        assert r1.status_code == 200

        # 2) GET /api/sync/ops
        assert client.get("/api/sync/ops", headers=OWNER).status_code == 200
        # 3) GET /api/sync/bootstrap-metadata
        assert client.get("/api/sync/bootstrap-metadata", headers=OWNER).status_code == 200
        # 4) GET /api/sync/workspace/{workspace_id}
        assert client.get("/api/sync/workspace/ws-1", headers=OWNER).status_code == 200

        # 5th request for owner triggers 429 + Retry-After.
        r5 = client.get("/api/sync/ops", headers=OWNER)
        assert r5.status_code == 429
        assert int(r5.headers["retry-after"]) >= 1

        # Independent user is not blocked by owner's sync limit.
        assert client.get("/api/sync/ops", headers=USER).status_code == 200


def test_interactive_api_headroom_while_bulk_download_saturates_shaper(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_PREWARM", "false")
    monkeypatch.setenv("INKOS_EGRESS_PROFILE", "origin_only")
    monkeypatch.setenv("INKOS_EGRESS_BULK_BYTES_PER_SEC", "60000")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BYTES_PER_SEC", "60000")
    monkeypatch.setenv("INKOS_EGRESS_BURST_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_STREAM_BURST_BYTES", "4096")
    monkeypatch.setenv("INKOS_EGRESS_CHUNK_BYTES", "4096")

    data = b"H" * 32768
    digest = hashlib.sha256(data).hexdigest()
    app = create_app(_db(tmp_path), blob_dir=tmp_path / "blobs", require_auth=False)

    with TestClient(app) as client:
        assert client.put(f"/api/blobs/{digest}", content=data).status_code == 200

    async def exercise():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as aclient:
            bulk_task = asyncio.create_task(aclient.get(f"/api/blobs/{digest}"))
            await asyncio.sleep(0.05)

            t0 = time.monotonic()
            health_resp = await aclient.get("/health")
            sync_resp = await aclient.get("/api/sync/ops")
            interactive_elapsed = time.monotonic() - t0

            bulk_resp = await bulk_task
            assert health_resp.status_code == 200
            assert sync_resp.status_code == 200
            assert interactive_elapsed < 0.25
            assert bulk_resp.status_code == 200
            assert bulk_resp.content == data

    asyncio.run(exercise())
