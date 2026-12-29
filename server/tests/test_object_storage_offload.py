"""Tests for OSS/R2 object-storage offload and local fallback across thumbnails, backups, PPTX, and share bundles."""

import base64
import gzip
import hashlib
import json
from pathlib import Path
import subprocess
import time
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest
import zstandard

from server.app import pptx_converter
from server.app.db import Database
from server.app.main import create_app
from server.app.share_rooms import share_signed_url_ttl_seconds
from server.app.storage import (
    DualWriteStorage, LocalDiskStorage, PresignedDownload, PresignedUpload, S3CompatibleStorage,
    backup_key, converted_pdf_key, share_bundle_chunk_key, share_bundle_manifest_key, thumbnail_key,
)


ALICE = {"Authorization": "Bearer alice"}
BOB = {"Authorization": "Bearer bob"}
PDF_DATA = b"%PDF-1.7\nconverted-presentation-body"
PDF_SHA256 = hashlib.sha256(PDF_DATA).hexdigest()
PPTX_DATA = b"PK\x03\x04\x00presentation-fixture"
MANIFEST_BYTES = json.dumps({"pages": 12, "batchSize": 8}).encode("utf-8")
BATCH_BYTES = b"RIFF\x00\x00\x00\x00WEBP-pack-bytes"
BACKUP_BYTES = b"PK\x03\x04inkos-backup-archive"


class FakeRemoteStorage(LocalDiskStorage):
    """Fake OSS/R2 backend backed by a temp directory that issues direct presigned URLs."""

    backend = "s3"

    def __init__(self, root: Path):
        super().__init__(root)
        self.presigned_downloads: list[tuple[str, str | None, int, str | None]] = []
        self.presigned_uploads: list[tuple[str, str, bool]] = []
        self.put_keys: list[str] = []
        self.verify_calls: list[str] = []

    def put_bytes(self, key, data, content_type="application/octet-stream", content_md5=None, forbid_overwrite=False):
        self.put_keys.append(key)
        super().put_bytes(key, data, content_type=content_type, content_md5=content_md5, forbid_overwrite=forbid_overwrite)

    def verify_object(self, key, expected_size=None, expected_sha256=None):
        self.verify_calls.append(key)
        return super().verify_object(key, expected_size=expected_size, expected_sha256=expected_sha256)

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        self.presigned_uploads.append((key, content_type, forbid_overwrite))
        headers = {"Content-Type": content_type}
        if content_md5:
            headers["Content-MD5"] = content_md5
        if forbid_overwrite:
            headers["x-oss-forbid-overwrite"] = "true"
        return PresignedUpload(f"https://cdn.example.test/upload/{key}", time.time() + ttl, headers, direct=True)

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True, *, content_encoding=None):
        self.presigned_downloads.append((key, filename, ttl, content_encoding))
        params = []
        if filename:
            params.append(f"filename={filename}")
        if content_encoding:
            params.append(f"encoding={content_encoding}")
        suffix = f"?{'&'.join(params)}" if params else ""
        return PresignedDownload(f"https://cdn.example.test/{key}{suffix}", time.time() + ttl, supports_range, direct=True)


class FakeRemoteStorageNoContentEncoding(FakeRemoteStorage):
    """Custom remote MediaStorage backend that does NOT support content_encoding on presign_download."""

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True):
        self.presigned_downloads.append((key, filename, ttl, None))
        suffix = f"?filename={filename}" if filename else ""
        return PresignedDownload(f"https://cdn.example.test/{key}{suffix}", time.time() + ttl, supports_range, direct=True)


def _make_app(tmp_path, *, remote=False, dual=False, require_auth=True, pptx_transport=None):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    local = LocalDiskStorage(tmp_path / "blobs")
    remote_store = FakeRemoteStorage(tmp_path / "remote") if (remote or dual) else None
    if dual:
        storage = DualWriteStorage(remote_store, local)
    elif remote:
        storage = remote_store
    else:
        storage = local
    app = create_app(
        db,
        require_auth=require_auth,
        resolve_bearer={"alice": "alice", "bob": "bob"}.get if require_auth else None,
        blob_dir=local.root,
        media_storage=storage,
        pptx_transport=pptx_transport,
    )
    return app, db, remote_store, local


def _md5(data: bytes) -> str:
    return base64.b64encode(hashlib.md5(data).digest()).decode()


def _seed_shared_workspace(client, headers, workspace_id="ws-1", doc_sha256=None):
    ops = [
        {
            "opId": "op-ws",
            "documentId": workspace_id,
            "collection": "documents",
            "entityId": workspace_id,
            "action": "put",
            "timestamp": 100,
            "value": {
                "id": workspace_id,
                "kind": "workspace",
                "title": "Shared Board",
                **({"sourceSha256": doc_sha256} if doc_sha256 else {}),
            },
        },
        {
            "opId": "op-stroke",
            "documentId": workspace_id,
            "collection": "strokes",
            "entityId": "stroke-1",
            "action": "put",
            "timestamp": 110,
            "value": {"id": "stroke-1", "targetId": f"board:{workspace_id}", "points": [{"x": 1, "y": 2}]},
        },
    ]
    res = client.post("/api/sync/ops", headers=headers, json={"operations": ops})
    assert res.status_code == 200, res.text


def test_storage_key_helpers_and_s3_content_encoding(monkeypatch):
    monkeypatch.delenv("INKOS_ENV", raising=False)
    monkeypatch.delenv("INKOS_STORAGE_KEY_PREFIX", raising=False)
    assert converted_pdf_key(PDF_SHA256) == f"inkos/converted/pptx/{PDF_SHA256[:2]}/{PDF_SHA256}.pdf"
    assert share_bundle_chunk_key("share_1", PDF_SHA256, "gzip") == f"inkos/share-bundles/share_1/{PDF_SHA256}.gzip"
    assert share_bundle_manifest_key("share_1", "skeleton", PDF_SHA256) == (
        f"inkos/share-bundles/share_1/manifests/skeleton-{PDF_SHA256}.json"
    )
    with pytest.raises(ValueError):
        converted_pdf_key("not-a-sha")
    with pytest.raises(ValueError):
        share_bundle_chunk_key("share_1", PDF_SHA256, "br")
    with pytest.raises(ValueError):
        share_bundle_manifest_key("share_1", "invalid", PDF_SHA256)

    store = S3CompatibleStorage(
        "https://r2.example.test", "bucket", "ak", "sk",
        client=httpx.Client(transport=httpx.MockTransport(lambda _r: pytest.fail("offline"))),
    )
    signed = store.presign_download(
        share_bundle_chunk_key("share_1", PDF_SHA256, "gzip"),
        content_encoding="gzip",
    )
    params = parse_qs(urlsplit(signed.url).query)
    assert params["response-content-encoding"] == ["gzip"]
    assert signed.direct is True


@pytest.mark.parametrize("mode", ["remote", "dual", "local"])
def test_thumbnails_offload_and_local_fallback_with_share_auth(tmp_path, mode):
    app, _db, remote, _local = _make_app(tmp_path, remote=(mode == "remote"), dual=(mode == "dual"))
    with TestClient(app) as client:
        # Must own the underlying PDF blob before uploading thumbnails.
        assert client.put(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, content=MANIFEST_BYTES).status_code == 404
        assert client.put(f"/api/blobs/{PDF_SHA256}", headers=ALICE, content=PDF_DATA).status_code == 200

        # Presign upload plan: direct in remote/dual mode with MD5, proxy in local mode.
        # Caller-supplied unsafe content_type is ignored in favor of fixed safe media types.
        alice_manifest_key = thumbnail_key(PDF_SHA256, owner="alice")
        alice_batch_key = thumbnail_key(PDF_SHA256, 0, owner="alice")
        plan_res = client.post(
            f"/api/thumbnails/{PDF_SHA256}/batches/0/presign-upload",
            headers=ALICE,
            json={"size": len(BATCH_BYTES), "content_md5": _md5(BATCH_BYTES), "content_type": "text/html"},
        )
        assert plan_res.status_code == 200
        plan = plan_res.json()
        if mode in ("remote", "dual"):
            assert plan["direct"] is True
            assert plan["storage_key"] == alice_batch_key
            assert plan["url"] == f"https://cdn.example.test/upload/{alice_batch_key}"
            assert plan["required_headers"]["Content-Type"] == "application/octet-stream"
        else:
            assert plan["direct"] is False
            assert plan["url"] == f"/api/thumbnails/{PDF_SHA256}/batches/0"

        manifest_plan = client.post(
            f"/api/thumbnails/{PDF_SHA256}/manifest/presign-upload",
            headers=ALICE,
            json={"size": len(MANIFEST_BYTES), "content_md5": _md5(MANIFEST_BYTES), "content_type": "image/svg+xml"},
        ).json()
        if mode in ("remote", "dual"):
            assert manifest_plan["required_headers"]["Content-Type"] == "application/json"

        # Upload manifest and batch 0.
        put_m = client.put(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, content=MANIFEST_BYTES)
        assert put_m.status_code == 200
        assert put_m.json()["storage_key"] == alice_manifest_key
        put_b = client.put(f"/api/thumbnails/{PDF_SHA256}/batches/0", headers=ALICE, content=BATCH_BYTES)
        assert put_b.status_code == 200
        assert put_b.json()["storage_key"] == alice_batch_key

        # Bob cannot access Alice's thumbnails, and even if Bob uploads the same PDF blob,
        # Bob's thumbnails are isolated under Bob's owner scope and cannot poison Alice's.
        assert client.get(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=BOB, follow_redirects=False).status_code == 404
        assert client.get(f"/api/thumbnails/{PDF_SHA256}/batches/0", headers=BOB, follow_redirects=False).status_code == 404
        assert client.put(f"/api/blobs/{PDF_SHA256}", headers=BOB, content=PDF_DATA).status_code == 200
        bob_put = client.put(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=BOB, content=b'{"pages":999}')
        assert bob_put.status_code == 200
        assert bob_put.json()["storage_key"] == thumbnail_key(PDF_SHA256, owner="bob")
        if mode in ("remote", "dual"):
            assert remote.get_bytes(alice_manifest_key) == MANIFEST_BYTES

        # HEAD always returns 200 with Content-Length (never redirects HEAD to GET-signed URL).
        head_m = client.head(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, follow_redirects=False)
        assert head_m.status_code == 200
        assert head_m.headers["content-length"] == str(len(MANIFEST_BYTES))

        # GET redirects to presigned attachment URL when remote/dual, or serves bytes locally.
        if remote is not None:
            remote.verify_calls.clear()
        get_m = client.get(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, follow_redirects=False)
        get_b = client.get(f"/api/thumbnails/{PDF_SHA256}/batches/0", headers=ALICE, follow_redirects=False)
        if mode in ("remote", "dual"):
            assert get_m.status_code == 302
            assert get_m.headers["location"] == f"https://cdn.example.test/{alice_manifest_key}?filename=manifest.json"
            assert get_m.headers["cache-control"] == "private, no-store"
            assert get_b.status_code == 302
            assert get_b.headers["location"] == f"https://cdn.example.test/{alice_batch_key}?filename=0000.webp-pack"
            assert remote.get_bytes(alice_manifest_key) == MANIFEST_BYTES
            assert remote.get_bytes(alice_batch_key) == BATCH_BYTES
            # DualWriteStorage must only HEAD primary once per GET (no duplicate verify_object).
            assert remote.verify_calls == [alice_manifest_key, alice_batch_key]
            assert remote.presigned_downloads[-1][2] == 1800
        else:
            assert get_m.status_code == 200 and get_m.content == MANIFEST_BYTES
            assert get_b.status_code == 200 and get_b.content == BATCH_BYTES

        # Share guest authorization: share workspace referencing PDF_SHA256 uses short share TTL.
        _seed_shared_workspace(client, ALICE, workspace_id="ws-thumb", doc_sha256=PDF_SHA256)
        share_token = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-thumb"}).json()["token"]
        batch_url = f"/api/thumbnails/{PDF_SHA256}/batches/0"
        guest_headers = {"X-InkOS-Share-Token": share_token}
        guest_res = client.get(batch_url, headers=guest_headers, follow_redirects=False)
        assert guest_res.status_code == 200 and guest_res.content == BATCH_BYTES
        assert guest_res.headers["referrer-policy"] == "no-referrer"

        guest_plan = client.get(f"{batch_url}?presign=1", headers=guest_headers, follow_redirects=False)
        if mode in ("remote", "dual"):
            assert guest_plan.status_code == 200
            assert guest_plan.json()["direct"] is True
            assert guest_plan.json()["url"] == f"https://cdn.example.test/{alice_batch_key}?filename=0000.webp-pack"
            assert remote.presigned_downloads[-1][2] == share_signed_url_ttl_seconds()
            assert remote.presigned_downloads[-1][2] <= 120
        else:
            assert guest_plan.status_code == 200 and guest_plan.content == BATCH_BYTES
        assert guest_plan.headers["referrer-policy"] == "no-referrer"
        assert guest_plan.headers["cache-control"] == "private, no-store"
        client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-thumb"})
        assert client.get(f"{batch_url}?presign=1", headers=guest_headers).status_code == 404


@pytest.mark.parametrize("mode", ["remote", "local"])
def test_backups_offload_isolation_and_local_fallback(tmp_path, mode):
    app, _db, remote, _local = _make_app(tmp_path, remote=(mode == "remote"))
    with TestClient(app) as client:
        # Invalid backup ID is rejected.
        assert client.put("/api/backups/..", headers=ALICE, content=BACKUP_BYTES).status_code in (400, 404)
        assert client.put("/api/backups/bad$id", headers=ALICE, content=BACKUP_BYTES).status_code == 400

        # Presign upload plan.
        plan_res = client.post(
            "/api/backups/manual-2026/presign-upload",
            headers=ALICE,
            json={"size": len(BACKUP_BYTES), "content_md5": _md5(BACKUP_BYTES)},
        )
        assert plan_res.status_code == 200
        plan = plan_res.json()
        expected_key = backup_key("alice", "manual-2026")
        if mode == "remote":
            assert plan["direct"] is True and plan["storage_key"] == expected_key
        else:
            assert plan["direct"] is False and plan["url"] == "/api/backups/manual-2026"

        # Upload backup.
        put_res = client.put("/api/backups/manual-2026", headers=ALICE, content=BACKUP_BYTES)
        assert put_res.status_code == 200
        assert put_res.json()["storage_key"] == expected_key

        # Cross-user isolation: Bob cannot read or delete Alice's backup.
        assert client.get("/api/backups/manual-2026", headers=BOB, follow_redirects=False).status_code == 404
        assert client.delete("/api/backups/manual-2026", headers=BOB).status_code == 404

        # HEAD returns 200 with Content-Length.
        head_res = client.head("/api/backups/manual-2026", headers=ALICE, follow_redirects=False)
        assert head_res.status_code == 200
        assert head_res.headers["content-length"] == str(len(BACKUP_BYTES))

        # GET redirects to presigned URL in remote mode, or serves bytes in local mode.
        get_res = client.get("/api/backups/manual-2026", headers=ALICE, follow_redirects=False)
        if mode == "remote":
            assert get_res.status_code == 302
            assert get_res.headers["location"] == f"https://cdn.example.test/{expected_key}?filename=manual-2026.inkos"
            assert get_res.headers["cache-control"] == "private, no-store"
            assert remote.get_bytes(expected_key) == BACKUP_BYTES
        else:
            assert get_res.status_code == 200
            assert get_res.content == BACKUP_BYTES
            assert 'filename="manual-2026.inkos"' in get_res.headers["content-disposition"]

        # Delete works and removes the object.
        assert client.delete("/api/backups/manual-2026", headers=ALICE).status_code == 200
        assert client.get("/api/backups/manual-2026", headers=ALICE, follow_redirects=False).status_code == 404


@pytest.mark.parametrize("mode", ["remote", "local", "remote_unavailable"])
def test_pptx_convert_offloads_to_object_storage_and_falls_back_locally(tmp_path, monkeypatch, mode):
    monkeypatch.setenv("INKOS_PPTX_CONVERTER_URL", "https://converter.example.test/api/convert/pptx")
    transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, content=PDF_DATA, headers={"X-InkOS-Converter": "powerpoint"})
    )
    app, _db, remote, _local = _make_app(tmp_path, remote=(mode != "local"), require_auth=False, pptx_transport=transport)
    if mode == "remote_unavailable":
        def unavailable(*_args, **_kwargs):
            raise OSError("storage unavailable")

        monkeypatch.setattr(remote, "put_bytes", unavailable)
    with TestClient(app) as client:
        res = client.post(
            "/api/convert/pptx",
            params={"filename": "Quarterly.pptx", "presign": "1"},
            content=PPTX_DATA,
            follow_redirects=False,
        )
        expected_key = converted_pdf_key(PDF_SHA256)
        if mode == "remote":
            assert res.status_code == 200
            payload = res.json()
            assert payload["direct"] is True
            assert payload["url"] == f"https://cdn.example.test/{expected_key}?filename=Quarterly.pdf"
            assert payload["converter"] == "powerpoint"
            assert res.headers["x-inkos-converter"] == "powerpoint"
            assert res.headers["cache-control"] == "private, no-store"
            assert remote.get_bytes(expected_key) == PDF_DATA

            # Second identical conversion deduplicates cleanly (handles FileExistsError).
            res2 = client.post(
                "/api/convert/pptx",
                params={"filename": "Quarterly.pptx", "presign": "1"},
                content=PPTX_DATA,
                follow_redirects=False,
            )
            assert res2.status_code == 200
            assert res2.json()["url"] == payload["url"]
        else:
            assert res.status_code == 200
            assert res.content == PDF_DATA
            assert res.headers["x-inkos-converter"] == "powerpoint"

        legacy = client.post("/api/convert/pptx?filename=Quarterly.pptx", content=PPTX_DATA, follow_redirects=False)
        assert legacy.status_code == 200
        assert legacy.headers["content-type"] == "application/pdf"
        assert legacy.headers["x-inkos-converter"] == "powerpoint"
        assert legacy.content == PDF_DATA


def test_pptx_local_engine_conversion_also_offloads_when_remote_configured(tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_PPTX_CONVERTER_URL", raising=False)
    engine = pptx_converter.LocalEngine(backend="libreoffice", executable="soffice")
    monkeypatch.setattr(pptx_converter, "detect_local_engine", lambda: engine)

    def fake_run(command, **_options):
        Path(command[-1]).with_suffix(".pdf").write_bytes(PDF_DATA)
        return subprocess.CompletedProcess(command, 0, b"", b"")

    monkeypatch.setattr(pptx_converter.subprocess, "run", fake_run)
    app, _db, remote, _local = _make_app(tmp_path, remote=True, require_auth=False)
    with TestClient(app) as client:
        res = client.post(
            "/api/convert/pptx",
            params={"filename": "Deck.pptx", "presign": "1"},
            content=PPTX_DATA,
            follow_redirects=False,
        )
    expected_key = converted_pdf_key(PDF_SHA256)
    assert res.status_code == 200
    payload = res.json()
    assert payload["direct"] is True
    assert payload["url"] == f"https://cdn.example.test/{expected_key}?filename=Deck.pdf"
    assert payload["converter"] == "libreoffice"
    assert res.headers["x-inkos-converter"] == "libreoffice"
    assert remote.get_bytes(expected_key) == PDF_DATA


def test_share_bundle_offloads_chunks_cold_start_manifest_and_enforces_auth(tmp_path, monkeypatch):
    app, _db, remote, _local = _make_app(tmp_path, remote=True, require_auth=True)
    with TestClient(app) as client:
        _seed_shared_workspace(client, ALICE, workspace_id="ws-share")
        child = {
            "opId": "share-child", "documentId": "doc-share", "collection": "documents", "entityId": "doc-share",
            "action": "put", "timestamp": 120,
            "value": {"id": "doc-share", "parentWorkspaceId": "ws-share", "kind": "pdf"},
        }
        assert client.post("/api/sync/ops", headers=ALICE, json={"operations": [child]}).status_code == 200
        created = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-share", "password": "secret"}).json()
        token = created["token"]
        share_id = created["share"]["id"]
        base = f"/api/share/{token}"

        # Unauthorized access without unlocking is still rejected.
        assert client.get(f"{base}/skeleton").status_code == 401
        session = client.post(f"{base}/unlock", json={"password": "secret"}).json()["sessionToken"]
        headers = {"X-InkOS-Share-Session": session}

        # 1. Skeleton builds and offloads gzip chunks + cold-start manifest to remote storage.
        skel_res = client.get(f"{base}/skeleton", headers=headers)
        assert skel_res.status_code == 200
        skel = skel_res.json()
        digest = skel["bundle"]["targets"][0]["chunks"][0]
        gzip_key = share_bundle_chunk_key(share_id, digest, "gzip")
        assert remote.get_bytes(gzip_key) is not None
        assert hashlib.sha256(gzip.decompress(remote.get_bytes(gzip_key))).hexdigest() == digest

        # Origin memory does not retain offloaded chunk bytes.
        bundle_store = app.state.share_bundle_store
        assert all(not pub.chunks for pub in bundle_store._skeletons.values())

        # Legacy clients receive bytes directly, and newer clients can request a presigned URL.
        for encoding in ("gzip", "identity", "zstd"):
            chunk_res = client.get(
                f"{base}/bundle/chunk/{digest}?encoding={encoding}",
                headers=headers,
                follow_redirects=False,
            )
            assert chunk_res.status_code == 200
            assert hashlib.sha256(chunk_res.content).hexdigest() == digest
            expected_key = share_bundle_chunk_key(share_id, digest, encoding)
            expected_suffix = f"?encoding={encoding}" if encoding in ("gzip", "zstd") else ""

            presign_res = client.get(
                f"{base}/bundle/chunk/{digest}?encoding={encoding}&presign=1",
                headers=headers,
                follow_redirects=False,
            )
            assert presign_res.status_code == 200
            assert presign_res.json()["direct"] is True
            assert presign_res.json()["url"] == f"https://cdn.example.test/{expected_key}{expected_suffix}"
            assert presign_res.json()["encoding"] == encoding
            assert presign_res.headers["cache-control"] == "private, no-store"

            stored = remote.get_bytes(expected_key)
            assert stored is not None
            if encoding == "gzip":
                raw = gzip.decompress(stored)
            elif encoding == "zstd":
                raw = zstandard.ZstdDecompressor().decompress(stored)
            else:
                raw = stored
            assert hashlib.sha256(raw).hexdigest() == digest

        # HEAD returns 200 with Content-Length without redirecting.
        head_res = client.head(
            f"{base}/bundle/chunk/{digest}?encoding=identity",
            headers=headers,
            follow_redirects=False,
        )
        assert head_res.status_code == 200
        assert int(head_res.headers["content-length"]) == len(remote.get_bytes(share_bundle_chunk_key(share_id, digest, "identity")))

        # Unauthorized chunk request still returns 401.
        assert client.get(f"{base}/bundle/chunk/{digest}?presign=1", follow_redirects=False).status_code == 401

        # 2. Cold-start reload: clear in-memory skeleton cache and ensure DB bootstrap is NOT called!
        bundle_store._skeletons.clear()
        service = app.state.share_service
        original_scope = service.scope
        bootstrap_calls = []

        def tracked_scope(*args, **kwargs):
            if kwargs.get("bootstrap"):
                bootstrap_calls.append(kwargs)
            return original_scope(*args, **kwargs)

        monkeypatch.setattr(service, "scope", tracked_scope)
        # A cold worker can authorize a chunk published by a different worker.
        cold_chunk = client.get(
            f"{base}/bundle/chunk/{digest}?encoding=gzip&presign=1",
            headers=headers,
            follow_redirects=False,
        )
        assert cold_chunk.status_code == 200
        assert cold_chunk.json()["url"] == f"https://cdn.example.test/{gzip_key}?encoding=gzip"
        cold_res = client.get(f"{base}/skeleton", headers=headers)
        assert cold_res.status_code == 200
        assert bootstrap_calls == []

        # 3. Full /bundle checkpoint also offloads chunks.
        monkeypatch.setattr(service, "scope", original_scope)
        manifest_res = client.get(f"{base}/bundle?encoding=gzip", headers=headers)
        assert manifest_res.status_code == 200
        snap_digest = manifest_res.json()["snapshotChunks"][0]
        snap_res = client.get(
            f"{base}/bundle/chunk/{snap_digest}?encoding=gzip&presign=1",
            headers=headers,
            follow_redirects=False,
        )
        assert snap_res.status_code == 200
        assert snap_res.json()["url"] == (
            f"https://cdn.example.test/{share_bundle_chunk_key(share_id, snap_digest, 'gzip')}?encoding=gzip"
        )

        # 4. Removing a document invalidates signed plans for publications that included it.
        removal = {**child, "opId": "remove-child", "action": "delete", "timestamp": 130, "value": None}
        assert client.post("/api/sync/ops", headers=ALICE, json={"operations": [removal]}).status_code == 200
        stale = client.get(f"{base}/bundle/chunk/{snap_digest}?presign=1", headers=headers)
        assert stale.status_code == 404

        # Replacing the share invalidates its token and session.
        client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-share"})
        assert client.get(f"{base}/bundle/chunk/{digest}?presign=1", headers=headers, follow_redirects=False).status_code == 404


def test_share_bundle_local_fallback_serves_bytes_directly(tmp_path):
    app, _db, _remote, _local = _make_app(tmp_path, remote=False, require_auth=True)
    with TestClient(app) as client:
        _seed_shared_workspace(client, ALICE, workspace_id="ws-local")
        token = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-local"}).json()["token"]
        base = f"/api/share/{token}"
        skel = client.get(f"{base}/skeleton").json()
        digest = skel["bundle"]["targets"][0]["chunks"][0]
        res = client.get(f"{base}/bundle/chunk/{digest}?encoding=identity&presign=1", follow_redirects=False)
        assert res.status_code == 200
        assert hashlib.sha256(res.content).hexdigest() == digest
        assert res.headers["cache-control"] == "public, max-age=31536000, immutable"


def test_share_bundle_remote_outage_serves_origin_bytes(tmp_path, monkeypatch):
    app, _db, remote, _local = _make_app(tmp_path, remote=True)

    def unavailable(*_args, **_kwargs):
        raise OSError("storage unavailable")

    monkeypatch.setattr(remote, "get_bytes", unavailable)
    monkeypatch.setattr(remote, "put_bytes", unavailable)
    with TestClient(app) as client:
        _seed_shared_workspace(client, ALICE, workspace_id="ws-outage")
        token = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-outage"}).json()["token"]
        base = f"/api/share/{token}"
        skeleton = client.get(f"{base}/skeleton")
        assert skeleton.status_code == 200
        digest = skeleton.json()["bundle"]["targets"][0]["chunks"][0]
        for presign in (False, True):
            chunk = client.get(f"{base}/bundle/chunk/{digest}", params={"encoding": "identity", "presign": presign})
            assert chunk.status_code == 200
            assert hashlib.sha256(chunk.content).hexdigest() == digest


def test_share_bundle_custom_remote_without_content_encoding_falls_back_to_origin(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    local = LocalDiskStorage(tmp_path / "blobs")
    remote = FakeRemoteStorageNoContentEncoding(tmp_path / "remote")
    app = create_app(
        db,
        require_auth=True,
        resolve_bearer={"alice": "alice"}.get,
        blob_dir=local.root,
        media_storage=remote,
    )
    with TestClient(app) as client:
        _seed_shared_workspace(client, ALICE, workspace_id="ws-no-ce")
        created = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-no-ce"}).json()
        token = created["token"]
        share_id = created["share"]["id"]
        base = f"/api/share/{token}"
        skel = client.get(f"{base}/skeleton").json()
        digest = skel["bundle"]["targets"][0]["chunks"][0]

        # gzip and zstd must fall back to origin so Content-Encoding is set properly.
        for encoding in ("gzip", "zstd"):
            res = client.get(f"{base}/bundle/chunk/{digest}?encoding={encoding}&presign=1", follow_redirects=False)
            assert res.status_code == 200
            assert res.headers["content-encoding"] == encoding

        # identity does not require Content-Encoding and still offloads via presigned URL.
        id_res = client.get(f"{base}/bundle/chunk/{digest}?encoding=identity&presign=1", follow_redirects=False)
        assert id_res.status_code == 200
        assert id_res.json()["direct"] is True
        assert id_res.json()["url"] == f"https://cdn.example.test/{share_bundle_chunk_key(share_id, digest, 'identity')}"


def test_local_stored_object_get_avoids_verify_object_double_read(tmp_path, monkeypatch):
    app, _db, _remote, local = _make_app(tmp_path, remote=False, require_auth=True)
    verify_calls = []
    original_verify = local.verify_object

    def tracked_verify(*args, **kwargs):
        verify_calls.append(args[0])
        return original_verify(*args, **kwargs)

    monkeypatch.setattr(local, "verify_object", tracked_verify)
    with TestClient(app) as client:
        assert client.put("/api/backups/fast-read", headers=ALICE, content=BACKUP_BYTES).status_code == 200
        verify_calls.clear()
        head_res = client.head("/api/backups/fast-read", headers=ALICE)
        assert head_res.status_code == 200
        assert int(head_res.headers["content-length"]) == len(BACKUP_BYTES)
        get_res = client.get("/api/backups/fast-read", headers=ALICE)
        assert get_res.status_code == 200
        assert get_res.content == BACKUP_BYTES
        assert verify_calls == []


def test_local_owner_and_backup_names_are_case_sensitive(tmp_path):
    local = LocalDiskStorage(tmp_path / "blobs")
    keys = [
        backup_key("alice", "manual"), backup_key("ALICE", "manual"), backup_key("alice", "MANUAL"),
        thumbnail_key(PDF_SHA256, owner="alice"), thumbnail_key(PDF_SHA256, owner="ALICE"),
    ]
    assert len({str(local.path_for(key)).casefold() for key in keys}) == len(keys)
    for key in keys:
        local.put_bytes(key, key.encode())
    assert [local.get_bytes(key) for key in keys] == [key.encode() for key in keys]


def test_dual_mode_serves_existing_local_objects(tmp_path):
    app, _db, remote, local = _make_app(tmp_path, dual=True)
    with TestClient(app) as client:
        assert client.put(f"/api/blobs/{PDF_SHA256}", headers=ALICE, content=PDF_DATA).status_code == 200
        local.put_bytes(thumbnail_key(PDF_SHA256, owner="alice"), MANIFEST_BYTES)
        backup = backup_key("alice", "legacy")
        local.put_bytes(backup, BACKUP_BYTES)

        manifest = client.get(f"/api/thumbnails/{PDF_SHA256}/manifest", headers=ALICE, follow_redirects=False)
        assert manifest.status_code == 200 and manifest.content == MANIFEST_BYTES
        head = client.head("/api/backups/legacy", headers=ALICE, follow_redirects=False)
        assert head.status_code == 200 and head.headers["content-length"] == str(len(BACKUP_BYTES))
        download = client.get("/api/backups/legacy", headers=ALICE, follow_redirects=False)
        assert download.status_code == 200 and download.content == BACKUP_BYTES
        assert not remote.presigned_downloads
        assert client.delete("/api/backups/legacy", headers=ALICE).status_code == 200
        assert local.get_bytes(backup) is None
