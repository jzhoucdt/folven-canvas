"""Regression coverage for actor visibility of workspaces without ACL nodes."""

from contextlib import contextmanager

import pytest

from mcp.ink_store import database, list_workspaces, request_actor
from mcp.ink_mcp_server import (
    ink_get_changes_by_date,
    ink_get_dirty_clusters,
    ink_get_workspace_overview,
    ink_list_snapshots,
    ink_render_page_overview,
    ink_render_region,
    ink_save_transcriptions,
    ink_export_markdown,
)
from mcp.tools.containers import manage_folder, manage_workspace
from mcp.tools.history import manage_snapshots
from server.app.db import Database
from server.app.services.acl_service import UserIdentity


FOUNDER = "dailyos:founder"
OTHER = "dailyos:other-user"


def _op(doc_id, collection, entity_id, value, timestamp):
    return {
        "opId": f"{timestamp}-{collection}-{entity_id}",
        "documentId": doc_id,
        "collection": collection,
        "entityId": entity_id,
        "action": "put" if value is not None else "delete",
        "timestamp": timestamp,
        **({"value": {"id": entity_id, **value}} if value is not None else {}),
    }


def _root(workspace_id, title, timestamp, *, trashed=None, folder_id=None):
    return {
        "id": workspace_id,
        "title": title,
        "kind": "board",
        "parentWorkspaceId": None,
        "folderId": folder_id,
        "createdAt": timestamp,
        "updatedAt": timestamp,
        "trashedAt": trashed,
        "workspace": {
            "layout": "single",
            "resources": [{"id": workspace_id, "kind": "canvas", "targetId": f"board:{workspace_id}"}],
        },
    }


@pytest.fixture
def private_db(tmp_path, monkeypatch):
    path = tmp_path / "private-workspaces.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.setenv("INKOS_MCP_OWNER", FOUNDER)
    db = Database(f"sqlite:///{path}")
    db.initialize()
    db.append_operations(FOUNDER, [
        _op("private-a", "documents", "private-a", _root("private-a", "Private A", 10), 10),
        _op("private-b", "documents", "private-b", _root("private-b", "Private B", 20), 20),
        _op("private-trash", "documents", "private-trash", _root("private-trash", "Private Trash", 30, trashed=30), 30),
        _op("private-a", "folders", "folder-a", {"name": "Founder folder", "parentId": None}, 11),
        _op("private-a", "strokes", "dirty-stroke", {
            "targetId": "board:private-a", "layerId": "annotation", "createdAt": 12, "updatedAt": 12,
            "dirty": True, "cluster_id": "ocr:private", "points": [{"x": 2, "y": 3}, {"x": 30, "y": 40}],
            "bbox": {"minX": 2, "minY": 3, "maxX": 30, "maxY": 40},
            "clusterId": "ocr:private",
            "brush": {"kind": "gel", "color": "#223344", "size": 2, "opacity": 1},
        }, 12),
    ])
    db.close()
    yield path


@contextmanager
def _actor(actor_id):
    actor = UserIdentity(actor_id, scope="read,write,admin,write_any_layer", via="mcp",
                         token_hash="service:test", delegated_from="__service__")
    key = request_actor.set(actor)
    try:
        yield actor
    finally:
        request_actor.reset(key)


def test_actor_owner_private_workspaces_are_listed_and_tools_work(private_db):
    with _actor(FOUNDER):
        with database() as (store, owner):
            workspaces = list_workspaces(store, owner)
        assert [workspace.id for workspace in workspaces] == ["private-b", "private-a"]
        listed = manage_workspace("list")["workspaces"]
        private = next(item for item in listed if item["id"] == "private-a")
        assert private["accessRole"] == "owner" and private["isShared"] is False

        overview = ink_get_workspace_overview(workspace_id="private-a")
        assert overview["workspace_id"] == "private-a"
        assert ink_render_page_overview(doc_id="private-a", target_id="board:private-a")["workspace_id"] == "private-a"
        assert ink_render_region(doc_id="private-a", target_id="board:private-a",
                                 sub_box={"minX": 0, "minY": 0, "maxX": 50, "maxY": 50})["workspace_id"] == "private-a"
        assert ink_get_changes_by_date("1970-01-01", doc_id="private-a")["documents"]
        assert ink_get_dirty_clusters(doc_id="private-a")["groups"]
        assert ink_export_markdown(doc_id="private-a")["title"] == "Private A"
        ink_save_transcriptions([{"cluster_id": "ocr:private", "text": "private transcription", "latex": "",
                                 "source": "local-ocr"}],
                                doc_id="private-a")
        assert ink_list_snapshots(workspace_id="private-a")["snapshots"]
        folders = manage_folder("list")["folders"]
        assert any(folder["id"] == "folder-a" for folder in folders)


def test_actor_other_cannot_see_founder_private_workspaces_even_with_configured_owner(private_db):
    with _actor(OTHER):
        with database() as (store, owner):
            assert owner == OTHER
            assert list_workspaces(store, FOUNDER) == []
        assert ink_get_workspace_overview()["workspaces"] == []
        assert ink_get_changes_by_date("1970-01-01")["documents"] == []
        with pytest.raises((PermissionError, ValueError)):
            ink_get_workspace_overview(workspace_id="private-a")
        with pytest.raises((PermissionError, ValueError)):
            ink_render_page_overview(doc_id="private-a", target_id="board:private-a")
        assert manage_folder("list")["folders"] == []


def test_workspace_list_deduplicates_owned_acl_rows_and_filters_trashed(private_db):
    db = Database(f"sqlite:///{private_db}")
    with db.transaction(write=True) as run:
        run("INSERT INTO acl_nodes (id, res_kind, res_id, parent_id, inherit) VALUES (?, ?, ?, ?, ?)",
            ("workspace-private-a", "workspace", "private-a", None, 1))
        run("INSERT INTO acl_entries (node_id, principal_kind, principal_id, role, granted_at) VALUES (?, ?, ?, ?, ?)",
            ("workspace-private-a", "user", FOUNDER, "owner", 1))
        run("INSERT INTO acl_nodes (id, res_kind, res_id, parent_id, inherit) VALUES (?, ?, ?, ?, ?)",
            ("workspace-private-trash", "workspace", "private-trash", None, 1))
        run("INSERT INTO acl_entries (node_id, principal_kind, principal_id, role, granted_at) VALUES (?, ?, ?, ?, ?)",
            ("workspace-private-trash", "user", FOUNDER, "owner", 1))
    db.close()

    with _actor(FOUNDER):
        with database() as (store, owner):
            workspaces = list_workspaces(store, owner)
    ids = [workspace.id for workspace in workspaces]
    assert ids == ["private-b", "private-a"]
    assert len(ids) == len(set(ids))


def test_acl_viewer_can_read_shared_workspace_but_cannot_write(private_db):
    db = Database(f"sqlite:///{private_db}")
    db.append_operations("dailyos:shared-owner", [
        _op("shared-board", "documents", "shared-board", _root("shared-board", "Shared board", 40), 40),
        _op("shared-child", "documents", "shared-child", {
            "id": "shared-child", "title": "Shared Child", "kind": "board",
            "parentWorkspaceId": "shared-board", "createdAt": 40, "updatedAt": 40, "trashedAt": None,
        }, 40),
        _op("shared-board", "strokes", "shared-stroke", {
            "targetId": "board:shared-board", "layerId": "annotation", "createdAt": 41, "updatedAt": 41,
            "dirty": True, "cluster_id": "ocr:shared", "points": [{"x": 3, "y": 4}, {"x": 20, "y": 25}],
            "bbox": {"minX": 3, "minY": 4, "maxX": 20, "maxY": 25},
            "brush": {"kind": "gel", "color": "#223344", "size": 2, "opacity": 1},
        }, 41),
    ])
    with db.transaction(write=True) as run:
        run("INSERT INTO acl_nodes (id, res_kind, res_id, parent_id, inherit) VALUES (?, ?, ?, ?, ?)",
            ("workspace-shared-board", "workspace", "shared-board", None, 1))
        run("INSERT INTO acl_nodes (id, res_kind, res_id, parent_id, inherit) VALUES (?, ?, ?, ?, ?)",
            ("doc-shared-child", "document", "shared-child", "workspace-shared-board", 1))
        run("INSERT INTO acl_entries (id, node_id, principal_id, principal_kind, role, granted_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("grant-shared-owner", "workspace-shared-board", "dailyos:shared-owner", "user", "owner", 1))
        run("INSERT INTO acl_entries (id, node_id, principal_id, principal_kind, role, granted_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("grant-viewer", "workspace-shared-board", OTHER, "user", "viewer", 2))
    db.close()

    with _actor(OTHER):
        with database() as (store, owner):
            visible = list_workspaces(store, owner)
            assert [workspace.id for workspace in visible] == ["shared-board"]
        assert ink_get_workspace_overview(workspace_id="shared-board")["workspace_id"] == "shared-board"
        assert ink_get_workspace_overview(doc_id="shared-child")["workspace_id"] == "shared-board"
        assert ink_render_page_overview(doc_id="shared-board", target_id="board:shared-board")["workspace_id"] == "shared-board"
        with pytest.raises(PermissionError):
            manage_snapshots("create", workspaceId="shared-board")


def test_actor_render_page_scopes_cluster_stroke_query(private_db, monkeypatch):
    import mcp.ink_store as ink_store

    stroke_queries = []
    original = ink_store.live_entities

    def spy(store, owner, collections, doc_id=None, **kwargs):
        if "strokes" in collections:
            stroke_queries.append((doc_id, kwargs.get("doc_ids"), kwargs.get("target_id")))
        return original(store, owner, collections, doc_id, **kwargs)

    monkeypatch.setattr(ink_store, "live_entities", spy)
    with _actor(FOUNDER):
        rendered = ink_render_page_overview(doc_id="private-a", target_id="board:private-a")
    assert rendered["workspace_id"] == "private-a"
    assert stroke_queries, "Expected at least one stroke query during render"
    assert all(doc_id == "private-a" and target_id == "board:private-a"
               for doc_id, _, target_id in stroke_queries), f"Unscoped stroke query detected: {stroke_queries}"

