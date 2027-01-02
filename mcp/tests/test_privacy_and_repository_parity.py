"""Regression tests for consolidated MCP repository access and shared privacy policy."""

import ast
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import types
from unittest.mock import MagicMock

import pytest

from mcp.ink_mcp_server import _clusters, _render_target
from mcp.ink_store import (
    StoreConnection,
    clear_store_cache,
    database,
    live_entities,
    make_operation,
    resolve_workspace,
)
from mcp.tools.common import Canvas, reference_identity
from mcp.tools.content import manage_layers
from server.app.collab_canvas import CanvasPrivacy
from server.app.db import Database, wire_operation
from server.app.services.acl_service import TreeAclService, UserIdentity
from server.app.services.mcp_repository import McpStore
from server.app.services.privacy_service import (
    has_private_canvas_marker,
    is_entity_visible,
    is_layer_visible,
)
from server.app.services.sync_service import SyncService


REPO_ROOT = Path(__file__).resolve().parents[2]
MCP_ROOT = REPO_ROOT / "mcp"


def _non_test_mcp_files():
    return sorted(
        path
        for path in MCP_ROOT.rglob("*.py")
        if "tests" not in path.parts and "__pycache__" not in path.parts
    )


def test_mcp_has_no_direct_sql_raw_drivers_or_import_hacks():
    files = _non_test_mcp_files()
    assert files
    forbidden_patterns = (
        (r"\.execute\(", "direct .execute() call"),
        (r"\.stream\(", "direct .stream() call"),
        (r"\bimport\s+sqlite3\b|\bfrom\s+sqlite3\b", "raw sqlite3 import"),
        (r"\bimport\s+psycopg\b|\bfrom\s+psycopg\b", "raw psycopg import"),
        (r"\._connect\s*=", "Database._connect monkey-patch"),
        (r"\bsys\.path\.", "sys.path mutation"),
        (r"__package__\s*=", "__package__ mutation"),
    )
    violations = []
    for path in files:
        source = path.read_text(encoding="utf-8")
        if path == MCP_ROOT / "ink_mcp_server.py":
            # The legacy stdio script also runs directly, without a package context.
            source = source.replace(
                'if not __package__:\n'
                '    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))\n'
                '    __package__ = "mcp"\n',
                "",
                1,
            )
        for pattern, label in forbidden_patterns:
            if re.search(pattern, source):
                violations.append(f"{path.relative_to(REPO_ROOT)}: {label}")
    assert not violations, f"Architectural boundary violations found: {violations}"


def test_mcp_modules_import_only_public_symbols():
    checked_files = (
        MCP_ROOT / "ink_mcp_server.py",
        MCP_ROOT / "tools" / "containers.py",
        MCP_ROOT / "tools" / "content.py",
        MCP_ROOT / "tools" / "history.py",
    )
    private_imports = []
    for path in checked_files:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    if alias.name.startswith("_"):
                        private_imports.append(f"{path.relative_to(REPO_ROOT)}: {node.module}.{alias.name}")
    assert not private_imports, f"Private symbol imports found: {private_imports}"


def test_pyproject_declares_server_and_mcp_packages():
    content = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert "[build-system]" in content
    assert "[project]" in content
    assert '"server*"' in content and '"mcp*"' in content


def test_database_native_statement_timeout_and_reference_identity(monkeypatch):
    seen = {}

    class FakeCursor:
        def __init__(self, row=None):
            self._row = row

        def fetchone(self):
            return self._row

        def fetchall(self):
            return [self._row] if self._row is not None else []

        def __iter__(self):
            return iter(self.fetchall())

        def close(self):
            pass

    class FakeConnection:
        def __init__(self):
            self.queries = []

        def execute(self, sql, params=()):
            self.queries.append((sql, params))
            if "FROM mcp_sessions" in sql:
                return FakeCursor({
                    "token_hash": sha256(b"tok-pg").hexdigest(),
                    "user_id": "alice",
                    "workspace_id": None,
                    "scope": "read",
                    "expires_at": None,
                    "revoked_at": None,
                })
            return FakeCursor()

        def commit(self):
            pass

        def rollback(self):
            pass

        def close(self):
            pass

    def fake_connect(url, **kwargs):
        seen["url"] = url
        seen["kwargs"] = kwargs
        return FakeConnection()

    fake_psycopg = types.ModuleType("psycopg")
    fake_psycopg.connect = fake_connect
    fake_rows = types.ModuleType("psycopg.rows")
    fake_rows.dict_row = object()
    monkeypatch.setitem(sys.modules, "psycopg", fake_psycopg)
    monkeypatch.setitem(sys.modules, "psycopg.rows", fake_rows)
    monkeypatch.delenv("INKOS_MCP_DB_PATH", raising=False)
    monkeypatch.setenv("DATABASE_URL", "postgresql://user:pass@localhost/inkos?options=-c%20search_path%3Dinkos")
    monkeypatch.setenv("INKOS_MCP_STATEMENT_TIMEOUT_MS", "6500")

    actor = reference_identity("tok-pg")
    assert actor.user_id == "alice"
    assert seen["kwargs"]["options"] == "-c search_path=inkos -c statement_timeout=6500"


def test_database_read_only_and_streaming_sqlite_and_postgres(tmp_path, monkeypatch):
    db_path = tmp_path / "ro.sqlite3"
    db = Database(f"sqlite:///{db_path}")
    db.initialize()
    db.append_operations("alice", [
        make_operation("doc-1", "documents", "doc-1", 1, {"id": "doc-1", "title": "RO Test"}),
    ])

    with db.transaction(read_only=True) as run:
        with run.stream("SELECT op_id FROM operations WHERE owner = ?", ("alice",)) as rows:
            op_ids = [row["op_id"] for row in rows]
        assert len(op_ids) == 1
        with pytest.raises(Exception):
            run("INSERT INTO sync_sequence(id, cursor) VALUES (2, 0)")

    # Verify PostgreSQL streaming cursor path through Database.transaction(read_only=True).
    pg_db = Database("postgresql://unused", statement_timeout_ms=4200, read_only=True)
    fake_cursor = MagicMock()
    fake_cursor.stream.return_value = (row for row in [{"op_id": "pg-op-1"}])
    fake_conn = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor
    monkeypatch.setattr(pg_db, "_connect", lambda: fake_conn)
    with pg_db.transaction(read_only=True) as run:
        with run.stream("SELECT op_id FROM operations WHERE owner = ?", ("alice",)) as rows:
            assert list(rows) == [{"op_id": "pg-op-1"}]
    fake_cursor.stream.assert_called_once_with("SELECT op_id FROM operations WHERE owner = %s", ("alice",))


PRIVACY_CASES = [
    pytest.param(
        "camel_private_owner_entity",
        {"id": "e1", "layerId": "shared-layer", "privateOwnerUserId": "alice"},
        {"id": "shared-layer", "visibility": "shared", "ownerUserId": "alice"},
        True,
        False,
        id="camel_private_owner_entity",
    ),
    pytest.param(
        "snake_private_owner_entity",
        {"id": "e2", "layerId": "shared-layer", "private_owner_user_id": "alice"},
        {"id": "shared-layer", "visibility": "shared", "ownerUserId": "alice"},
        True,
        False,
        id="snake_private_owner_entity",
    ),
    pytest.param(
        "camel_private_layer_owner_user_id",
        {"id": "e3", "layerId": "priv-camel"},
        {"id": "priv-camel", "visibility": "private", "ownerUserId": "alice"},
        True,
        False,
        id="camel_private_layer_owner_user_id",
    ),
    pytest.param(
        "snake_private_layer_owner_user_id",
        {"id": "e4", "layerId": "priv-snake"},
        {"id": "priv-snake", "visibility": "private", "owner_user_id": "alice"},
        True,
        False,
        id="snake_private_layer_owner_user_id",
    ),
    pytest.param(
        "snake_private_layer_private_owner",
        {"id": "e5", "layerId": "priv-snake-explicit"},
        {"id": "priv-snake-explicit", "private_owner_user_id": "alice"},
        True,
        False,
        id="snake_private_layer_private_owner",
    ),
    pytest.param(
        "private_flag_snake_owner",
        {"id": "e6", "layerId": "shared-layer", "private": True, "owner_user_id": "alice"},
        {"id": "shared-layer", "visibility": "shared", "ownerUserId": "alice"},
        True,
        False,
        id="private_flag_snake_owner",
    ),
    pytest.param(
        "is_private_camel_owner",
        {"id": "e7", "layerId": "shared-layer", "isPrivate": True, "ownerUserId": "alice"},
        {"id": "shared-layer", "visibility": "shared", "ownerUserId": "alice"},
        True,
        False,
        id="is_private_camel_owner",
    ),
    pytest.param(
        "shared_layer_with_owner_visible_to_all",
        {"id": "e8", "layerId": "shared-layer"},
        {"id": "shared-layer", "visibility": "shared", "ownerUserId": "alice"},
        True,
        True,
        id="shared_layer_with_owner_visible_to_all",
    ),
    pytest.param(
        "private_without_owner_hidden_from_all",
        {"id": "e9", "layerId": "priv-no-owner"},
        {"id": "priv-no-owner", "visibility": "private"},
        False,
        False,
        id="private_without_owner_hidden_from_all",
    ),
]


@pytest.mark.parametrize("owner_key", ("privateOwnerUserId", "private_owner_user_id"))
def test_wire_operation_keeps_private_owner_only_for_trusted_annotations(owner_key):
    operation = make_operation("ws", "notes", "n", 1, {"id": "n", owner_key: "alice"})
    operation[owner_key] = "alice"

    untrusted = wire_operation(operation)
    assert owner_key not in untrusted
    assert owner_key not in untrusted["value"]

    assert wire_operation(operation, from_log=True) == operation


@pytest.mark.parametrize("case_id,entity,layer,alice_expected,bob_expected", PRIVACY_CASES)
def test_privacy_policy_parity_server_and_mcp(case_id, entity, layer, alice_expected, bob_expected):
    doc_op = {
        "collection": "documents",
        "documentId": "ws-1",
        "entityId": "ws-1",
        "action": "put",
        "timestamp": 1,
        "value": {"id": "ws-1", "layers": [layer]},
    }
    entity_op = {
        "collection": "notes",
        "documentId": "ws-1",
        "entityId": entity["id"],
        "action": "put",
        "timestamp": 2,
        "value": {**entity, "targetId": "board:ws-1"},
    }
    privacy = CanvasPrivacy([doc_op, entity_op])

    assert is_entity_visible(entity, "alice", layer=layer) is alice_expected
    assert is_entity_visible(entity, "bob", layer=layer) is bob_expected
    assert (privacy.filter_op(entity_op, "alice") is not None) is alice_expected
    assert (privacy.filter_op(entity_op, "bob") is not None) is bob_expected
    filtered_doc_alice = privacy.filter_op(doc_op, "alice")
    filtered_doc_bob = privacy.filter_op(doc_op, "bob")
    assert is_layer_visible(layer, "alice") is (len(filtered_doc_alice["value"]["layers"]) == 1)
    assert is_layer_visible(layer, "bob") is (len(filtered_doc_bob["value"]["layers"]) == 1)
    if not bob_expected and layer.get("visibility") != "private" and not layer.get("private_owner_user_id"):
        assert has_private_canvas_marker(entity_op) is True


def test_sqlite_and_postgres_mcp_visibility_parity(tmp_path, monkeypatch):
    clear_store_cache()
    db_path = tmp_path / "parity.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(db_path))

    db = Database(f"sqlite:///{db_path}")
    db.initialize()
    acl = TreeAclService(db, allow_unregistered=True)
    sync = SyncService(db, acl)
    ws_id = "ws-parity"
    target = f"board:{ws_id}"

    alice_token, bob_token = "tok-alice", "tok-bob"
    alice_hash, bob_hash = sha256(alice_token.encode()).hexdigest(), sha256(bob_token.encode()).hexdigest()
    with db.transaction(write=True) as run:
        run(
            "INSERT INTO mcp_sessions(token_hash, user_id, scope, issued_at) VALUES (?, 'alice', 'read,write,write_any_layer', 1)",
            (alice_hash,),
        )
        run(
            "INSERT INTO mcp_sessions(token_hash, user_id, scope, issued_at) VALUES (?, 'bob', 'read,write,write_any_layer', 1)",
            (bob_hash,),
        )

    alice = UserIdentity("alice", scope="read,write,write_any_layer", via="mcp", token_hash=alice_hash)
    bob = UserIdentity("bob", scope="read,write,write_any_layer", via="mcp", token_hash=bob_hash)

    ws_node = db.upsert_acl_node("workspace", ws_id, owner="alice")
    db.upsert_acl_entry(ws_node["id"], "bob", "user", "editor", granted_by="alice")

    layers = [
        {"id": "shared-layer", "name": "Shared", "visibility": "shared", "ownerUserId": "alice"},
        {"id": "priv-camel", "name": "PrivCamel", "visibility": "private", "ownerUserId": "alice"},
        {"id": "priv-snake", "name": "PrivSnake", "visibility": "private", "owner_user_id": "alice"},
        {"id": "priv-explicit-snake", "name": "PrivExplicitSnake", "private_owner_user_id": "alice"},
    ]
    doc_value = {"id": ws_id, "title": "Parity", "kind": "board", "layers": layers}
    sync.apply_batch([make_operation(ws_id, "documents", ws_id, 1, doc_value)], alice)

    stroke_base = {
        "targetId": target,
        "brush": {"id": "ink-gel", "kind": "gel", "color": "#111111", "size": 2, "opacity": 1},
        "points": [{"x": 10, "y": 10, "pressure": 0.5}, {"x": 30, "y": 30, "pressure": 0.5}],
        "bbox": {"minX": 10, "minY": 10, "maxX": 30, "maxY": 30},
        "dirty": True,
    }
    test_ops = [
        make_operation(ws_id, "notes", "n-shared", 10, {"id": "n-shared", "targetId": target, "layerId": "shared-layer", "content": "public"}),
        make_operation(ws_id, "notes", "n-priv-camel-layer", 11, {"id": "n-priv-camel-layer", "targetId": target, "layerId": "priv-camel", "content": "secret1"}),
        make_operation(ws_id, "notes", "n-priv-snake-layer", 12, {"id": "n-priv-snake-layer", "targetId": target, "layerId": "priv-snake", "content": "secret2"}),
        make_operation(ws_id, "notes", "n-priv-explicit-layer", 13, {"id": "n-priv-explicit-layer", "targetId": target, "layerId": "priv-explicit-snake", "content": "secret3"}),
        make_operation(ws_id, "notes", "n-priv-entity-camel", 14, {"id": "n-priv-entity-camel", "targetId": target, "layerId": "shared-layer", "privateOwnerUserId": "alice", "content": "secret4"}),
        make_operation(ws_id, "notes", "n-priv-entity-snake", 15, {"id": "n-priv-entity-snake", "targetId": target, "layerId": "shared-layer", "private_owner_user_id": "alice", "content": "secret5"}),
        make_operation(ws_id, "strokes", "s-shared", 16, {"id": "s-shared", "layerId": "shared-layer", **stroke_base}),
        make_operation(ws_id, "strokes", "s-priv-snake", 17, {"id": "s-priv-snake", "layerId": "priv-snake", **stroke_base}),
    ]
    # Seed persisted legacy operations through the server database. The sync
    # service strips explicit private owner fields from client annotations.
    def imported_workspace_operation(_run, _op):
        return "alice", "sync", None, None, None, "shared", ws_id

    db.append_operations("alice", test_ops, prepare=imported_workspace_operation)

    # 1. Server CanvasPrivacy expectations
    all_ops = [make_operation(ws_id, "documents", ws_id, 1, doc_value), *test_ops]
    server_privacy = CanvasPrivacy(all_ops)
    expected_alice_notes = {
        op["entityId"] for op in test_ops if op["collection"] == "notes" and server_privacy.filter_op(op, "alice") is not None
    }
    expected_bob_notes = {
        op["entityId"] for op in test_ops if op["collection"] == "notes" and server_privacy.filter_op(op, "bob") is not None
    }
    assert expected_alice_notes == {
        "n-shared", "n-priv-camel-layer", "n-priv-snake-layer",
        "n-priv-explicit-layer", "n-priv-entity-camel", "n-priv-entity-snake",
    }
    assert expected_bob_notes == {"n-shared"}

    # 2. SQLite MCP parity across Canvas, live_entities, _clusters, _render_target, manage_layers
    for actor, expected_notes, expected_strokes, expected_layer_ids in (
        (alice, expected_alice_notes, {"s-shared", "s-priv-snake"}, {"shared-layer", "priv-camel", "priv-snake", "priv-explicit-snake"}),
        (bob, expected_bob_notes, {"s-shared"}, {"shared-layer"}),
    ):
        with database(actor=actor) as (store, owner):
            canvas = Canvas(store, owner, target)
            canvas_ops = list(canvas.operations())
            canvas_notes = {op["entityId"] for op in canvas_ops if op["collection"] == "notes"}
            assert canvas_notes == expected_notes

            entities = live_entities(store, owner, ("notes", "strokes"), ws_id)
            assert {item["id"] for _, _, item in entities["notes"]} == expected_notes
            assert {item["id"] for _, _, item in entities["strokes"]} == expected_strokes

            workspace = resolve_workspace(store, owner, workspace_id=ws_id)
            clusters = _clusters(store, owner, workspace, doc_id=ws_id, target_id=target)
            cluster_strokes = {s["id"] for cluster in clusters for s in cluster.strokes}
            assert cluster_strokes == expected_strokes

            with _render_target(store, owner, workspace, ws_id, target) as (strokes, composite):
                assert {s["id"] for s in strokes} == expected_strokes
                assert {n["id"] for n in composite["notes"]} == expected_notes

        token = f"tok-{actor.user_id}"
        with db.transaction(write=True) as run:
            run(
                "INSERT OR REPLACE INTO mcp_sessions(token_hash, user_id, scope, issued_at) VALUES (?, ?, ?, 1)",
                (sha256(token.encode()).hexdigest(), actor.user_id, actor.scope),
            )
        monkeypatch.setenv("INKOS_MCP_TOKEN", token)
        listed_layers = manage_layers(target, "list")["layers"]
        assert {layer["id"] for layer in listed_layers} == expected_layer_ids

    # 3. PostgreSQL dialect path parity through McpStore.stream_canvas_operations
    layer_map = {layer["id"]: layer for layer in layers}
    pg_rows = [{"payload": json.dumps(op), "author_user_id": "alice"} for op in test_ops if op["collection"] == "notes"]
    for actor, expected_notes in ((alice, expected_alice_notes), (bob, expected_bob_notes)):
        fake_cursor = MagicMock()
        fake_cursor.stream.return_value = (row for row in pg_rows)
        fake_conn = MagicMock()
        fake_conn.cursor.return_value.__enter__.return_value = fake_cursor
        pg_store = McpStore(fake_conn, postgres=True)
        pg_store.actor = actor
        streamed = list(pg_store.stream_canvas_operations("alice", ws_id, ws_id, ("notes",), target, layer_map))
        assert {op["entityId"] for op in streamed} == expected_notes
        assert isinstance(pg_store, StoreConnection)


@pytest.mark.parametrize("use_heads", [True, False])
@pytest.mark.parametrize("collections", [("notes",), ("documents", "notes")])
def test_private_document_update_still_filters_legacy_layer_contents(tmp_path, monkeypatch, use_heads, collections):
    db_path = tmp_path / "private-head.db"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(db_path))
    db = Database(f"sqlite:///{db_path}")
    db.initialize()
    doc = "private-head"
    target = f"board:{doc}"
    layer = {"id": "legacy", "visibility": "private", "owner_user_id": "alice"}
    node = db.upsert_acl_node("workspace", doc, owner="alice")
    db.upsert_acl_entry(node["id"], "bob", "user", "editor", granted_by="alice")
    operations = [
        make_operation(doc, "documents", doc, 1, {"id": doc, "layers": [layer]}),
        make_operation(doc, "notes", "private", 2, {"id": "private", "targetId": target, "layer_id": "legacy"}),
        make_operation(doc, "notes", "public", 3, {"id": "public", "targetId": target, "layerId": "public"}),
        make_operation(doc, "documents", doc, 4, {"id": doc, "layers": [{**layer, "name": "Renamed"}]}),
    ]
    operations[-1]["privateOwnerUserId"] = "alice"
    db.append_operations("alice", operations, prepare=lambda _run, _op: ("alice", "sync", None, None, None, "shared", doc))

    with database(actor=UserIdentity("bob", scope="read", workspace_id=doc)) as (store, owner):
        rows = store.query_live_entities(owner, collections, doc, _use_heads=use_heads)
        assert {value["id"] for _, _, value in rows["notes"]} == {"public"}
        if "documents" in collections:
            assert [value["id"] for _, _, value in rows["documents"]] == [doc]


def test_canvas_stream_preserves_legacy_entity_ownership():
    layer = {"id": "private", "visibility": "private", "ownerUserId": "bob"}
    rows = [
        {"id": "other-owner", "owner_user_id": "alice"},
        {"id": "own-entity", "ownerUserId": "bob"},
        {"id": "ownerless-private", "isPrivate": True, "layer_id": "private"},
        {"id": "empty-owner", "private_owner_user_id": ""},
        {"id": "malformed-owner", "privateOwnerUserId": {"user": "bob"}},
        {"id": "on-own-layer", "layer_id": "private"},
        {"id": "public"},
    ]
    connection = MagicMock()
    connection.execute.return_value = [
        {"payload": json.dumps(make_operation("ws", "notes", row["id"], 1, {**row, "targetId": "board:ws"})),
         "author_user_id": "alice"}
        for row in rows
    ]
    store = McpStore(connection)
    store.actor = UserIdentity("bob")
    operations = store.stream_canvas_operations("alice", "ws", "ws", ("notes",), "board:ws", {"private": layer})
    assert {op["entityId"] for op in operations} == {"own-entity", "on-own-layer", "public"}
