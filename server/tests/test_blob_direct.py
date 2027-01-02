import base64
import hashlib
from pathlib import Path
import sqlite3
import time
from unittest.mock import Mock

from fastapi.testclient import TestClient
import httpx
import pytest

from server.app.db import Database
from server.app.blob_transfer import BlobTransfer
from server.app.main import create_app
from server.app.storage import (
    DualWriteStorage, LocalDiskStorage, ObjectMeta, PresignedDownload, PresignedMultipartUpload, PresignedPart,
    PresignedUpload, S3CompatibleStorage, blob_key,
)

ALICE = {"Authorization": "Bearer alice"}
BOB = {"Authorization": "Bearer bob"}
DATA = b"example content"
DIGEST = hashlib.sha256(DATA).hexdigest()
URL = f"/api/blobs/{DIGEST}"
SIZE = {"size": len(DATA)}
MD5 = base64.b64encode(hashlib.md5(DATA).digest()).decode()
REQUEST = {**SIZE, "content_type": "application/pdf", "content_md5": MD5}


class Remote(LocalDiskStorage):
    backend = "oss"

    def __init__(self, root):
        super().__init__(root)
        self.verified = []
        self.completed = []

    def verify_object(self, key, expected_size=None, expected_sha256=None):
        self.verified.append((key, expected_size, expected_sha256))
        return super().verify_object(key, expected_size, expected_sha256)

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        assert forbid_overwrite
        return PresignedUpload(key, time.time() + ttl, {
            "Content-MD5": content_md5, "x-oss-forbid-overwrite": "true",
        })

    def presign_multipart_upload(self, key, size, content_type, part_size=8 * 1024**2, ttl=900):
        return PresignedMultipartUpload("provider-id", [PresignedPart(1, key)], part_size, time.time() + ttl)

    def complete_multipart_upload(self, key, upload_id, parts):
        self.completed.append((upload_id, parts))
        self.put_bytes(key, DATA, forbid_overwrite=True)

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True):
        return PresignedDownload(f"https://storage.example/{key}", time.time() + ttl, supports_range)


@pytest.fixture
def direct(tmp_path):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    remote = Remote(tmp_path / "remote")
    local = LocalDiskStorage(tmp_path / "blobs")
    app = create_app(db, require_auth=True, resolve_bearer={"alice": "a", "bob": "b"}.get,
                     blob_dir=local.root, media_storage=DualWriteStorage(remote, local))
    with TestClient(app) as client:
        yield client, db, remote


def test_direct_upload_never_grants_ownership_for_another_users_object(direct):
    client, db, remote = direct
    assert client.put(URL, headers=ALICE, content=DATA).json()["stored"]
    assert remote.get_bytes(blob_key(DIGEST)) == DATA
    assert client.head(URL, headers=BOB).status_code == 404
    assert client.get(URL + "/url", headers=BOB).status_code == 404
    assert client.post(URL + "/commit", headers=BOB, json=SIZE).status_code == 404
    assert client.post(URL + "/presign-upload", headers=ALICE, json=REQUEST).json() == {"already_exists": True}
    plan = client.post(URL + "/presign-upload", headers=BOB, json=REQUEST).json()
    assert plan["direct"] and not plan["already_exists"] and plan["url"] != blob_key(DIGEST)
    assert plan["required_headers"] == {"Content-MD5": MD5, "x-oss-forbid-overwrite": "true"}
    commit = {**SIZE, "session_id": plan["session_id"]}
    assert client.post(URL + "/commit", headers=BOB, json=commit).status_code == 409
    remote.put_bytes(plan["url"], b"x" * len(DATA))
    assert client.post(URL + "/commit", headers=BOB, json=commit).status_code == 409
    assert client.head(URL, headers=BOB).status_code == 404
    remote.put_bytes(plan["url"], DATA)
    assert client.post(URL + "/commit", headers=BOB, json=commit).json()["stored"]
    assert (plan["url"], len(DATA), DIGEST) in remote.verified
    assert remote.get_bytes(plan["url"]) is None
    assert not client.post(URL + "/commit", headers=BOB, json=commit).json()["stored"]
    assert client.head(URL, headers=BOB).headers["content-length"] == str(len(DATA))
    assert db.owned_blob("b", DIGEST)["storage_key"] == blob_key(DIGEST)
    result = client.get(URL + "/url?purpose=export&ttl=90", headers=BOB, follow_redirects=False)
    assert result.status_code == 200
    meta = result.json()
    assert meta["purpose"] == "export" and meta["size"] == len(DATA) and meta["supports_range"]
    assert meta["storage_backend"] == "oss" and meta["url"].endswith(blob_key(DIGEST))
    assert time.time() + 85 < meta["expires_at"] <= time.time() + 90
    redirected = client.get(URL, headers=ALICE, follow_redirects=False)
    assert redirected.status_code == 302
    assert redirected.headers["location"].endswith(blob_key(DIGEST))
    assert redirected.headers["cache-control"] == "private, no-store"
    partial = client.get(URL + "?redirect=false", headers={**BOB, "Range": "bytes=1-3"})
    assert partial.status_code == 206 and partial.content == DATA[1:4]
    assert client.get(URL + "?redirect=false", headers=ALICE).content == DATA


def test_guest_share_blob_view_and_cors_streaming(direct, monkeypatch):
    monkeypatch.setenv("ALLOW_PUBLIC_ANON_SHARE", "true")
    client, _, _ = direct
    assert client.put(URL, headers=ALICE, content=DATA).status_code == 200
    workspace_id = "guest-blob-workspace"
    operations = [
        {
            "opId": "workspace", "documentId": workspace_id, "collection": "documents", "entityId": workspace_id,
            "action": "put", "timestamp": 1, "value": {"id": workspace_id, "kind": "workspace", "title": "Share"},
        },
        {
            "opId": "image", "documentId": workspace_id, "collection": "images", "entityId": "image",
            "action": "put", "timestamp": 2, "value": {"id": "image", "imageSha256": DIGEST},
        },
    ]
    assert client.post("/api/sync/ops", headers=ALICE, json={"operations": operations}).status_code == 200
    share = client.put(f"/api/workspaces/{workspace_id}/share-policy", headers=ALICE,
                       json={"link_access": "public_view", "allow_fork_export": False})
    assert share.status_code == 200, share.text
    token = share.json()["share_token"]
    token_headers = {"X-InkOS-Share-Token": token}
    cors_headers = {**token_headers, "Sec-Fetch-Mode": "cors"}

    view = client.get(URL + "/url?purpose=view", headers=cors_headers)
    assert view.status_code == 200, view.text
    assert view.json()["purpose"] == "view" and view.json()["direct"]
    assert view.json()["url"].startswith("https://storage.example/")
    export = client.get(URL + "/url?purpose=export", headers=cors_headers)
    assert export.status_code == 403 and export.json()["code"] == "FORK_EXPORT_DISABLED"

    share_url = f"/api/share/{token}/blobs/{DIGEST}"
    for url in (URL, share_url):
        streamed = client.get(url, headers=cors_headers, follow_redirects=False)
        assert streamed.status_code == 200 and streamed.content == DATA
        ranged = client.get(url, headers={**cors_headers, "Range": "bytes=1-3"}, follow_redirects=False)
        assert ranged.status_code == 206 and ranged.content == DATA[1:4]
        cached = client.get(url, headers={**cors_headers, "If-None-Match": streamed.headers["etag"]},
                            follow_redirects=False)
        assert cached.status_code == 304
        for suffix, headers in (("", token_headers), ("?redirect=true", cors_headers)):
            redirected = client.get(url + suffix, headers=headers, follow_redirects=False)
            assert redirected.status_code == 302
            assert redirected.headers["location"].startswith("https://storage.example/")
        explicit_stream = client.get(url + "?redirect=false", headers=token_headers, follow_redirects=False)
        assert explicit_stream.status_code == 200 and explicit_stream.content == DATA

    auth_cors = {**ALICE, "Sec-Fetch-Mode": "CORS"}
    assert client.get(URL, headers=auth_cors, follow_redirects=False).status_code == 200
    assert client.get(share_url, headers=auth_cors, follow_redirects=False).status_code == 200
    assert client.get(share_url, headers={"Sec-Fetch-Mode": "cors"}, follow_redirects=False).status_code == 302


@pytest.mark.parametrize("backend", ["local", ""])
def test_missing_local_blob_is_not_readable_or_present(direct, monkeypatch, backend):
    client, db, remote = direct
    db.put_blob_owner("a", DIGEST, size=len(DATA), backend=backend, key=blob_key(DIGEST))
    for method, url in (("HEAD", URL), ("GET", URL), ("GET", URL + "/url")):
        response = client.request(method, url, headers=ALICE)
        assert response.status_code == 404
        if method == "GET":
            assert response.json() == {"detail": "Blob not found"}

    local_digest = hashlib.sha256(b"on disk").hexdigest()
    db.put_blob_owner("a", local_digest, key=blob_key(local_digest))
    (client.app.state.blob_dir / local_digest).write_bytes(b"on disk")
    remote_digest = hashlib.sha256(b"in object storage").hexdigest()
    db.put_blob_owner("a", remote_digest, backend="oss", key=blob_key(remote_digest))
    remote_head = Mock(side_effect=AssertionError("Blob checks must not probe remote storage"))
    monkeypatch.setattr(remote, "verify_object", remote_head)
    response = client.post("/api/blobs/check", headers=ALICE, json={
        "hashes": [DIGEST, local_digest, remote_digest, DIGEST],
    })
    assert response.status_code == 200
    assert response.json() == {"present": [local_digest, remote_digest], "missing": [DIGEST]}
    remote_head.assert_not_called()


@pytest.mark.parametrize(("source", "contents"), [
    ("stored-key", DATA), ("flat", DATA), ("database", DATA), ("database", b""),
])
def test_local_reads_use_actual_size_and_legacy_sources(direct, source, contents):
    client, db, _ = direct
    digest = hashlib.sha256(contents).hexdigest()
    url = f"/api/blobs/{digest}"
    key = f"legacy/{digest}"
    local = LocalDiskStorage(client.app.state.blob_dir)
    if source == "stored-key":
        local.put_bytes(key, contents)
    elif source == "flat":
        local.put_bytes(blob_key(digest), contents)
    else:
        db.put_blob("a", digest, contents)
    db.put_blob_owner("a", digest, size=len(contents) + 1, key=key)

    head = client.head(url, headers=ALICE)
    assert head.status_code == 200 and head.headers["content-length"] == str(len(contents))
    response = client.get(url, headers=ALICE)
    assert response.status_code == 200 and response.content == contents
    download = client.get(url + "/url", headers=ALICE)
    assert download.status_code == 200
    assert download.json()["size"] == len(contents) and download.json()["url"] == url
    check = client.post("/api/blobs/check", headers=ALICE, json={"hashes": [digest]})
    assert check.json() == {"present": [digest], "missing": []}


@pytest.mark.parametrize("dual", [False, True])
def test_commit_promotes_without_reading_back_bytes(tmp_path, dual):
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    remote = Remote(tmp_path / "remote")
    local = LocalDiskStorage(tmp_path / "blobs")
    meta = ObjectMeta(len(DATA), etag="version", content_md5=MD5)
    objects = {}

    def copy(source, destination, verified, content_type):
        objects[destination] = objects.pop(source)

    remote.verify_object = Mock(side_effect=lambda key, **kwargs: objects.get(key))
    remote.promote_verified = Mock(side_effect=copy)
    remote.delete = Mock(side_effect=lambda key: objects.pop(key, None) is not None)
    remote.get_bytes = local.get_bytes = Mock(side_effect=AssertionError("Unexpected object GET"))
    storage = DualWriteStorage(remote, local) if dual else remote
    assert storage.promote_verified is remote.promote_verified
    app = create_app(db, require_auth=False, blob_dir=local.root, media_storage=storage)
    with TestClient(app) as client:
        plan = client.post(URL + "/presign-upload", json=REQUEST).json()
        source = plan["url"]
        objects[source] = meta
        commit = {**SIZE, "session_id": plan["session_id"]}
        assert client.post(URL + "/commit", json=commit).json()["stored"]
        remote.verify_object.assert_called_once_with(source, expected_size=len(DATA), expected_sha256=DIGEST)
        assert not client.post(URL + "/commit", json=commit).json()["stored"]
        remote.promote_verified.assert_called_once_with(source, blob_key(DIGEST), meta, REQUEST["content_type"])
        assert objects == {blob_key(DIGEST): meta}
        remote.get_bytes.assert_not_called()


@pytest.mark.parametrize("capability", [{}, {"supports_unsigned_multipart": False}], ids=["omitted", "false"])
def test_legacy_multipart_uses_proxy_without_creating_an_upload(direct, monkeypatch, capability):
    client, db, remote = direct
    presign_multipart_upload = Mock(wraps=remote.presign_multipart_upload)
    monkeypatch.setattr(remote, "presign_multipart_upload", presign_multipart_upload)
    response = client.post(URL + "/presign-upload", headers=ALICE, json={"size": 16 * 1024**2 + 1, **capability})
    assert response.status_code == 200
    assert response.json() == {
        "already_exists": False, "mode": "proxy", "direct": False, "method": "PUT", "url": URL,
    }
    presign_multipart_upload.assert_not_called()
    with db.transaction() as run:
        assert run("SELECT 1 FROM blob_uploads").fetchone() is None


@pytest.mark.parametrize("capability", [{}, {"supports_unsigned_multipart": False}], ids=["omitted", "false"])
def test_single_part_presign_does_not_require_multipart_capability(direct, capability):
    client, _, _ = direct
    response = client.post(URL + "/presign-upload", headers=ALICE, json={
        **REQUEST, "multipart_threshold": len(DATA), **capability,
    })
    assert response.status_code == 200
    plan = response.json()
    assert plan["direct"] is True and plan["mode"] == "single"
    assert plan["required_headers"]["Content-MD5"] == MD5


def test_multipart_commit_is_scoped_and_retryable(direct):
    client, db, remote = direct
    response = client.post(URL + "/presign-upload", headers=ALICE, json={
        **SIZE, "multipart_threshold": 1, "supports_unsigned_multipart": True,
    })
    assert response.status_code == 200
    plan = response.json()
    assert plan["direct"] is True and plan["already_exists"] is False
    assert plan["mode"] == "multipart" and plan["part_size"] == 8 * 1024**2
    parts = [{"part_number": 1, "etag": "test-etag"}]
    commit = {**SIZE, "session_id": plan["session_id"], "upload_id": plan["upload_id"], "parts": parts}
    assert client.post(URL + "/commit", headers=BOB, json=commit).status_code == 404
    assert client.post(URL + "/commit", headers=ALICE, json={**commit, "size": 0}).status_code == 409
    assert client.post(URL + "/commit", headers=ALICE, json={**commit, "upload_id": "other"}).status_code == 409
    response = client.post(URL + "/commit", headers=ALICE, json=commit)
    assert response.status_code == 200 and response.json()["stored"] is True
    retry = client.post(URL + "/commit", headers=ALICE, json=commit)
    assert retry.status_code == 200 and retry.json()["stored"] is False
    assert remote.completed == [("provider-id", parts)]
    assert db.pending_blob_upload("a", DIGEST) is None
    assert db.owned_blob("b", DIGEST) is None


def test_incomplete_signed_headers_fail_closed(direct, monkeypatch):
    client, db, remote = direct
    monkeypatch.setattr(remote, "presign_upload", lambda *args, **kwargs: PresignedUpload(
        "https://storage.example/unsigned", time.time() + 900, {"Content-MD5": MD5},
    ))
    result = client.post(URL + "/presign-upload", headers=BOB, json=REQUEST)
    assert result.status_code == 502
    assert db.pending_blob_upload("b", DIGEST) is None


def test_wrong_md5_and_expired_sessions_are_rejected(direct):
    client, db, remote = direct
    sign = URL + "/presign-upload"
    assert client.post(sign, headers=ALICE, json={**REQUEST, "content_md5": "junk"}).status_code == 400
    assert client.post(sign, headers=ALICE, json=SIZE).json()["mode"] == "proxy"
    wrong = base64.b64encode(bytes(16)).decode()
    plan = client.post(sign, headers=ALICE, json={**REQUEST, "content_md5": wrong}).json()
    remote.put_bytes(plan["url"], DATA)
    assert client.post(URL + "/commit", headers=ALICE, json=SIZE).status_code == 409
    with db.transaction(write=True) as run:
        run("UPDATE blob_uploads SET expires_at = 0")
    assert client.post(URL + "/commit", headers=ALICE, json=SIZE).status_code == 404
    assert not db.existing_blobs("a", [DIGEST])
    BlobTransfer(db, remote, client.app.state.blob_dir).cleanup_expired()
    assert remote.get_bytes(plan["url"]) is None
    with db.transaction() as run:
        assert run("SELECT 1 FROM blob_uploads").fetchone() is None


def test_proxy_plan_and_legacy_database_upgrade(tmp_path):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as conn:
        conn.executescript("""
            CREATE TABLE blob_owners (owner TEXT, sha256 TEXT, PRIMARY KEY (owner, sha256));
            CREATE TABLE blob_contents (sha256 TEXT PRIMARY KEY, contents BLOB);
            CREATE TABLE snapshots (owner TEXT, doc_id TEXT, id TEXT, created_at BIGINT, state TEXT,
                                    PRIMARY KEY (owner, doc_id, id));
            INSERT INTO snapshots VALUES ('local', 'doc', 'manual', 10, '{}');
        """)
        conn.execute("INSERT INTO blob_owners VALUES ('local', ?)", (DIGEST,))
        conn.execute("INSERT INTO blob_contents VALUES (?, ?)", (DIGEST, DATA))
    conn.close()
    db = Database(f"sqlite:///{path}")
    db.initialize()
    with TestClient(create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")) as client:
        assert client.get(URL).content == DATA
        assert client.get(URL + "/url").json()["size"] == len(DATA)
        with db.transaction() as run:
            old = run("SELECT * FROM snapshots").fetchone()
            assert old["ops_namespace"] == "personal" and old["storage_backend"] == "local"
            assert old["tombstone_at"] is None
        url = "/api/blobs/" + hashlib.sha256(b"new").hexdigest()
        plan = client.post(url + "/presign-upload", json={"size": 3}).json()
        assert plan["mode"] == "proxy" and not plan["direct"]
        assert client.put(plan["url"], content=b"new").status_code == 200
        assert client.post(url + "/commit", json={"size": 3}).status_code == 200
        assert client.get(url + "/url").json()["url"] == url
        assert client.get(url, headers={"Range": "bytes=-1"}).content == b"w"


def test_s3_commit_verifies_via_head_checksum_and_rejects_mismatch(tmp_path):
    payload = b"direct-s3-pdf-payload"
    digest = hashlib.sha256(payload).hexdigest()
    sha256_b64 = base64.b64encode(bytes.fromhex(digest)).decode("ascii")
    md5 = base64.b64encode(hashlib.md5(payload).digest()).decode("ascii")
    methods = []
    staged_checksum = sha256_b64
    objects = {}

    def handle(request):
        methods.append(request.method)
        key = request.url.path.removeprefix("/media/")
        if request.method == "HEAD":
            assert request.headers["x-amz-checksum-mode"] == "ENABLED"
            if key not in objects:
                return httpx.Response(404)
            return httpx.Response(200, headers={
                "Content-Length": str(len(payload)),
                "ETag": '"v1"',
                "x-amz-checksum-sha256": staged_checksum,
            })
        if request.method == "POST" and "uploads" in request.url.params:
            return httpx.Response(200, text="<Upload><UploadId>copy-1</UploadId></Upload>")
        if request.method == "PUT" and request.url.params.get("uploadId") == "copy-1":
            objects[key] = payload
            return httpx.Response(200, text='<CopyPartResult><ETag>"copied"</ETag></CopyPartResult>')
        if request.method == "POST" and request.url.params.get("uploadId") == "copy-1":
            return httpx.Response(200, text="<CompleteMultipartUploadResult/>")
        if request.method == "DELETE":
            objects.pop(key, None)
            return httpx.Response(204)
        raise AssertionError(f"Unexpected {request.method} {request.url}")

    store = S3CompatibleStorage(
        "https://s3.example.test", "media", "access", "secret",
        client=httpx.Client(transport=httpx.MockTransport(handle)),
    )
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs", media_storage=store)
    url = f"/api/blobs/{digest}"
    with TestClient(app) as client:
        plan = client.post(url + "/presign-upload", json={
            "size": len(payload), "content_type": "application/pdf", "content_md5": md5,
        }).json()
        assert plan["required_headers"]["x-amz-checksum-sha256"] == sha256_b64
        staged_key = plan["url"].split("/media/", 1)[1].split("?", 1)[0]
        objects[staged_key] = payload

        # Mismatched provider checksum must be rejected with HTTP 409 without any GET.
        staged_checksum = base64.b64encode(hashlib.sha256(b"wrong").digest()).decode("ascii")
        bad = client.post(url + "/commit", json={"size": len(payload), "session_id": plan["session_id"]})
        assert bad.status_code == 409
        assert "GET" not in methods

        # Matching provider checksum verifies via HEAD only and promotes server-side.
        staged_checksum = sha256_b64
        ok = client.post(url + "/commit", json={"size": len(payload), "session_id": plan["session_id"]})
        assert ok.status_code == 200 and ok.json()["stored"] is True
        assert "GET" not in methods
        assert blob_key(digest) in objects
        assert staged_key not in objects


def test_s3_blob_and_share_downloads_redirect_by_default_and_stream_when_disabled(tmp_path, monkeypatch):
    payload = b"B" * (160 * 1024)
    digest = hashlib.sha256(payload).hexdigest()
    legacy_payload = b"legacy-local-disk-blob"
    legacy_digest = hashlib.sha256(legacy_payload).hexdigest()

    def handle(request):
        if request.method == "GET":
            return httpx.Response(200, content=payload)
        raise AssertionError(f"Unexpected {request.method} {request.url}")

    s3_store = S3CompatibleStorage(
        "https://s3.example.test", "media", "access", "secret",
        client=httpx.Client(transport=httpx.MockTransport(handle)),
    )
    monkeypatch.setattr(s3_store, "get_bytes", Mock(side_effect=AssertionError("Must not call get_bytes")))
    local = LocalDiskStorage(tmp_path / "blobs")
    local.put_bytes(blob_key(legacy_digest), legacy_payload)
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    app = create_app(
        db, require_auth=True, resolve_bearer={"alice": "a"}.get,
        blob_dir=local.root, media_storage=DualWriteStorage(s3_store, local),
    )
    with TestClient(app) as client:
        db.put_blob_owner("a", digest, size=len(payload), backend="s3", key=blob_key(digest))
        db.put_blob_owner("a", legacy_digest, size=len(legacy_payload), backend="local", key=blob_key(legacy_digest))
        # Seed a workspace referencing the S3 blob and create a share link.
        op = {
            "opId": "op-1", "documentId": "ws-1", "collection": "documents", "entityId": "ws-1",
            "action": "put", "timestamp": 1,
            "value": {"id": "ws-1", "kind": "workspace", "title": "Shared", "sourceSha256": digest},
        }
        assert client.post("/api/sync/ops", headers=ALICE, json={"operations": [op]}).status_code == 200
        token = client.post("/api/shares", headers=ALICE, json={"workspaceId": "ws-1"}).json()["token"]

        # Default GET /api/blobs/{sha256} redirects 302 with Cache-Control: private, no-store.
        blob_redir = client.get(f"/api/blobs/{digest}", headers=ALICE, follow_redirects=False)
        assert blob_redir.status_code == 302
        assert blob_redir.headers["location"].startswith("https://s3.example.test/media/")
        assert blob_redir.headers["cache-control"] == "private, no-store"

        # Default GET /api/share/{token}/blobs/{sha256} redirects 302 with Cache-Control: private, no-store.
        share_redir = client.get(f"/api/share/{token}/blobs/{digest}", follow_redirects=False)
        assert share_redir.status_code == 302
        assert share_redir.headers["location"].startswith("https://s3.example.test/media/")
        assert share_redir.headers["cache-control"] == "private, no-store"

        # redirect=false streams in 64 KB chunks without calling get_bytes.
        blob_proxy = client.get(f"/api/blobs/{digest}?redirect=false", headers=ALICE)
        assert blob_proxy.status_code == 200 and blob_proxy.content == payload
        share_proxy = client.get(f"/api/share/{token}/blobs/{digest}?redirect=false")
        assert share_proxy.status_code == 200 and share_proxy.content == payload
        s3_store.get_bytes.assert_not_called()

        # DualWriteStorage legacy local blob serves directly without redirecting.
        legacy_resp = client.get(f"/api/blobs/{legacy_digest}", headers=ALICE, follow_redirects=False)
        assert legacy_resp.status_code == 200 and legacy_resp.content == legacy_payload


def test_store_file_streams_multimegabyte_blob_to_s3_without_read_bytes(tmp_path, monkeypatch):
    payload = b"M" * (2 * 1024 * 1024 + 123)
    digest = hashlib.sha256(payload).hexdigest()
    staged = tmp_path / "staged-2mb.bin"
    staged.write_bytes(payload)
    uploaded = bytearray()

    def handle(request):
        assert request.method == "PUT"
        assert request.headers["Content-Length"] == str(len(payload))
        assert request.headers["x-amz-checksum-sha256"] == base64.b64encode(bytes.fromhex(digest)).decode("ascii")
        uploaded.extend(request.read())
        return httpx.Response(200)

    store = S3CompatibleStorage(
        "https://s3.example.test", "media", "access", "secret",
        client=httpx.Client(transport=httpx.MockTransport(handle)),
    )
    db = Database(f"sqlite:///{tmp_path / 'app.db'}")
    db.initialize()
    transfer = BlobTransfer(db, store, tmp_path / "blobs")
    monkeypatch.setattr(Path, "read_bytes", lambda self: pytest.fail("store_file must not call Path.read_bytes()"))
    assert transfer.store_file("alice", digest, staged) is True
    assert bytes(uploaded) == payload
    db.close()


def test_local_disk_origin_only_never_redirects_and_preserves_head_range(tmp_path):
    payload = b"0123456789abcdef"
    digest = hashlib.sha256(payload).hexdigest()
    db = Database(f"sqlite:///{tmp_path / 'local.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    url = f"/api/blobs/{digest}"
    with TestClient(app) as client:
        assert client.put(url, content=payload).status_code == 200
        head = client.head(url)
        assert head.status_code == 200 and head.headers["content-length"] == str(len(payload))
        full = client.get(url, follow_redirects=False)
        assert full.status_code == 200 and full.content == payload
        explicit = client.get(url + "?redirect=true", follow_redirects=False)
        assert explicit.status_code == 200 and explicit.content == payload
        ranged = client.get(url, headers={"Range": "bytes=4-9"}, follow_redirects=False)
        assert ranged.status_code == 206 and ranged.content == payload[4:10]
        assert ranged.headers["content-range"] == f"bytes 4-9/{len(payload)}"

