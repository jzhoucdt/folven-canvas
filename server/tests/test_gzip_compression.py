import gzip
import hashlib
import json

from fastapi import Response
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient
import pytest

from server.app import main
from server.app.compression import ContentAwareGZipMiddleware
from server.app.db import Database
from server.app.main import create_app


@pytest.fixture
def database(tmp_path):
    return Database(f"sqlite:///{tmp_path / 'gzip-test.sqlite3'}")


@pytest.fixture
def client(database):
    with TestClient(create_app(database)) as test_client:
        yield test_client


def _stroke_op(index: int, *, document_id: str = "board-1"):
    points = [
        {"x": round(index * 0.5 + p * 1.25, 2), "y": round(p * 2.5, 2), "pressure": 0.65}
        for p in range(40)
    ]
    return {
        "opId": f"op-{index:04d}",
        "documentId": document_id,
        "collection": "strokes",
        "entityId": f"stroke-{index:04d}",
        "action": "put",
        "timestamp": 1_700_000_000_000 + index,
        "value": {
            "id": f"stroke-{index:04d}",
            "targetId": f"board:{document_id}",
            "tool": "pen",
            "color": "#172334",
            "width": 2.4,
            "points": points,
        },
    }


def _seed_workspace(client: TestClient, workspace_id: str = "board-1", stroke_count: int = 20):
    doc_op = {
        "opId": f"doc-{workspace_id}",
        "documentId": workspace_id,
        "collection": "documents",
        "entityId": workspace_id,
        "action": "put",
        "timestamp": 1_700_000_000_000,
        "value": {
            "id": workspace_id,
            "title": "Compression Test Workspace " + ("x" * 120),
            "kind": "board",
            "updatedAt": 1_700_000_000_000,
        },
    }
    ops = [doc_op, *(_stroke_op(i, document_id=workspace_id) for i in range(stroke_count))]
    for start in range(0, len(ops), 500):
        resp = client.post("/api/sync/ops", json={"operations": ops[start:start + 500]})
        assert resp.status_code == 200


def test_sync_ops_documents_snapshots_and_share_bootstrap_return_gzip(client, monkeypatch):
    monkeypatch.setenv("INKOS_ALLOW_PUBLIC_ANON_SHARE", "true")
    _seed_workspace(client, "board-1", stroke_count=25)
    # Seed additional documents so GET /api/documents exceeds the 512-byte gzip threshold.
    extra_docs = [
        {
            "opId": f"doc-extra-{i}",
            "documentId": f"board-extra-{i}",
            "collection": "documents",
            "entityId": f"board-extra-{i}",
            "action": "put",
            "timestamp": 1_700_000_000_010 + i,
            "value": {
                "id": f"board-extra-{i}",
                "title": f"Extra Workspace {i} " + ("z" * 120),
                "kind": "board",
                "updatedAt": 1_700_000_000_010 + i,
            },
        }
        for i in range(4)
    ]
    assert client.post("/api/sync/ops", json={"operations": extra_docs}).status_code == 200
    snap_resp = client.post(
        "/api/snapshots",
        json={
            "workspaceId": "board-1",
            "kind": "manual",
            "label": "Snapshot " + ("label " * 80),
            "payload": {"strokes": [{"id": f"s-{i}", "text": "hello " * 20} for i in range(10)]},
        },
    )
    assert snap_resp.status_code == 201

    share_resp = client.post("/api/shares", json={"workspaceId": "board-1"})
    assert share_resp.status_code == 201
    token = share_resp.json()["token"]

    for url in (
        "/api/sync/ops?limit=100",
        "/api/documents",
        "/api/snapshots?workspaceId=board-1&includePayload=true",
        f"/api/share/{token}/bootstrap",
    ):
        with client.stream("GET", url, headers={"Accept-Encoding": "gzip"}) as resp:
            assert resp.status_code == 200, url
            assert resp.headers.get("content-encoding") == "gzip", url
            assert "Accept-Encoding" in resp.headers.get("vary", ""), url
            wire = b"".join(resp.iter_raw())
        decoded = gzip.decompress(wire)
        parsed = json.loads(decoded)
        assert isinstance(parsed, dict)
        assert len(wire) < len(decoded)

        # Without gzip acceptance, response stays uncompressed but still carries Vary: Accept-Encoding.
        with client.stream("GET", url, headers={"Accept-Encoding": "identity"}) as plain:
            assert plain.status_code == 200, url
            assert "content-encoding" not in plain.headers, url
            assert "Accept-Encoding" in plain.headers.get("vary", ""), url
            raw_wire = b"".join(plain.iter_raw())
        assert json.loads(raw_wire) == parsed


def test_sync_ops_1000_op_payload_shrinks_by_at_least_85_percent(client):
    ops = [_stroke_op(i) for i in range(1000)]
    for start in range(0, len(ops), 500):
        resp = client.post("/api/sync/ops", json={"operations": ops[start:start + 500]})
        assert resp.status_code == 200

    with client.stream("GET", "/api/sync/ops?limit=1000", headers={"Accept-Encoding": "identity"}) as raw_resp:
        assert raw_resp.status_code == 200
        assert "content-encoding" not in raw_resp.headers
        raw_wire = b"".join(raw_resp.iter_raw())

    with client.stream("GET", "/api/sync/ops?limit=1000", headers={"Accept-Encoding": "gzip"}) as gz_resp:
        assert gz_resp.status_code == 200
        assert gz_resp.headers.get("content-encoding") == "gzip"
        assert "Accept-Encoding" in gz_resp.headers.get("vary", "")
        gz_wire = b"".join(gz_resp.iter_raw())

    assert gzip.decompress(gz_wire) == raw_wire
    reduction = 1.0 - (len(gz_wire) / len(raw_wire))
    assert reduction >= 0.85, f"Expected >=85% wire reduction, got {reduction:.2%}"


def test_already_compressed_routes_are_not_double_compressed(client, monkeypatch):
    monkeypatch.setenv("INKOS_ALLOW_PUBLIC_ANON_SHARE", "true")
    _seed_workspace(client, "board-1", stroke_count=20)
    share = client.post("/api/shares", json={"workspaceId": "board-1"}).json()
    token = share["token"]

    manifest = client.get(f"/api/share/{token}/bundle?encoding=gzip").json()
    digest = manifest["snapshotChunks"][0]
    chunk_url = f"/api/share/{token}/bundle/chunk/{digest}?encoding=gzip"

    for url in (
        "/api/sync/bootstrap-metadata",
        "/api/sync/workspace/board-1",
        chunk_url,
    ):
        with client.stream("GET", url, headers={"Accept-Encoding": "gzip"}) as resp:
            assert resp.status_code == 200, url
            assert resp.headers.get("content-encoding") == "gzip", url
            wire = b"".join(resp.iter_raw())
        # Single decompression must yield valid JSON (not a second gzip header 0x1f 0x8b).
        once = gzip.decompress(wire)
        assert not once.startswith(b"\x1f\x8b"), f"Double-compressed response on {url}"
        assert isinstance(json.loads(once), (dict, list))


def test_blob_routes_remain_uncompressed_with_content_length_and_accept_ranges(client, monkeypatch):
    monkeypatch.setenv("INKOS_ALLOW_PUBLIC_ANON_SHARE", "true")
    payload = (b'{"compressible":"yes","pad":"' + b"A" * 4096 + b'"}')
    sha = hashlib.sha256(payload).hexdigest()

    put = client.put(f"/api/blobs/{sha}", content=payload)
    assert put.status_code == 200

    # Attach blob to a shared workspace so /api/share/{token}/blobs/{sha} is authorized.
    doc_op = {
        "opId": "doc-blob-share",
        "documentId": "board-blob",
        "collection": "documents",
        "entityId": "board-blob",
        "action": "put",
        "timestamp": 1_700_000_000_100,
        "value": {
            "id": "board-blob",
            "title": "Blob Share Workspace",
            "kind": "board",
            "sourceSha256": sha,
            "updatedAt": 1_700_000_000_100,
        },
    }
    assert client.post("/api/sync/ops", json={"operations": [doc_op]}).status_code == 200
    token = client.post("/api/shares", json={"workspaceId": "board-blob"}).json()["token"]

    for url in (f"/api/blobs/{sha}", f"/api/share/{token}/blobs/{sha}"):
        with client.stream("GET", url, headers={"Accept-Encoding": "gzip"}) as resp:
            assert resp.status_code == 200, url
            assert "content-encoding" not in resp.headers, url
            assert resp.headers.get("content-length") == str(len(payload)), url
            assert resp.headers.get("accept-ranges") == "bytes", url
            assert b"".join(resp.iter_raw()) == payload

        # Byte-range (206) response must also remain uncompressed.
        with client.stream("GET", url, headers={"Accept-Encoding": "gzip", "Range": "bytes=0-1023"}) as ranged:
            assert ranged.status_code == 206, url
            assert "content-encoding" not in ranged.headers, url
            assert ranged.headers.get("content-length") == "1024", url
            assert b"".join(ranged.iter_raw()) == payload[:1024]

        # HEAD must not be compressed.
        head = client.head(url, headers={"Accept-Encoding": "gzip"})
        assert head.status_code == 200, url
        assert "content-encoding" not in head.headers, url
        assert head.headers.get("content-length") == str(len(payload)), url


def test_middleware_skips_small_responses_head_204_304_206_and_sse_and_preserves_cors_and_share_privacy(
    database, monkeypatch,
):
    monkeypatch.setenv("INKOS_ALLOW_PUBLIC_ANON_SHARE", "true")
    monkeypatch.setenv("INKOS_ALLOWED_ORIGINS", "https://canvas.example.test")
    app = create_app(database, gzip_level=4, gzip_minimum_size=512)

    @app.get("/api/test-204")
    def route_204():
        return Response(status_code=204)

    @app.get("/api/test-304")
    def route_304():
        return Response(status_code=304)

    @app.get("/api/test-206")
    def route_206():
        return Response(
            content=b'{"chunk":"' + b"x" * 1024 + b'"}',
            status_code=206,
            media_type="application/json",
            headers={"Content-Range": "bytes 0-1035/2000"},
        )

    @app.get("/api/test-text")
    def route_text():
        return Response(content="hello world " * 100, media_type="text/plain; charset=utf-8")

    @app.get("/api/test-sse")
    def route_sse():
        def events():
            yield b"data: " + b"event " * 200 + b"\n\n"
        return StreamingResponse(events(), media_type="text/event-stream")

    @app.get("/api/test-stream-json")
    def route_stream_json():
        def chunks():
            yield b'{"items":['
            for i in range(40):
                prefix = b"," if i else b""
                yield prefix + json.dumps({"index": i, "text": "streamed " * 5}).encode()
            yield b"]}"
        return StreamingResponse(chunks(), media_type="application/json")

    with TestClient(app) as client:
        # Small JSON (< 512 bytes) is not compressed, but still adds Vary: Accept-Encoding.
        small = client.get("/health", headers={"Accept-Encoding": "gzip"})
        assert small.status_code == 200
        assert "content-encoding" not in small.headers
        assert "Accept-Encoding" in small.headers.get("vary", "")

        # text/* >= 512 bytes is compressed and preserves CORS headers.
        with client.stream(
            "GET",
            "/api/test-text",
            headers={"Accept-Encoding": "gzip", "Origin": "https://canvas.example.test"},
        ) as txt:
            assert txt.status_code == 200
            assert txt.headers.get("content-encoding") == "gzip"
            assert txt.headers.get("access-control-allow-origin") == "https://canvas.example.test"
            assert "Accept-Encoding" in txt.headers.get("vary", "")
            assert gzip.decompress(b"".join(txt.iter_raw())).decode() == "hello world " * 100

        # Streaming JSON >= 512 bytes is compressed cleanly.
        with client.stream("GET", "/api/test-stream-json", headers={"Accept-Encoding": "gzip"}) as streamed:
            assert streamed.status_code == 200
            assert streamed.headers.get("content-encoding") == "gzip"
            assert len(json.loads(gzip.decompress(b"".join(streamed.iter_raw())))["items"]) == 40

        # 204, 304, 206, SSE are skipped.
        for path, expected_status in (
            ("/api/test-204", 204),
            ("/api/test-304", 304),
            ("/api/test-206", 206),
            ("/api/test-sse", 200),
        ):
            with client.stream("GET", path, headers={"Accept-Encoding": "gzip"}) as resp:
                assert resp.status_code == expected_status
                assert "content-encoding" not in resp.headers

        # Share privacy headers remain intact on compressed /api/share/{token}/bootstrap.
        _seed_workspace(client, "board-privacy", stroke_count=20)
        token = client.post("/api/shares", json={"workspaceId": "board-privacy"}).json()["token"]
        with client.stream("GET", f"/api/share/{token}/bootstrap", headers={"Accept-Encoding": "gzip"}) as boot:
            assert boot.status_code == 200
            assert boot.headers.get("content-encoding") == "gzip"
            assert "noindex" in boot.headers.get("x-robots-tag", "").lower()
            assert "no-referrer" in boot.headers.get("referrer-policy", "").lower()

        # Verify middleware stack order: SharePrivacyMiddleware -> CORSMiddleware -> ContentAwareGZipMiddleware.
        middleware_classes = [m.cls for m in app.user_middleware]
        gzip_idx = middleware_classes.index(ContentAwareGZipMiddleware)
        cors_idx = next(i for i, cls in enumerate(middleware_classes) if cls.__name__ == "CORSMiddleware")
        share_idx = next(i for i, cls in enumerate(middleware_classes) if cls.__name__ == "SharePrivacyMiddleware")
        # In Starlette, higher index in user_middleware is INNER (closer to router).
        assert share_idx < cors_idx < gzip_idx


def test_push_sync_ops_accepts_gzip_and_rejects_oversized_or_invalid_payloads(client, monkeypatch):
    ops = [_stroke_op(i) for i in range(5)]
    payload = {"operations": ops}
    compressed = gzip.compress(json.dumps(payload).encode("utf-8"))

    pushed = client.post(
        "/api/sync/ops",
        content=compressed,
        headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert pushed.status_code == 200
    assert len(pushed.json()["cursors"]) == 5

    # Invalid gzip -> 400
    bad_gzip = client.post(
        "/api/sync/ops",
        content=b"not-valid-gzip",
        headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert bad_gzip.status_code == 400

    # Unsupported Content-Encoding -> 415
    unsupported = client.post(
        "/api/sync/ops",
        content=b"{}",
        headers={"Content-Type": "application/json", "Content-Encoding": "br"},
    )
    assert unsupported.status_code == 415

    # Schema validation error on gzipped body -> 422
    invalid_schema = client.post(
        "/api/sync/ops",
        content=gzip.compress(json.dumps({"operations": [{"opId": "x", "documentId": "d", "collection": "strokes", "entityId": "s", "action": "put", "timestamp": 1}]}).encode("utf-8")),
        headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert invalid_schema.status_code == 422

    # Oversized decompressed payload (decompression bomb) -> 413
    monkeypatch.setattr(main, "MAX_SYNC_OPS_BODY_BYTES", 128)
    bomb = gzip.compress(json.dumps({"operations": [_stroke_op(99)]}).encode("utf-8"))
    oversized = client.post(
        "/api/sync/ops",
        content=bomb,
        headers={"Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert oversized.status_code == 413
