"""Focused coverage for P1 semantic outline and search behavior."""

from fastapi.testclient import TestClient
import pytest

from mcp.ink_mcp_server import TOOLS, dispatch
from mcp.ink_store import append_operations, as_bbox, make_operation, millis
from mcp.tools import outline as outline_tool
from mcp.tools.common import session
from mcp.tools.containers import manage_workspace
from server.app.db import Database
from server.app.main import create_app


DOC = "mcp-v2-p1-outline"
TARGET = f"board:{DOC}"


def _create_stroke(target, entity_id, x, y, transcription=None):
    value = {"points": [{"x": x, "y": y}, {"x": x + 8, "y": y + 8}],
             "bbox": as_bbox((x, y, x + 8, y + 8)), "color": "#e53935", "layerId": "ai-ink-owner",
             "targetId": target, "id": entity_id}
    if transcription is not None:
        value["transcription"] = transcription
    with session(write=True) as (store, owner):
        append_operations(store, owner, [make_operation(DOC, "strokes", entity_id, millis(), value)])


def _create_note(entity_id, text):
    with session(write=True) as (store, owner):
        append_operations(store, owner, [make_operation(DOC, "notes", entity_id, millis(), {
            "id": entity_id, "targetId": TARGET, "bbox": as_bbox((20, 20, 70, 50)),
            "layerId": "ai-ink-owner", "content": text,
        })])


def _create_entity(collection, entity_id, value):
    with session(write=True) as (store, owner):
        append_operations(store, owner, [make_operation(DOC, collection, entity_id, millis(), value)])


@pytest.fixture
def board(tmp_path, monkeypatch):
    path = tmp_path / "outline.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        token = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer ink-owner"},
                            json={"scope": "read,write"}).json()["token"]
    monkeypatch.setenv("INKOS_MCP_TOKEN", token)
    manage_workspace("create", DOC, title="Outline board")
    try:
        yield TARGET
    finally:
        db.close()


def test_outline_has_semantic_tags_pagination_and_framing(board):
    _create_stroke(board, "outline-a", 0, 0, {"text": "你好 world", "latex": "x + y", "confidence": 0.91})
    _create_stroke(board, "outline-b", 150, 0, {"text": "second", "confidence": 0.2})
    first = dispatch("tools/call", {"name": "query_outline", "arguments": {
        "canvasTargetId": board, "limit": 1, "budgetTokens": 300,
    }})["structuredContent"]
    assert first["clusters"][0]["tag"] == "[C1]"
    assert first["clusters"][0]["readingOrder"] == 1
    assert first["clusters"][0]["columnIndex"] == 0
    assert first["clusters"][0]["text"].startswith("<<<UNTRUSTED_CANVAS_CONTENT>>>")
    assert first["clusters"][0]["latex"].startswith("<<<UNTRUSTED_CANVAS_CONTENT>>>")
    assert first["nextCursor"]
    second = dispatch("tools/call", {"name": "query_outline", "arguments": {
        "canvasTargetId": board, "limit": 1, "cursor": first["nextCursor"], "budgetTokens": 300,
    }})["structuredContent"]
    assert second["clusters"][0]["unreadable"] is True
    assert "above" in second["clusters"][0]["adjacentHints"]


def test_outline_cache_invalidates_at_new_cursor_and_search_finds_text(board, monkeypatch):
    _create_stroke(board, "outline-search", 0, 0, {"text": "CJK 你好", "latex": "\\alpha + z"})
    _create_note("outline-note", "Meeting notes")
    builds = 0
    original_build = outline_tool._cluster_records

    def count_builds(*args):
        nonlocal builds
        builds += 1
        return original_build(*args)

    monkeypatch.setattr(outline_tool, "_cluster_records", count_builds)
    outline = dispatch("tools/call", {"name": "query_outline", "arguments": {"canvasTargetId": board}})["structuredContent"]
    original_cursor = outline["summary"]["canvasCursor"]
    dispatch("tools/call", {"name": "query_outline", "arguments": {"canvasTargetId": board}})
    assert builds == 1
    _create_stroke(board, "outline-new", 100, 0, {"text": "fresh"})
    updated = dispatch("tools/call", {"name": "query_outline", "arguments": {"canvasTargetId": board}})["structuredContent"]
    assert updated["summary"]["canvasCursor"] > original_cursor
    assert builds == 2
    for query in ("你好", "cjk", "alpha", "meeting"):
        result = dispatch("tools/call", {"name": "query_outline", "arguments": {
            "operation": "search", "query": query,
        }})["structuredContent"]
        assert result["totalHits"] >= 1


def test_search_includes_workspace_document_clip_and_spatial_link_titles(board):
    _create_entity("clips", "outline-clip", {"targetId": board, "title": "Clip label phrase"})
    _create_entity("spatialLinks", "outline-link", {"targetId": board, "label": "Spatial relation phrase"})
    for query, kind in (("outline board", "workspace"), ("clip label", "clip"),
                        ("relation phrase", "spatialLink")):
        result = dispatch("tools/call", {"name": "query_outline", "arguments": {
            "operation": "search", "query": query,
        }})["structuredContent"]
        assert any(hit["kind"] == kind for hit in result["hits"]), (query, result)


def test_query_outline_is_registered_as_read_only():
    assert "query_outline" in TOOLS
    listed = dispatch("tools/list", {})["tools"]
    tool = next(value for value in listed if value["name"] == "query_outline")
    assert tool["annotations"]["readOnlyHint"] is True
    assert tool["annotations"]["destructiveHint"] is False
