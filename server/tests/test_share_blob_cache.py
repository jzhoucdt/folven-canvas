from concurrent.futures import Future, ThreadPoolExecutor
from threading import Barrier, Event
from types import SimpleNamespace

from server.app import share_rooms
from server.tests.test_collab_governance_phase5 import (
    BOB,
    BOB_ID,
    OWNER,
    OWNER_ID,
    WS,
    env,
    invite,
    layer,
    policy,
    push,
    root_document,
    share_api,
    upload,
)
from server.tests.test_share_rooms import SHARE_SESSION, operation


def annotation(collection, entity, digest, *, timestamp=10, layer_id="original"):
    return operation(collection, entity, timestamp=timestamp, value={"layerId": layer_id, "blobSha256": digest})


def count_blob_loads(monkeypatch):
    loads = []
    load = share_rooms.load_workspace_annotations

    def tracked(*args, **kwargs):
        if kwargs["blobs_only"]:
            loads.append(kwargs["viewer"])
        return load(*args, **kwargs)

    monkeypatch.setattr(share_rooms, "load_workspace_annotations", tracked)
    return loads


def test_share_blob_cache_coalesces_60_concurrent_lookups(env, monkeypatch):
    image, clip = upload(env, b"shared image"), upload(env, b"shared clip")
    push(env, annotation("images", "img", image), annotation("clips", "clip", clip))
    share = env.db.get_share_by_id(policy(env, "public_view")["share_id"])
    service = env.app.state.share_service
    loads = count_blob_loads(monkeypatch)
    load = share_rooms.load_workspace_annotations
    waiting = Event()

    class TrackedFuture(Future):
        def result(self):
            waiting.set()
            return super().result(timeout=15)

    def wait_for_contender(*args, **kwargs):
        assert waiting.wait(15)
        return load(*args, **kwargs)

    monkeypatch.setattr(share_rooms, "Future", TrackedFuture)
    monkeypatch.setattr(share_rooms, "load_workspace_annotations", wait_for_contender)
    start = Barrier(60, timeout=15)

    def lookup(digest):
        start.wait()
        return service.share_blob_owner(share, digest)

    with ThreadPoolExecutor(max_workers=60) as workers:
        assert list(workers.map(lookup, [image, clip] * 30)) == [OWNER_ID] * 60
    assert loads == [None]


def test_blob_cache_refreshes_for_shared_ops_private_documents_and_ownership(env, monkeypatch):
    shared = upload(env, b"workspace image")
    clip = upload(env, b"collaborator clip", headers=BOB)
    # Legacy imports can contain an element before its layer is registered.
    env.db.append_operations(OWNER_ID, [annotation("images", "img", shared, layer_id="draft")])
    invite(env)
    share = policy(env, "public_view")
    base = share_api(share) + "/blobs/"
    loads = count_blob_loads(monkeypatch)

    assert env.client.get(base + shared).content == b"workspace image"
    assert env.client.get(base + clip).status_code == 404
    assert loads == [None]

    push(env, annotation("clips", "clip", clip, timestamp=11), headers=BOB)
    assert env.client.get(base + clip).content == b"collaborator clip"
    assert loads == [None, None]
    with env.db.transaction(write=True) as run:
        run("DELETE FROM blob_owners WHERE owner = ? AND sha256 = ?", (BOB_ID, clip))
    assert env.client.get(base + clip).status_code == 404
    assert loads == [None, None]
    assert upload(env, b"collaborator clip", headers=BOB) == clip
    assert env.client.get(base + clip).status_code == 200
    assert loads == [None, None]

    # The same hash can appear on an annotation and as a document source.
    # Document sources must never fall back to a collaborator's ownership.
    push(env, root_document(12, layer("original", OWNER_ID), sourceSha256=clip))
    assert env.client.get(base + clip).status_code == 404
    assert loads == [None, None]

    assert env.client.get(base + shared, headers=OWNER).status_code == 200
    push(env, root_document(13, layer("original", OWNER_ID), layer("draft", OWNER_ID, private=True)))
    assert env.client.get(base + shared, headers=OWNER).status_code == 200
    assert env.client.get(base + shared).status_code == 404
    assert env.client.get(base + shared, headers=BOB).status_code == 404
    assert loads == [None, None, OWNER_ID, OWNER_ID, None, BOB_ID]

    push(env, operation("images", "img", timestamp=14, action="delete"))
    assert env.client.get(base + shared, headers=OWNER).status_code == 404


def test_blob_cache_reauthorizes_after_same_second_policy_acl_and_revocation_changes(env, monkeypatch):
    digest = upload(env, b"invited image")
    push(env, annotation("images", "img", digest))
    invite(env, role="viewer")
    share = policy(env, "public_view", allow_fork_export=False)
    before = env.db.get_share_by_id(share["share_id"])
    base = share_api(share)
    path = f"{base}/blobs/{digest}"
    loads = count_blob_loads(monkeypatch)

    assert env.client.get(path).status_code == 200
    assert env.client.get(path, headers=BOB).status_code == 200
    assert loads == [None, BOB_ID]

    updated = policy(env, "public_view", allow_fork_export=True)
    assert share_api(updated) == base
    # Force the coarse timestamp to match the already cached policy revision.
    with env.db.transaction(write=True) as run:
        run("UPDATE workspace_shares SET updated_at = ? WHERE id = ?", (before["updated_at"], share["share_id"]))
    assert env.client.get(path).status_code == 200
    assert loads == [None, BOB_ID, None]

    updated = policy(env, "invited_only", password="blob-cache-password")
    assert share_api(updated) == base
    assert env.client.get(path).status_code == 403
    assert env.client.get(path, headers=BOB).status_code == 401
    unlocked = env.client.post(base + "/unlock", headers=BOB, json={"password": "blob-cache-password"})
    assert unlocked.status_code == 200
    headers = {**BOB, SHARE_SESSION: unlocked.json()["sessionToken"]}
    assert env.client.get(path, headers=headers).status_code == 200

    node = env.db.get_acl_node("workspace", WS)
    env.db.upsert_acl_entry(node["id"], BOB_ID, "user", "commenter")
    assert env.client.get(path, headers=headers).status_code == 200
    assert loads == [None, BOB_ID, None, BOB_ID, BOB_ID]
    env.db.delete_acl_entry(node["id"], BOB_ID)
    assert env.client.get(path, headers=headers).status_code == 403
    env.db.revoke_share(OWNER_ID, share["share_id"])
    assert env.client.get(path, headers=headers).status_code == 404


def test_blob_cache_refreshes_when_an_old_op_is_retired_without_advancing_heads(env, monkeypatch):
    image = upload(env, b"retired image")
    cursor, _ = push(env, annotation("images", "img", image), operation("notes", "later", timestamp=11))
    share = policy(env, "public_view")
    path = f"{share_api(share)}/blobs/{image}"
    loads = count_blob_loads(monkeypatch)
    assert env.client.get(path).status_code == 200

    with env.db.transaction(write=True) as run:
        env.db._retire_operations(run, "o.cursor = ?", (cursor,))

    assert env.client.get(path).status_code == 404
    assert loads == [None, None]


def test_blob_cache_expires_and_evicts_the_least_recently_used_viewer(env, monkeypatch):
    digest = upload(env, b"recent image")
    push(env, annotation("images", "img", digest))
    share = env.db.get_share_by_id(policy(env, "public_view")["share_id"])
    service = env.app.state.share_service
    loads = count_blob_loads(monkeypatch)
    clock = SimpleNamespace(now=0)
    monkeypatch.setattr(share_rooms, "time", SimpleNamespace(monotonic=lambda: clock.now))
    monkeypatch.setattr(share_rooms, "_now", lambda: 0)
    monkeypatch.setattr(share_rooms, "_SHARE_BLOB_CACHE_SIZE", 2)

    for viewer in (None, OWNER_ID, None, BOB_ID, None, OWNER_ID):
        assert service.share_blob_owner(share, digest, viewer=viewer) == OWNER_ID
    assert loads == [None, OWNER_ID, BOB_ID, OWNER_ID]

    clock.now = share_rooms._SHARE_BLOB_CACHE_TTL
    assert service.share_blob_owner(share, digest) == OWNER_ID
    assert loads == [None, OWNER_ID, BOB_ID, OWNER_ID, None]
