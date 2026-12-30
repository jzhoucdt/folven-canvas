"""Regression tests for put + patch entity_heads linking, history reads, and compaction safety."""

import json
import pytest

from server.app.compaction import compact_superseded_operations
from server.app.db import Database


def _stroke_put(op_id: str, entity_id: str, *, doc_id: str = "board-1", ts: int = 100, x: float = 260.0):
    return {
        "opId": op_id,
        "documentId": doc_id,
        "collection": "strokes",
        "entityId": entity_id,
        "action": "put",
        "timestamp": ts,
        "value": {
            "id": entity_id,
            "targetId": f"board:{doc_id}",
            "points": [{"x": x, "y": -3570.0, "p": 0.5}],
            "updatedAt": ts,
        },
    }


def _stroke_patch(op_id: str, entity_id: str, *, doc_id: str = "board-1", ts: int = 200, text: str = "Ax=b"):
    return {
        "opId": op_id,
        "documentId": doc_id,
        "collection": "strokes",
        "entityId": entity_id,
        "action": "patch",
        "timestamp": ts,
        "value": {
            "id": entity_id,
            "targetId": f"board:{doc_id}",
            "cluster_id": "cluster-1",
            "transcription": {"text": text},
            "updatedAt": ts,
        },
    }


def _stroke_delete(op_id: str, entity_id: str, *, doc_id: str = "board-1", ts: int = 300):
    return {
        "opId": op_id,
        "documentId": doc_id,
        "collection": "strokes",
        "entityId": entity_id,
        "action": "delete",
        "timestamp": ts,
    }


@pytest.fixture
def db(tmp_path):
    database = Database(f"sqlite:///{tmp_path / 'put_patch_heads.sqlite3'}")
    database.initialize()
    yield database
    database.close()


def _grant_workspace_owner(db: Database, owner_id: str, workspace_id: str):
    with db.transaction(write=True) as run:
        run(
            "INSERT INTO acl_nodes (id, res_kind, res_id, parent_id, inherit) VALUES (?, 'workspace', ?, NULL, 1)",
            (f"node-{workspace_id}", workspace_id),
        )
        run(
            """INSERT INTO acl_entries (id, node_id, principal_kind, principal_id, role, granted_by, granted_at)
               VALUES (?, ?, 'user', ?, 'owner', ?, 1)""",
            (f"acl-{workspace_id}", f"node-{workspace_id}", owner_id, owner_id),
        )


def test_shared_patch_links_personal_put_head_and_survives_compaction(db):
    _grant_workspace_owner(db, "owner-1", "ws-1")

    personal_cursors = db.append_operations("owner-1", [_stroke_put("put-1", "s-1", doc_id="ws-1", ts=100, x=260.0)])
    shared_cursors = db.append_operations(
        "collab-2",
        [_stroke_patch("patch-1", "s-1", doc_id="ws-1", ts=200, text="det(A)")],
        prepare=lambda _run, _op: ("collab-2", "sync", None, None, None, "shared", "ws-1"),
    )

    with db.transaction() as run:
        shared_head = run(
            """SELECT latest_cursor, winner_cursor, timestamp, op_id, meta_cursor, meta_timestamp, meta_payload
               FROM entity_heads
               WHERE namespace = 'shared' AND namespace_id = 'ws-1' AND collection = 'strokes' AND entity_id = 's-1'"""
        ).fetchone()
        assert shared_head is not None
        assert shared_head["winner_cursor"] == personal_cursors[0]
        assert shared_head["timestamp"] == 100
        assert shared_head["op_id"] == "put-1"
        assert shared_head["meta_cursor"] == shared_cursors[0]
        assert shared_head["meta_timestamp"] == 200

        history = db.entity_history(run, "collab-2", "strokes", "s-1", "ws-1", document_id="ws-1")
        assert history is not None
        payload = json.loads(history["payload"])
        assert payload["action"] == "put"
        assert payload["value"]["points"] == [{"x": 260.0, "y": -3570.0, "p": 0.5}]
        assert payload["value"]["transcription"] == {"text": "det(A)"}

    # Compaction must retain BOTH the base personal put and the active shared patch cursor.
    compact_superseded_operations(
        db, min_age_days=1, keep_tail_cursors=0, batch_size=10, sleep_ms=0,
        dry_run=False, now_ms=100 * 86_400_000,
    )
    with db.transaction() as run:
        remaining = {row["cursor"] for row in run("SELECT cursor FROM operations").fetchall()}
    assert personal_cursors[0] in remaining
    assert shared_cursors[0] in remaining


def test_out_of_order_patch_before_put_promotes_put_and_retains_newer_metadata(db):
    patch_cursors = db.append_operations("owner-1", [_stroke_patch("patch-ooo", "s-ooo", ts=200, text="rank(A)")])
    put_cursors = db.append_operations("owner-1", [_stroke_put("put-ooo", "s-ooo", ts=100, x=99.0)])

    with db.transaction() as run:
        head = run(
            """SELECT winner_cursor, timestamp, op_id, meta_cursor, meta_timestamp
               FROM entity_heads
               WHERE namespace = 'personal' AND namespace_id = 'owner-1'
                 AND collection = 'strokes' AND entity_id = 's-ooo'"""
        ).fetchone()
        assert head["winner_cursor"] == put_cursors[0]
        assert head["timestamp"] == 100
        assert head["op_id"] == "put-ooo"
        assert head["meta_cursor"] == patch_cursors[0]
        assert head["meta_timestamp"] == 200

        history = db.entity_history(run, "owner-1", "strokes", "s-ooo")
        payload = json.loads(history["payload"])
        assert payload["action"] == "put"
        assert payload["value"]["points"] == [{"x": 99.0, "y": -3570.0, "p": 0.5}]
        assert payload["value"]["transcription"] == {"text": "rank(A)"}

    compact_superseded_operations(
        db, min_age_days=1, keep_tail_cursors=0, batch_size=10, sleep_ms=0,
        dry_run=False, now_ms=100 * 86_400_000,
    )
    with db.transaction() as run:
        remaining = {row["cursor"] for row in run("SELECT cursor FROM operations").fetchall()}
    assert put_cursors[0] in remaining
    assert patch_cursors[0] in remaining


def test_legacy_patch_only_head_self_heals_in_history_and_on_late_put(db):
    _grant_workspace_owner(db, "owner-1", "ws-legacy")
    personal_put = db.append_operations(
        "owner-1", [_stroke_put("legacy-put", "s-leg", doc_id="ws-legacy", ts=100, x=42.0)]
    )
    shared_patch = db.append_operations(
        "collab-2",
        [_stroke_patch("legacy-patch", "s-leg", doc_id="ws-legacy", ts=200, text="legacy-ocr")],
        prepare=lambda _run, _op: ("collab-2", "sync", None, None, None, "shared", "ws-legacy"),
    )

    # Simulate a pre-fix d660 entity_heads row where shared winner_cursor pointed to the patch with ts=200.
    with db.transaction(write=True) as run:
        run(
            """UPDATE entity_heads
               SET winner_cursor = ?, timestamp = 200, op_id = 'legacy-patch'
               WHERE namespace = 'shared' AND namespace_id = 'ws-legacy'
                 AND collection = 'strokes' AND entity_id = 's-leg'""",
            (shared_patch[0],),
        )
        history = db.entity_history(run, "collab-2", "strokes", "s-leg", "ws-legacy", document_id="ws-legacy")
        payload = json.loads(history["payload"])
        assert payload["action"] == "put"
        assert payload["value"]["points"] == [{"x": 42.0, "y": -3570.0, "p": 0.5}]
        assert payload["value"]["transcription"] == {"text": "legacy-ocr"}

    # A subsequent older put into the shared namespace must still replace the legacy patch-only winner_cursor.
    late_put = db.append_operations(
        "collab-2",
        [_stroke_put("late-shared-put", "s-leg", doc_id="ws-legacy", ts=150, x=88.0)],
        prepare=lambda _run, _op: ("collab-2", "sync", None, None, None, "shared", "ws-legacy"),
    )
    with db.transaction() as run:
        shared_head = run(
            """SELECT winner_cursor, timestamp, op_id, meta_cursor, meta_timestamp
               FROM entity_heads
               WHERE namespace = 'shared' AND namespace_id = 'ws-legacy'
                 AND collection = 'strokes' AND entity_id = 's-leg'"""
        ).fetchone()
        assert shared_head["winner_cursor"] == late_put[0]
        assert shared_head["timestamp"] == 150
        assert shared_head["meta_cursor"] == shared_patch[0]
        assert shared_head["meta_timestamp"] == 200
        assert personal_put[0] != late_put[0]


def test_patch_does_not_attach_metadata_to_deleted_stroke(db):
    _grant_workspace_owner(db, "owner-1", "ws-del")
    db.append_operations("owner-1", [
        _stroke_put("p-del-1", "s-del", doc_id="ws-del", ts=100),
        _stroke_delete("d-del-1", "s-del", doc_id="ws-del", ts=200),
        _stroke_patch("patch-after-del", "s-del", doc_id="ws-del", ts=300, text="ghost"),
    ])
    db.append_operations(
        "collab-2",
        [_stroke_patch("shared-patch-after-del", "s-del", doc_id="ws-del", ts=400, text="shared-ghost")],
        prepare=lambda _run, _op: ("collab-2", "sync", None, None, None, "shared", "ws-del"),
    )

    with db.transaction() as run:
        for ns, ns_id in (("personal", "owner-1"), ("shared", "ws-del")):
            head = run(
                """SELECT meta_cursor, meta_timestamp, meta_payload
                   FROM entity_heads
                   WHERE namespace = ? AND namespace_id = ? AND collection = 'strokes' AND entity_id = 's-del'""",
                (ns, ns_id),
            ).fetchone()
            assert head["meta_cursor"] is None
            assert head["meta_timestamp"] is None
            assert head["meta_payload"] is None

        history = db.entity_history(run, "collab-2", "strokes", "s-del", "ws-del", document_id="ws-del")
        assert json.loads(history["payload"])["action"] == "delete"


def test_read_share_annotation_winners_handles_out_of_order_and_orphan_patches(db):
    _grant_workspace_owner(db, "owner-1", "ws-read")
    # Patch inserted before its base put, plus an orphan patch with no put.
    db.append_operations("owner-1", [
        _stroke_patch("patch-first", "s-pair", doc_id="ws-read", ts=200, text="merged-ooo"),
        _stroke_put("put-second", "s-pair", doc_id="ws-read", ts=100, x=77.0),
        _stroke_patch("patch-orphan", "s-orphan", doc_id="ws-read", ts=250, text="orphan"),
    ])

    with db.transaction() as run:
        winners = db.read_share_annotation_winners(run, "owner-1", ["ws-read"], workspace_id="ws-read")

    assert ("strokes", "s-orphan") not in winners
    pair = winners[("strokes", "s-pair")]
    assert pair["action"] == "put"
    assert pair["value"]["points"] == [{"x": 77.0, "y": -3570.0, "p": 0.5}]
    assert pair["value"]["transcription"] == {"text": "merged-ooo"}
