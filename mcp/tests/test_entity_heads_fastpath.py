import json
import sqlite3

from mcp.ink_store import (
    _entity_heads_current, append_operations, database, live_entities, make_operation,
)


DOC = "heads-doc"
TARGET = "pdf-scratch-page:heads-doc:1"


def _stroke(stroke_id, text):
    return {
        "id": stroke_id,
        "targetId": TARGET,
        "layerId": "annotation",
        "points": [{"x": 1, "y": 2}, {"x": 3, "y": 4}],
        "transcription": {"text": text},
    }


def test_head_fastpath_keeps_latest_put_delete_and_patch_semantics(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(tmp_path / "heads.sqlite3"))
    monkeypatch.setenv("INKOS_MCP_OWNER", "head-owner")
    with database(write=True) as (db, owner):
        append_operations(db, owner, [
            make_operation(DOC, "documents", DOC, 1, {"id": DOC, "title": "Heads"}),
            make_operation(DOC, "strokes", "patched", 10, _stroke("patched", "old")),
            make_operation(DOC, "strokes", "deleted", 11, _stroke("deleted", "gone")),
            make_operation(DOC, "strokes", "updated", 12, _stroke("updated", "before")),
        ])
        append_operations(db, owner, [
            {"opId": "patch-op", "documentId": DOC, "collection": "strokes", "entityId": "patched",
             "action": "patch", "timestamp": 20, "value": {"transcription": {"text": "new OCR"}}},
            make_operation(DOC, "strokes", "deleted", 21, None),
            make_operation(DOC, "strokes", "updated", 22, _stroke("updated", "after")),
        ])

    with database() as (db, owner):
        rows = live_entities(db, owner, ("strokes",), DOC, target_id=TARGET)["strokes"]
        values = {value["id"]: value for _, _, value in rows}
        assert set(values) == {"patched", "updated"}
        assert values["patched"]["transcription"]["text"] == "new OCR"
        assert values["updated"]["transcription"]["text"] == "after"


def test_head_fastpath_skips_deleted_documents(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(tmp_path / "deleted-doc.sqlite3"))
    monkeypatch.setenv("INKOS_MCP_OWNER", "head-owner")
    with database(write=True) as (db, owner):
        append_operations(db, owner, [
            make_operation(DOC, "documents", DOC, 1, {"id": DOC, "title": "Heads"}),
            make_operation(DOC, "notes", "note", 2, {"id": "note", "targetId": TARGET}),
        ])
        db.execute("UPDATE metadata SET timestamp = 3, op_id = 'deleted-doc', payload = ? "
                   "WHERE owner = ? AND kind = 'documents' AND id = ?",
                   ('{"deleted":true}', owner, DOC))

    with database() as (db, owner):
        assert not live_entities(db, owner, ("notes",), DOC)["notes"]


def test_raw_operation_without_head_uses_legacy_fallback(tmp_path, monkeypatch):
    path = tmp_path / "raw-operation.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.setenv("INKOS_MCP_OWNER", "head-owner")
    with database(write=True) as (db, owner):
        append_operations(db, owner, [
            make_operation(DOC, "documents", DOC, 1, {"id": DOC, "title": "Heads"}),
        ])
    raw_operation = make_operation(DOC, "notes", "raw-note", 2,
                                   {"id": "raw-note", "targetId": TARGET, "content": "raw"})
    with sqlite3.connect(path) as connection:
        cursor = connection.execute("SELECT MAX(cursor) + 1 FROM operations").fetchone()[0]
        connection.execute("INSERT INTO operations (cursor, owner, op_id, payload) VALUES (?, ?, ?, ?)",
                           (cursor, "head-owner", raw_operation["opId"], json.dumps(raw_operation)))

    with database() as (db, owner):
        assert not _entity_heads_current(db)
        notes = live_entities(db, owner, ("notes",), DOC)["notes"]
        assert [value["id"] for _, _, value in notes] == ["raw-note"]


def test_head_fastpath_includes_legacy_personal_ops_with_null_namespace_id(tmp_path, monkeypatch):
    path = tmp_path / "null-namespace.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.setenv("INKOS_MCP_OWNER", "head-owner")
    with database(write=True) as (db, owner):
        append_operations(db, owner, [
            make_operation(DOC, "documents", DOC, 1, {"id": DOC, "title": "Heads"}),
            make_operation(DOC, "strokes", "legacy-stroke", 10, _stroke("legacy-stroke", "from legacy")),
        ])
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE operations SET namespace_id = NULL WHERE ops_namespace = 'personal'")

    with database() as (db, owner):
        assert _entity_heads_current(db)
        rows = live_entities(db, owner, ("strokes",), DOC, target_id=TARGET)["strokes"]
        assert [value["id"] for _, _, value in rows] == ["legacy-stroke"]
