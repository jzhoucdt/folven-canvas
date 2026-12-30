"""Regression coverage for indexed sync, privacy, and online compaction paths."""

import gzip
import json
from fastapi.testclient import TestClient
import pytest

from server.app.collab_canvas import canvas_authorship, canvas_privacy
from server.app.db import Database
from server.app.main import create_app
from server.app.services.acl_service import UserIdentity


def _operation(op_id, *, owner_doc="board-1", collection="strokes", entity=None, value=None, ts=1):
    return {
        "opId": op_id,
        "documentId": owner_doc,
        "collection": collection,
        "entityId": entity or op_id,
        "action": "put",
        "timestamp": ts,
        "value": value if value is not None else {"id": entity or op_id},
    }


@pytest.fixture
def db(tmp_path):
    database = Database(f"sqlite:///{tmp_path / 'perf.sqlite3'}")
    database.initialize()
    yield database
    database.close()


def test_compaction_watermark_drives_expired_cursor_response(db):
    db.append_operations("local", [_operation(f"cursor-{i}") for i in range(5)])
    db.set_compaction_watermark("local", 4)

    with TestClient(create_app(db)) as client:
        window = client.get("/api/sync/cursor-window").json()
        assert window["oldestRetainedCursor"] >= 4
        assert window["headCursor"] == 5
        expired = client.get("/api/sync/ops", params={"since": 3})
        assert expired.status_code == 409
        assert expired.json()["detail"]["code"] == "cursor_expired"
        assert client.get("/api/sync/ops", params={"since": 0}).status_code == 200
        assert client.get("/api/sync/ops", params={"since": 4}).status_code == 200


def test_previous_value_is_retained_only_for_mcp_or_explicit_batch(db):
    app = create_app(db)
    sync = app.state.sync_service
    first = _operation("ordinary-1", collection="notes", entity="same", value={"id": "same", "v": 1})
    second = _operation("ordinary-2", collection="notes", entity="same", value={"id": "same", "v": 2})
    sync.apply_operation(first, UserIdentity("local", via="sync"))
    sync.apply_operation(second, UserIdentity("local", via="room"))

    mcp_first = _operation("mcp-1", collection="notes", entity="mcp", value={"id": "mcp", "v": 1})
    mcp_next = _operation("mcp-2", collection="notes", entity="mcp", value={"id": "mcp", "v": 2})
    sync.apply_operation(mcp_first, UserIdentity("local", via="mcp"))
    sync.apply_operation(mcp_next, UserIdentity("local", via="mcp"))
    batch_first = _operation("batch-1", collection="notes", entity="batch", value={"id": "batch", "v": 1})
    batch_next = _operation("batch-2", collection="notes", entity="batch", value={"id": "batch", "v": 2}, ts=2)
    sync.apply_operation(batch_first, UserIdentity("local", via="sync"))
    batch_next["batchId"] = "explicit-batch"
    sync.apply_operation(batch_next, UserIdentity("local", via="sync"))

    with db.transaction() as run:
        values = {row["op_id"]: row["previous_value"] for row in run(
            "SELECT op_id, previous_value FROM operations"
        ).fetchall()}
    assert values["ordinary-2"] is None
    assert values["mcp-2"] is not None
    assert values["batch-2"] is not None
    assert sync.revert_batch("explicit-batch", UserIdentity("local", via="mcp"))


def test_online_maintenance_backfills_holes_and_nulls_only_legacy_values(db):
    from server.app.compaction import backfill_retired_cursors, null_non_mcp_previous_value

    cursors = db.append_operations("local", [
        _operation("keep-sync", collection="notes", entity="sync", value={"id": "sync"}),
        _operation("keep-mcp", collection="notes", entity="mcp", value={"id": "mcp"}),
        _operation("hole", collection="notes", entity="hole", value={"id": "hole"}),
        _operation("after-hole", collection="notes", entity="after-hole", value={"id": "after-hole"}),
    ])
    with db.transaction(write=True) as run:
        run("UPDATE operations SET via = 'sync', previous_value = ? WHERE cursor = ?", ('{"old":1}', cursors[0]))
        run("UPDATE operations SET via = 'mcp', previous_value = ? WHERE cursor = ?", ('{"old":2}', cursors[1]))
        run("DELETE FROM operations WHERE cursor = ?", (cursors[2],))

    nulled = null_non_mcp_previous_value(db, batch_size=1, sleep_ms=0, dry_run=False)
    backfilled = backfill_retired_cursors(db, keep_tail_cursors=0, batch_size=1, dry_run=False)
    assert nulled["rows_nulled"] == 1
    assert backfilled["inserted_cursors"] == 1
    with db.transaction() as run:
        values = {row["op_id"]: row["previous_value"] for row in run(
            "SELECT op_id, previous_value FROM operations"
        ).fetchall()}
        retired = run("SELECT cursor FROM retired_operation_cursors").fetchall()
    assert values["keep-sync"] is None
    assert values["keep-mcp"] is not None
    assert [row["cursor"] for row in retired] == [cursors[2]]


def test_compaction_archives_before_deleting_and_preserves_live_heads(db, tmp_path):
    from server.app.compaction import compact_superseded_operations

    operations = [
        _operation("old-1", collection="notes", entity="note", value={"id": "note", "v": 1}, ts=10),
        _operation("old-2", collection="notes", entity="note", value={"id": "note", "v": 2}, ts=20),
        _operation("head", collection="notes", entity="note", value={"id": "note", "v": 3}, ts=30),
    ]
    db.append_operations("local", operations)
    # Keep a large enough cursor tail for the strict `< cutoff_cursor` rule to
    # include the two superseded rows while the newest row remains live.
    now_ms = 100 * 86_400_000
    archive = tmp_path / "retired.jsonl.gz"
    result = compact_superseded_operations(
        db, min_age_days=1, keep_tail_cursors=0, batch_size=1, sleep_ms=0,
        archive_path=str(archive), dry_run=False, now_ms=now_ms,
    )

    assert result["deleted_count"] == 2
    with gzip.open(archive, "rt", encoding="utf-8") as stream:
        archived = [json.loads(line) for line in stream]
    assert {row["op_id"] for row in archived} == {"old-1", "old-2"}
    with db.transaction() as run:
        remaining = {row["op_id"] for row in run("SELECT op_id FROM operations").fetchall()}
        retired = {row["cursor"] for row in run("SELECT cursor FROM retired_operation_cursors").fetchall()}
    assert remaining == {"head"}
    assert retired == {1, 2}
    assert db.get_compaction_watermark("local") == 3


def test_canvas_privacy_reads_indexed_private_markers_without_like(db):
    db.append_operations("local", [
        _operation("doc", collection="documents", owner_doc="workspace", entity="workspace",
                   value={"id": "workspace"}),
        _operation("private-layer", owner_doc="board-1", collection="layers", entity="layer-1",
                   value={"id": "layer-1", "visibility": "private", "privateOwnerUserId": "alice"}),
        _operation("private-stroke", owner_doc="board-1", collection="strokes", entity="stroke-1",
                   value={"id": "stroke-1", "layerId": "layer-1"}),
    ])
    statements = []
    with db.transaction() as run:
        def traced(sql, params=(), **kwargs):
            statements.append(sql)
            return run(sql, params, **kwargs)

        privacy = canvas_privacy(db, traced, "local", "board-1", documents=[{"id": "board-1"}])

    assert privacy.has_private
    assert any("private_canvas_operations" in sql for sql in statements)
    assert not any("operations" in sql.lower() and "like" in sql.lower() for sql in statements)


def test_canvas_authorship_chunks_legacy_lookups_and_preserves_newest_matching_author(db):
    owner_ops = [_operation(f"ink-{i:04}") for i in range(1_205)]
    special_ops = {
        op_id: _operation(op_id) for op_id in (
            "shared-newest", "owner-newest", "owner-past-shared-head", "shared-only", "unrelated", "composed",
        )
    }
    special_ops["composed"]["authorUserId"] = "snapshot-author"
    special_ops["composed"]["value"] = {"authorUserId": "original-author"}
    modern = {**_operation("modern"), "authorUserId": "modern", "authorName": "Modern Author"}
    document = _operation("doc", collection="documents")
    inputs = [*owner_ops, *special_ops.values(), modern, document]
    with db.transaction(write=True) as run:
        insert = """INSERT INTO operations (cursor, owner, op_id, ops_namespace, namespace_id,
                                            author_user_id, author_name, payload)
                    VALUES (?, ?, ?, ?, ?, ?, ?, '{}')"""
        for cursor, op in enumerate(owner_ops, 1):
            run(insert, (cursor, "host", op["opId"], "personal", "host", "local-author", "Local Author"))
        for row in (
            (1250, "host", "shared-newest", "personal", "host", None, "Old Host Name"),
            (1251, "guest-a", "shared-newest", "shared", "board-1", None, "Older Guest Name"),
            (1252, "guest-a", "owner-newest", "shared", "board-1", None, "Old Guest Name"),
            (1253, "host", "owner-newest", "shared", "board-1", "owner-id", None),
            (1254, "guest-b", "shared-newest", "shared", "board-1", "guest-id", "Newest Guest Name"),
            (1255, "guest-b", "shared-only", "shared", "board-1", None, None),
            (1256, "outsider", "shared-newest", "shared", "other-board", None, "Out of Scope"),
            (1257, "outsider", "unrelated", "personal", "board-1", None, "Private to Outsider"),
            (1258, "host", "owner-past-shared-head", "personal", "host", None, "Host Name"),
            (1259, "host", "composed", "personal", "host", "database-author", "Stored Nickname"),
        ):
            run(insert, row)

    statements = []
    with db.transaction() as run:
        def traced(sql, params):
            statements.append((sql, params))
            return run(sql, params)

        outputs = canvas_authorship(db, traced, "host", "board-1", inputs)

    owner_batches = [json.loads(params[-1]) for sql, params in statements if "WHERE owner = ?" in sql]
    shared_batches = [json.loads(params[-1]) for sql, params in statements if "AND op_id IN" in sql and "owner <>" in sql]
    assert [len(batch) for batch in owner_batches] == [500, 500, 211]
    assert len(shared_batches) == 3 and all(len(batch) <= 500 for batch in shared_batches)
    assert "owner-past-shared-head" not in {op_id for batch in shared_batches for op_id in batch}
    assert all(" OR " not in sql and "ORDER BY" not in sql for sql, _ in statements[1:])
    assert [op["opId"] for op in outputs] == [op["opId"] for op in inputs]
    result = {op["opId"]: op for op in outputs}
    assert all(result[op["opId"]]["authorUserId"] == "local-author" for op in owner_ops)
    for op_id, expected in {
        "shared-newest": ("guest-id", "Newest Guest Name"),
        "owner-newest": ("owner-id", "owner-id"),
        "owner-past-shared-head": ("host", "Host Name"),
        "shared-only": ("guest-b", "guest-b"),
        "unrelated": ("host", "host"),
        "composed": ("snapshot-author", "Stored Nickname"),
    }.items():
        op = result[op_id]
        assert (op["authorUserId"], op["authorName"]) == expected
        if op_id != "composed":
            assert (op["value"]["authorUserId"], op["value"]["authorName"]) == expected
    assert result["composed"]["value"] == {"authorUserId": "original-author", "authorName": "original-author"}
    assert result["modern"] == modern and result["doc"] == document


def test_canvas_authorship_skips_shared_lookup_without_workspace_ops(db):
    op = _operation("legacy")
    db.append_operations("host", [op])
    statements = []
    with db.transaction() as run:
        def traced(sql, params):
            statements.append(sql)
            return run(sql, params)

        result = canvas_authorship(db, traced, "host", "board-1", [op])

    assert result[0]["authorUserId"] == "host"
    assert len(statements) == 2
    assert "WHERE owner = ?" in statements[1]


def test_initialize_has_only_partial_batch_index_and_no_dead_json_indexes(db):
    with db.transaction() as run:
        names = {row["name"] for row in run(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'operations'"
        ).fetchall()}
    assert "operations_batch_nonnull" in names
    assert "operations_batch" not in names
    assert not names.intersection({
        "operations_retire_winner", "operations_purge_document", "operations_retire_head",
        "operations_purge_entity", "operations_purge_workspace",
    })


def test_cors_preflight_exposes_two_hour_cache(db):
    with TestClient(create_app(db)) as client:
        response = client.options(
            "/api/sync/ops",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
            },
        )
    assert response.status_code == 200
    assert response.headers["access-control-max-age"] == "7200"


def test_cursor_hole_backs_off_and_backfill_unblocks_snapshot_trigger(db):
    from server.app.compaction import backfill_retired_cursors
    from server.app.snapshot_store import record_snapshot_operations, snapshot_document

    cursors = db.append_operations("local", [
        _operation("pre-1", owner_doc="other", collection="notes", entity="n1", ts=1),
        _operation("pre-2", owner_doc="other", collection="notes", entity="n2", ts=2),
        _operation("hole-3", owner_doc="other", collection="notes", entity="n3", ts=3),
        _operation("hole-4", owner_doc="other", collection="notes", entity="n4", ts=4),
        _operation("ws-doc", owner_doc="ws-after-hole", collection="documents", entity="ws-after-hole",
                   value={"id": "ws-after-hole", "title": "After Hole"}, ts=5),
        _operation("ws-stroke", owner_doc="ws-after-hole", collection="strokes", entity="s1",
                   value={"id": "s1", "targetId": "board:ws-after-hole"}, ts=6),
    ])
    with db.transaction(write=True) as run:
        run("DELETE FROM operations WHERE cursor IN (?, ?)", (cursors[2], cursors[3]))
        record_snapshot_operations(run, snapshot_document("local", "ws-after-hole"), 200)

    db._refresh_workspace_bundle(("local", "ws-after-hole"), None, True)
    with db.transaction() as run:
        trigger = run(
            "SELECT last_safe_cursor, ops_since_snapshot, locked_by, locked_until FROM snapshot_triggers WHERE doc_id = ?",
            (snapshot_document("local", "ws-after-hole"),),
        ).fetchone()
    assert trigger["locked_by"] == "hole-backoff"
    assert trigger["locked_until"] is not None

    # Subsequent warmup during backoff must not touch operations at all.
    original_tx = db.transaction
    op_queries = []

    from contextlib import contextmanager

    @contextmanager
    def traced_tx(*args, **kwargs):
        with original_tx(*args, **kwargs) as run:
            def traced_run(sql, params=(), **rkwargs):
                if "operations" in sql.lower():
                    op_queries.append(sql)
                return run(sql, params, **rkwargs)
            yield traced_run

    db.transaction = traced_tx
    try:
        db._refresh_workspace_bundle(("local", "ws-after-hole"), None, True)
    finally:
        db.transaction = original_tx
    assert op_queries == []

    # Backfilling permanent holes unblocks snapshot refresh (with warmup=False overriding backoff).
    backfilled = backfill_retired_cursors(db, keep_tail_cursors=0, batch_size=2, dry_run=False)
    assert backfilled["inserted_cursors"] == 2
    db._refresh_workspace_bundle(("local", "ws-after-hole"), None, False)
    with db.transaction() as run:
        after = run(
            "SELECT last_safe_cursor, ops_since_snapshot, locked_by FROM snapshot_triggers WHERE doc_id = ?",
            (snapshot_document("local", "ws-after-hole"),),
        ).fetchone()
    assert after["last_safe_cursor"] == cursors[-1]
    assert after["ops_since_snapshot"] == 0
    assert after["locked_by"] is None


def test_sqlite_hot_paths_use_indexes_for_large_oplog(db):
    db.append_operations("local", [
        _operation(f"indexed-{index:04d}", collection="strokes", entity=f"note-{index}", ts=index)
        for index in range(2500)
    ])
    with db.transaction() as run:
        plans = [
            run("EXPLAIN QUERY PLAN SELECT cursor FROM operations WHERE owner = ? AND cursor > ? ORDER BY cursor LIMIT ?",
                ("local", 100, 100)).fetchall(),
            run("EXPLAIN QUERY PLAN SELECT MIN(cursor) FROM operations WHERE owner = ?", ("local",)).fetchall(),
            run("EXPLAIN QUERY PLAN SELECT cursor FROM operations WHERE owner = ? "
                "AND json_extract(payload, '$.collection') = 'strokes' "
                "AND json_extract(payload, '$.documentId') = ? ORDER BY json_extract(payload, '$.timestamp'), cursor",
                ("local", "board-1")).fetchall(),
        ]
    details = [str(row["detail"]).upper() for plan in plans for row in plan]
    assert details and all("SCAN OPERATIONS" not in detail for detail in details)
    assert all(any("SEARCH OPERATIONS" in detail or "USING INDEX" in detail for detail in plan)
               for plan in ([str(row["detail"]).upper() for row in entries] for entries in plans))

