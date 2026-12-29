"""Layout safety and two-phase plan regressions."""

import json
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from mcp.ink_store import as_bbox, make_operation
from mcp.tools.common import Canvas, session
from mcp.tools.containers import manage_workspace
from mcp.tools.layout import arrange_layout
from mcp.tools.history import revert_batch
from server.app import stroke_codec
from server.app.db import Database
from server.app.main import create_app
from server.app.services.sync_service import ConflictError


def test_layout_plan_commit_and_revert(tmp_path, monkeypatch):
    path = tmp_path / "layout.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    try:
        with TestClient(app) as client:
            response = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer layout-owner"},
                                   json={"scope": "read,write,layout_human_layers"})
            assert response.status_code == 200
            monkeypatch.setenv("INKOS_MCP_TOKEN", response.json()["token"])
            manage_workspace("create", "layout-board", title="Layout")
            points = [{"x": 0, "y": 0, "pressure": .5, "timestamp": 10},
                      {"x": 10, "y": 10, "pressure": .6, "timestamp": 20}]
            compact = stroke_codec.encode_compact_points(points)
            value = {"id": "layout-stroke", "targetId": "board:layout-board", "layerId": "human",
                     "compactPoints": compact, "bbox": as_bbox((0, 0, 10, 10)),
                     "brush": {"kind": "pen"}, "color": "#111"}
            with session(write=True) as (store, owner):
                op = make_operation("layout-board", "strokes", value["id"], 100, value)
                seed_actor = replace(store.actor, via="sync", token_hash=None,
                                     scope="read,write,write_any_layer")
                store.sync_service.apply_batch([op], seed_actor, publish=False)
                cursor_before = Canvas(store, owner, "board:layout-board").cursor
            preview = arrange_layout("board:layout-board", action="stack")
            assert preview["mode"] == "dry_run"
            assert preview["movedStrokes"] == 1
            with session() as (store, owner):
                assert Canvas(store, owner, "board:layout-board").cursor == cursor_before
            committed = arrange_layout("board:layout-board", mode="commit", planId=preview["planId"],
                                       planHash=preview["planHash"], baseVersion=preview["baseVersion"])
            assert committed["restoreSnapshotId"]
            result = revert_batch(committed["batchId"])
            assert result["reverted"] == ["layout-stroke"]
            with session() as (store, owner):
                stroke = next(op["value"] for op in Canvas(store, owner, "board:layout-board").operations()
                              if op["entityId"] == "layout-stroke")
                assert stroke["compactPoints"] == compact
    finally:
        db.close()




def test_layout_moves_six_hundred_compact_strokes_atomically(tmp_path, monkeypatch):
    path = tmp_path / "layout-large.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    try:
        with TestClient(app) as client:
            response = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer layout-owner"},
                                   json={"scope": "read,write,layout_human_layers"})
            monkeypatch.setenv("INKOS_MCP_TOKEN", response.json()["token"])
            manage_workspace("create", "layout-large", title="Large layout")
            operations = []
            expected = {}
            for index in range(600):
                group = "group-a" if index < 300 else "group-b"
                column = 0 if index < 300 else 1
                x = column * 1000 + (index % 10) * 2
                y = (index % 300 // 10) * 2
                compact = stroke_codec.encode_compact_points([
                    {"x": x, "y": y, "pressure": .5, "timestamp": index + 1},
                    {"x": x + 1, "y": y + 1, "pressure": .6, "timestamp": index + 2},
                ])
                stroke_id = f"stroke-{index}"
                value = {"id": stroke_id, "targetId": "board:layout-large", "layerId": "human",
                         "cluster_id": group, "compactPoints": compact,
                         "bbox": as_bbox((x, y, x + 1, y + 1)), "brush": {"kind": "pen"}, "color": "#333"}
                expected[stroke_id] = compact
                operations.append(make_operation("layout-large", "strokes", stroke_id, 1000 + index, value))
            with session(write=True) as (store, owner):
                seed_actor = replace(store.actor, via="sync", token_hash=None,
                                     scope="read,write,write_any_layer")
                store.sync_service.apply_batch(operations, seed_actor, publish=False)
            plan = arrange_layout("board:layout-large", action="pack_columns", includeUnreadable=True)
            assert plan["movedStrokes"] == 600
            committed = arrange_layout("board:layout-large", mode="commit", planId=plan["planId"],
                                       planHash=plan["planHash"], baseVersion=plan["baseVersion"])
            assert committed["restoreSnapshotId"]
            with session() as (store, owner):
                batch = store.sync_service.db.batch_operations(owner, committed["batchId"], run=store.execute)
                assert len(batch) == 600
            reverted = revert_batch(committed["batchId"])
            assert len(reverted["reverted"]) == 600
            with session() as (store, owner):
                current = {operation["entityId"]: operation["value"] for operation in Canvas(
                    store, owner, "board:layout-large").operations() if operation["collection"] == "strokes"}
            assert {key: value["compactPoints"] for key, value in current.items()} == expected
    finally:
        db.close()


def test_layout_scope_isolated_and_revert_is_all_or_nothing(tmp_path, monkeypatch):
    path = tmp_path / "layout-conflict.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    try:
        with TestClient(app) as client:
            token_response = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer layout-owner"},
                                         json={"scope": "read,write"})
            monkeypatch.setenv("INKOS_MCP_TOKEN", token_response.json()["token"])
            manage_workspace("create", "layout-conflict", title="Conflict layout")
            operations = []
            for index in range(2):
                points = [{"x": index * 30, "y": 0, "pressure": .5, "timestamp": 1},
                          {"x": index * 30 + 5, "y": 5, "pressure": .6, "timestamp": 2}]
                value = {"id": f"conflict-{index}", "targetId": "board:layout-conflict", "layerId": "human",
                         "compactPoints": stroke_codec.encode_compact_points(points),
                         "bbox": as_bbox((index * 30, 0, index * 30 + 5, 5))}
                operations.append(make_operation("layout-conflict", "strokes", value["id"], 200 + index, value))
            with session(write=True) as (store, owner):
                seed_actor = replace(store.actor, via="sync", token_hash=None,
                                     scope="read,write,write_any_layer")
                store.sync_service.apply_batch(operations, seed_actor, publish=False)
            layout_token = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer layout-owner"},
                                       json={"scope": "read,layout_human_layers"})
            monkeypatch.setenv("INKOS_MCP_TOKEN", layout_token.json()["token"])
            plan = arrange_layout("board:layout-conflict", action="stack")
            committed = arrange_layout("board:layout-conflict", mode="commit", planId=plan["planId"],
                                       planHash=plan["planHash"], baseVersion=plan["baseVersion"])
            from mcp.tools.elements import mutate_elements
            import pytest
            from server.app.services.acl_service import PermissionDeniedError
            with pytest.raises(PermissionDeniedError):
                mutate_elements("board:layout-conflict", "move", [{"collection": "strokes",
                    "entityId": "conflict-0", "newBbox": {"x": 500, "y": 500, "width": 5, "height": 5}}])
            with session(write=True) as (store, owner):
                row = store.sync_service.db.entity_history(store.execute, owner, "strokes", "conflict-0",
                                                           "layout-conflict", document_id="layout-conflict")
                changed = json.loads(row["payload"])["value"]
                changed["bbox"] = as_bbox((500, 500, 505, 505))
                changed["compactPoints"] = stroke_codec.encode_compact_points([
                    {"x": 500, "y": 500, "pressure": .5, "timestamp": 1},
                    {"x": 505, "y": 505, "pressure": .6, "timestamp": 2}])
                external = make_operation("layout-conflict", "strokes", "conflict-0", 900, changed)
                seed_actor = replace(store.actor, via="sync", token_hash=None,
                                     scope="read,write,write_any_layer")
                store.sync_service.apply_batch([external], seed_actor, publish=False)
            before_revert = {}
            with session() as (store, owner):
                before_revert = {op["entityId"]: op["value"]["bbox"] for op in Canvas(
                    store, owner, "board:layout-conflict").operations() if op["collection"] == "strokes"}
            result = revert_batch(committed["batchId"])
            assert result["conflict"] is True
            assert result["reverted"] == []
            assert result["restoreSnapshotId"] == committed["restoreSnapshotId"]
            with session() as (store, owner):
                after_revert = {op["entityId"]: op["value"]["bbox"] for op in Canvas(
                    store, owner, "board:layout-conflict").operations() if op["collection"] == "strokes"}
            assert after_revert == before_revert
    finally:
        db.close()


def test_layout_hash_and_stale_cursor_rejections_write_nothing(tmp_path, monkeypatch):
    path = tmp_path / "layout-cas.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    try:
        with TestClient(app) as client:
            response = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer layout-owner"},
                                   json={"scope": "read,write,layout_human_layers"})
            monkeypatch.setenv("INKOS_MCP_TOKEN", response.json()["token"])
            manage_workspace("create", "layout-cas", title="Layout CAS")
            value = {"id": "cas-stroke", "targetId": "board:layout-cas", "layerId": "human",
                     "compactPoints": stroke_codec.encode_compact_points([
                         {"x": 0, "y": 0, "pressure": .5, "timestamp": 1},
                         {"x": 5, "y": 5, "pressure": .6, "timestamp": 2}]),
                     "bbox": as_bbox((0, 0, 5, 5))}
            with session(write=True) as (store, owner):
                seed_actor = replace(store.actor, via="sync", token_hash=None,
                                     scope="read,write,write_any_layer")
                store.sync_service.apply_batch([make_operation("layout-cas", "strokes", "cas-stroke", 300, value)],
                                               seed_actor, publish=False)
            plan = arrange_layout("board:layout-cas", action="stack")
            with pytest.raises(ValueError):
                arrange_layout("board:layout-cas", mode="commit", planId=plan["planId"],
                               planHash="wrong-hash", baseVersion=plan["baseVersion"])
            with pytest.raises(ValueError):
                arrange_layout("board:layout-cas", mode="commit", planId="lp_unknown",
                               planHash=plan["planHash"], baseVersion=plan["baseVersion"])
            with session(write=True) as (store, owner):
                changed = {**value, "color": "#555"}
                actor = replace(store.actor, via="sync", token_hash=None,
                                scope="read,write,write_any_layer")
                store.sync_service.apply_batch([make_operation("layout-cas", "strokes", "cas-stroke", 500, changed)],
                                               actor, publish=False)
                current_cursor = Canvas(store, owner, "board:layout-cas").cursor
            with pytest.raises(ConflictError):
                arrange_layout("board:layout-cas", mode="commit", planId=plan["planId"],
                               planHash=plan["planHash"], baseVersion=plan["baseVersion"])
            with session() as (store, owner):
                assert Canvas(store, owner, "board:layout-cas").cursor == current_cursor
    finally:
        db.close()

