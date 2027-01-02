"""Typed server repository for MCP data access across SQLite and PostgreSQL."""

from collections import OrderedDict, defaultdict
from collections.abc import Callable, Iterable
from contextlib import closing, contextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from threading import Lock
from time import time_ns
from typing import Any

from ..db import Database
from ..stroke_codec import compact_points_bounds, expand_stroke_value
from .acl_service import PermissionDeniedError, TreeAclService, UserIdentity
from .privacy_service import is_canvas_operation_visible, is_entity_visible, layer_id
from .sync_service import SyncService, resolve_target


NON_STROKE_COLLECTIONS = ("documents", "folders", "notes", "clips", "images", "spatialLinks")
OWNER_COLLECTIONS = (*NON_STROKE_COLLECTIONS, "strokes")
SNAPSHOT_COLLECTIONS = ("documents", "strokes", "notes", "clips", "images")
BOX_KEYS = ("minX", "minY", "maxX", "maxY")

_CACHE_LOCK = Lock()
_CACHE_MAX_OWNERS = 2
_TARGET_MAX_BYTES = 16 * 1024**2
_TARGET_MAX_COUNT = 12
_OWNER_CACHE: OrderedDict = OrderedDict()
_TARGET_CACHE: OrderedDict = OrderedDict()
_FLIGHT_LOCKS: dict[Any, "_Flight"] = {}
_CACHE_GENERATION = 0


def millis() -> int:
    return time_ns() // 1_000_000


def statement_timeout_ms() -> int:
    """Return configured PostgreSQL statement timeout in milliseconds for MCP queries."""
    value = os.environ.get("INKOS_MCP_STATEMENT_TIMEOUT_MS", "30000")
    try:
        timeout = int(value)
    except (TypeError, ValueError):
        return 30000
    return timeout if timeout > 0 else 30000


def _as_bbox(box) -> dict[str, float]:
    return dict(zip(BOX_KEYS, box))


def _prepare_stroke(stroke: dict) -> dict:
    if not all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS):
        points = stroke.get("points")
        if points:
            stroke["bbox"] = _as_bbox((
                min(point["x"] for point in points),
                min(point["y"] for point in points),
                max(point["x"] for point in points),
                max(point["y"] for point in points),
            ))
        elif stroke.get("compactPoints") is not None:
            stroke["bbox"] = _as_bbox(compact_points_bounds(stroke["compactPoints"]))
    return stroke


def _expand_runtime_stroke(stroke: dict) -> dict:
    """Decode stored geometry into the editable MCP stroke representation."""
    expanded = expand_stroke_value(stroke)
    if isinstance(expanded, dict):
        expanded.pop("compactPoints", None)
    return expanded


def _valid_blob_hash(digest: str | None) -> bool:
    return isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest) is not None


@dataclass
class OwnerCacheEntry:
    watermark: tuple
    loaded: bool = False
    non_strokes: dict | None = None
    stroke_summaries: list | None = None
    clusters: list | None = None
    stroke_cursors: dict = field(default_factory=dict)
    stroke_patches: dict = field(default_factory=dict)
    spatial_link_deletions: list = field(default_factory=list)


@dataclass
class TargetCacheEntry:
    watermark: tuple
    rows: list
    weight: int


def clear_store_cache() -> None:
    global _CACHE_GENERATION
    with _CACHE_LOCK:
        _OWNER_CACHE.clear()
        _TARGET_CACHE.clear()
        _CACHE_GENERATION += 1


def invalidate_store_cache(key: Any) -> None:
    global _CACHE_GENERATION
    with _CACHE_LOCK:
        _evict_owner(key)
        _CACHE_GENERATION += 1


def _evict_owner(key: Any) -> None:
    _OWNER_CACHE.pop(key, None)
    for target_key in tuple(_TARGET_CACHE):
        if target_key[0] == key:
            del _TARGET_CACHE[target_key]


@dataclass
class _Flight:
    lock: Lock = field(default_factory=Lock)
    users: int = 0


@contextmanager
def _single_flight(key: Any):
    with _CACHE_LOCK:
        flight = _FLIGHT_LOCKS.setdefault(key, _Flight())
        flight.users += 1
    try:
        with flight.lock:
            yield
    finally:
        with _CACHE_LOCK:
            flight.users -= 1
            if not flight.users:
                del _FLIGHT_LOCKS[key]


def _operation_prefix_guard(store: "McpStore", collections: Iterable[str], *, snapshots_only: bool = False) -> str:
    prefix = "left(payload, 260)" if store.postgres else "substr(payload, 1, 260)"
    byte_length = "octet_length(payload)" if store.postgres else "length(CAST(payload AS BLOB))"
    # psycopg requires escaped literal percent signs alongside bound parameters.
    wildcard = "%%" if store.postgres else "%"

    def matches(collection: str) -> str:
        compact = f'{wildcard}"collection":"{collection}"{wildcard}'
        spaced = f'{wildcard}"collection": "{collection}"{wildcard}'
        return f"({prefix} LIKE '{compact}' OR {prefix} LIKE '{spaced}')"

    snapshots = matches("workspaceSnapshots")
    if snapshots_only:
        return f"({snapshots} OR {byte_length} <= 4096)"
    guards = []
    if "workspaceSnapshots" not in collections:
        guards.append(f"NOT ({snapshots} AND {byte_length} > 4096)")
    if "strokes" not in collections:
        guards.append(f"NOT ({matches('strokes')} AND {byte_length} > 4096)")
    return " AND ".join(guards) or "TRUE"


def filtered_operations_sql(
    store: "McpStore",
    collections: Iterable[str],
    *,
    snapshots_only: bool = False,
    extra_where: str | None = None,
    materialize: bool | None = None,
) -> str:
    guard = _operation_prefix_guard(store, collections, snapshots_only=snapshots_only)
    filters = f" AND ({extra_where})" if extra_where else ""
    materialized = " MATERIALIZED" if store.postgres and materialize is not False else ""
    if store.actor and store.actor.workspace_id:
        personal = f"SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND ops_namespace = 'personal' AND {guard}{filters}"
        shared = f"SELECT cursor, op_id, payload FROM operations WHERE ops_namespace = 'shared' AND namespace_id = ? AND {guard}{filters}"
        return f"WITH filtered_ops AS{materialized} ({personal} UNION ALL {shared})"
    if store.actor and store.actor.token_hash:
        personal = f"SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND ops_namespace = 'personal' AND {guard}{filters}"
        workspaces = tuple(sorted(store.allowed_workspaces))
        if workspaces:
            markers = ", ".join("?" for _ in workspaces)
            shared = (
                f"SELECT cursor, op_id, payload FROM operations WHERE ops_namespace = 'shared' "
                f"AND namespace_id IN ({markers}) AND {guard}{filters}"
            )
        else:
            shared = f"SELECT cursor, op_id, payload FROM operations WHERE FALSE AND {guard}{filters}"
        return f"WITH filtered_ops AS{materialized} ({personal} UNION ALL {shared})"
    return f"""WITH filtered_ops AS{materialized} (
        SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND {guard}{filters}
    )"""


def filtered_operations_params(store: "McpStore", owner: str, extra: tuple = ()) -> tuple:
    """Bind pushed-down filters once for each indexed tenant branch."""
    params = store.operation_params(owner)
    if store.actor and store.actor.workspace_id:
        return (*params[:1], *extra, *params[1:], *extra)
    if store.actor and store.actor.token_hash:
        return (owner, *extra, *sorted(store.allowed_workspaces), *extra)
    return (*params, *extra)


class McpStore:
    """Transactional server repository handle for MCP read and write operations."""

    def __init__(
        self,
        connection: Any,
        *,
        postgres: bool = False,
        blob_dir: Path | None = None,
        cache_key: Any = None,
        stable_snapshot: bool = False,
    ):
        self.connection = connection
        self.postgres = postgres
        self.blob_dir = blob_dir
        self.cache_key = cache_key
        self.owner_state: OwnerCacheEntry | None = None
        self.stable_snapshot = stable_snapshot
        self.table_presence: dict[str, bool] = {}
        self.allowed_documents: set[str] | None = None
        self.allowed_workspaces: set[str] = set()
        self.pending_publications: list = []
        self.sync_service: SyncService | None = None
        self.actor: UserIdentity | None = None
        self.media_storage: Any = None
        self.db_identity: Any = None

    def visible(self, doc_id: str | None) -> bool:
        return self.allowed_documents is None or doc_id in self.allowed_documents

    def operation_params(self, owner: str) -> tuple:
        if self.actor and self.actor.workspace_id:
            return owner, self.actor.workspace_id
        if self.actor and self.actor.token_hash:
            return owner, owner, millis() // 1000
        return (owner,)

    def execute(self, sql: str, params: Any = ()):
        return self.connection.execute(sql.replace("?", "%s") if self.postgres else sql, params)

    @contextmanager
    def stream(self, sql: str, params: Any = ()):
        if self.postgres:
            # A regular psycopg cursor buffers the entire result before yielding any rows.
            with self.connection.cursor() as cursor, closing(cursor.stream(sql.replace("?", "%s"), params)) as rows:
                yield rows
        else:
            yield self.execute(sql, params)

    def executemany(self, sql: str, params: Any):
        cursor = self.connection.cursor()
        cursor.executemany(sql.replace("?", "%s") if self.postgres else sql, params)
        return cursor

    def has_table(self, name: str) -> bool:
        if self.cache_key and name in self.table_presence:
            return self.table_presence[name]
        if self.postgres:
            sql = "SELECT 1 FROM information_schema.tables WHERE table_schema = ANY(current_schemas(false)) AND table_name = ?"
        else:
            sql = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
        exists = self.execute(sql, (name,)).fetchone() is not None
        if self.cache_key:
            self.table_presence[name] = exists
        return exists

    def json_field(self, column: str, field_name: str) -> str:
        if self.postgres:
            return f"({column}::jsonb)->>'{field_name}'"
        return f"json_extract({column}, '$.{field_name}')"

    # --- Typed repository methods ---

    def current_cursor(self) -> int:
        row = self.execute("SELECT cursor FROM sync_sequence WHERE id = 1").fetchone()
        return int(row["cursor"])

    def count_snapshots(self, owner: str, doc_id: str) -> int:
        if not self.has_table("snapshots"):
            return 0
        row = self.execute(
            "SELECT COUNT(*) AS count FROM snapshots WHERE owner = ? AND doc_id = ?",
            (owner, doc_id),
        ).fetchone()
        return int(row["count"])

    def latest_snapshot_timestamp(self, owner: str, doc_id: str) -> int | None:
        row = self.execute(
            "SELECT MAX(created_at) AS latest FROM snapshots WHERE owner = ? AND doc_id = ?",
            (owner, doc_id),
        ).fetchone()
        return row["latest"] if row else None

    def stream_document_snapshots(self, owner: str, doc_id: str, limit: int | None = 20) -> list[dict]:
        if not self.has_table("snapshots"):
            return []
        query = (
            "SELECT id, created_at, state FROM snapshots WHERE owner = ? AND doc_id = ? "
            "ORDER BY created_at DESC, id DESC"
        )
        params: list[Any] = [owner, doc_id]
        if limit is not None:
            query += " LIMIT ?"
            params.append(limit)
        snapshots = []
        with self.stream(query, params) as rows:
            for row in rows:
                state = json.loads(row["state"])
                state = state if isinstance(state, dict) else {}
                metadata = state.get("metadata")
                metadata = metadata if isinstance(metadata, dict) else {}
                snapshots.append({
                    "id": row["id"],
                    "createdAt": row["created_at"],
                    **{key: metadata.get(key) for key in ("reason", "tool", "summary")},
                    "counts": {
                        key: len(state[key]) if isinstance(state.get(key), list) else 0
                        for key in SNAPSHOT_COLLECTIONS
                    },
                })
        return snapshots

    def get_metadata_payload(self, owner: str, kind: str, entity_id: str) -> dict | None:
        row = self.execute(
            "SELECT payload FROM metadata WHERE owner = ? AND kind = ? AND id = ?",
            (owner, kind, entity_id),
        ).fetchone()
        return json.loads(row["payload"]) if row else None

    def list_metadata_ids(self, owner: str, kind: str) -> list[str]:
        return [
            row["id"]
            for row in self.execute(
                "SELECT id FROM metadata WHERE owner = ? AND kind = ?",
                (owner, kind),
            )
        ]

    def list_metadata_rows(self, owner: str, kind: str) -> list[tuple[str, dict]]:
        if not self.has_table("metadata"):
            return []
        rows = self.execute(
            "SELECT id, payload FROM metadata WHERE owner = ? AND kind = ?",
            (owner, kind),
        )
        return [(row["id"], json.loads(row["payload"])) for row in rows]

    def deleted_document_ids(self, owner: str) -> set[str]:
        if not self.has_table("metadata"):
            return set()
        rows = self.execute(
            "SELECT id, payload FROM metadata WHERE owner = ? AND kind = 'documents'",
            (owner,),
        )
        return {row["id"] for row in rows if json.loads(row["payload"]).get("deleted") is True}

    def list_acl_workspace_ids(self) -> list[str]:
        if not self.has_table("acl_nodes"):
            return []
        rows = self.execute("SELECT res_id FROM acl_nodes WHERE res_kind = 'workspace'").fetchall()
        return [row["res_id"] for row in rows]

    def list_acl_children(self, parent_id: str) -> list[dict]:
        return [dict(row) for row in self.execute("SELECT * FROM acl_nodes WHERE parent_id = ?", (parent_id,))]

    def get_account_session_state(self, owner: str) -> dict | None:
        if self.has_table("account_session_state"):
            row = self.execute("SELECT payload FROM account_session_state WHERE owner = ?", (owner,)).fetchone()
            if row is not None:
                state = json.loads(row["payload"])
                return state if isinstance(state, dict) else None
        if not self.has_table("operations"):
            return None
        candidates = (self.latest_entity_operation(owner, collection, "__session_state__")
                      for collection in ("sessionState", "workspaces"))
        operation = max((row for row in candidates if row), key=lambda row: (row["timestamp"], row["opId"]), default={})
        value = operation.get("value")
        return value if operation.get("action") == "put" and isinstance(value, dict) else None

    def owns_blob(self, owner: str, digest: str | None) -> bool:
        return (
            _valid_blob_hash(digest)
            and self.has_table("blob_owners")
            and self.execute(
                "SELECT 1 FROM blob_owners WHERE owner = ? AND sha256 = ?",
                (owner, digest),
            ).fetchone()
            is not None
        )

    def get_blob_contents(self, digest: str | None, *, include_contents: bool = True) -> bytes | bool | None:
        if not self.has_table("blob_contents"):
            return None
        select = "contents" if include_contents else "1"
        row = self.execute(f"SELECT {select} FROM blob_contents WHERE sha256 = ?", (digest,)).fetchone()
        if row is None:
            return None
        return bytes(row["contents"]) if include_contents else True

    def get_registered_blob(self, digest: str) -> dict | None:
        if not self.has_table("blobs"):
            return None
        row = self.execute(
            "SELECT storage_backend, storage_key FROM blobs WHERE sha256 = ?",
            (digest,),
        ).fetchone()
        return dict(row) if row is not None else None

    def owner_watermark(self, owner: str) -> tuple | None:
        if not self.cache_key or not self.has_table("operations"):
            return None
        row = self.execute(
            "SELECT COALESCE(MAX(cursor), 0) AS cursor, COUNT(*) AS count FROM operations WHERE owner = ?",
            (owner,),
        ).fetchone()
        operation = (row["cursor"], row["count"])
        metadata = (0, 0, 0, "")
        if self.has_table("metadata"):
            row = self.execute(
                """SELECT COUNT(*) AS count, COALESCE(MAX(timestamp), 0) AS timestamp,
                   COALESCE(SUM(LENGTH(payload)), 0) AS bytes, COALESCE(MAX(op_id), '') AS op_id
                   FROM metadata WHERE owner = ?""",
                (owner,),
            ).fetchone()
            metadata = (row["count"], row["timestamp"], row["bytes"], row["op_id"])
        return (*operation, *metadata)

    def stream_canvas_operations(
        self,
        owner: str,
        workspace_id: str,
        doc_id: str,
        collections: tuple[str, ...],
        target_id: str,
        layers: dict[str, dict],
    ):
        """Stream live winner operations for one canvas target filtered by shared privacy policy."""
        document = self.json_field("o.payload", "documentId")
        marks = ", ".join("?" for _ in collections)
        candidate_collection = self.json_field("payload", "collection")
        candidate_entity = self.json_field("payload", "entityId")
        candidate_document = self.json_field("payload", "documentId")
        sql = f"""WITH candidates AS (
            SELECT DISTINCT ({candidate_collection}) AS collection, ({candidate_entity}) AS entity_id
            FROM operations WHERE owner = ?
              AND ({candidate_collection}) IN ({marks}) AND ({candidate_document}) = ?
            UNION
            SELECT DISTINCT ({candidate_collection}) AS collection, ({candidate_entity}) AS entity_id
            FROM operations WHERE ops_namespace = 'shared' AND namespace_id = ?
              AND ({candidate_collection}) IN ({marks}) AND ({candidate_document}) = ?
        ), ranked AS (
            SELECT h.winner_cursor, ROW_NUMBER() OVER (
                PARTITION BY h.collection, h.entity_id ORDER BY h.timestamp DESC, h.op_id DESC
            ) AS position FROM candidates c JOIN entity_heads h
              ON h.collection = c.collection AND h.entity_id = c.entity_id
            WHERE (h.namespace = 'personal' AND h.namespace_id = ?) OR
                  (h.namespace = 'shared' AND h.namespace_id = ?)
        ) SELECT o.payload, o.author_user_id FROM ranked r JOIN operations o ON o.cursor = r.winner_cursor
          WHERE r.position = 1 AND ({document}) = ?
          ORDER BY o.cursor"""
        args = (
            owner, *collections, doc_id,
            workspace_id, *collections, doc_id,
            owner, workspace_id, doc_id,
        )
        viewer = self.actor.user_id if self.actor else owner
        with self.stream(sql, args) as rows:
            for row in rows:
                op = json.loads(row["payload"])
                value = op.get("value") or {}
                layer = layers.get(layer_id(value))
                if (
                    op["action"] == "put"
                    and not value.get("deleted")
                    and (value.get("targetId") or value.get("canvasTargetId")) == target_id
                    and is_canvas_operation_visible(op, viewer, layer=layer)
                ):
                    op["authorUserId"] = row["author_user_id"] or op.get("authorUserId")
                    yield op

    def entity_heads_current(self) -> bool:
        """Return whether entity_heads covers every operation in this store."""
        if not self.has_table("entity_heads") or not self.has_table("operations"):
            return False
        row = self.execute(
            """SELECT
            COALESCE((SELECT MAX(latest_cursor) FROM entity_heads), 0) AS heads_cursor,
            COALESCE((SELECT MAX(cursor) FROM operations), 0) AS operations_cursor"""
        ).fetchone()
        return row["heads_cursor"] >= row["operations_cursor"]

    def entity_heads_scope_compatible(self, owner: str) -> bool:
        # Legacy actor-less reads filter by owner, irrespective of ops_namespace.
        # The personal head scope is equivalent only when that owner has no shared ops.
        if self.actor is not None:
            return True
        row = self.execute(
            "SELECT 1 FROM operations WHERE owner = ? AND ops_namespace != 'personal' LIMIT 1",
            (owner,),
        ).fetchone()
        return row is None

    def _query_live_entities_from_heads(
        self,
        owner: str,
        collections: tuple[str, ...],
        doc_id: str | None,
        doc_ids: frozenset[str] | None,
        target_id: str | None,
    ) -> defaultdict[str, list]:
        """Load current document entities from indexed heads rather than operation history."""
        entities: defaultdict[str, list] = defaultdict(list)
        if self.actor and self.actor.workspace_id:
            shared_ids: tuple[str, ...] = (self.actor.workspace_id,)
        elif self.actor and self.actor.token_hash:
            shared_ids = tuple(sorted(self.allowed_workspaces))
        else:
            shared_ids = ()
        namespaces = (("personal", owner), *(("shared", ws) for ws in shared_ids))
        namespace_params = tuple(value for namespace in namespaces for value in namespace)
        collection_sql = ", ".join("?" for _ in collections)
        operation_collection = self.json_field("payload", "collection")
        operation_document = self.json_field("payload", "documentId")
        doc_filter = (
            f"({operation_document}) = ?"
            if doc_id is not None
            else f"({operation_document}) IN ({', '.join('?' for _ in doc_ids)})"
        )
        doc_params = [doc_id] if doc_id is not None else list(doc_ids)

        # Personal rows created before namespace_id backfills may have namespace_id IS NULL,
        # so personal operations match by (owner, ops_namespace='personal') just like filtered_operations_sql.
        cursor_branches = [
            f"SELECT cursor FROM operations WHERE owner = ? AND ops_namespace = 'personal' "
            f"AND ({operation_collection}) IN ({collection_sql}) AND {doc_filter}"
        ]
        cursor_params: list[Any] = [owner, *collections, *doc_params]
        if shared_ids:
            shared_markers = ", ".join("?" for _ in shared_ids)
            cursor_branches.append(
                f"SELECT cursor FROM operations WHERE ops_namespace = 'shared' AND namespace_id IN ({shared_markers}) "
                f"AND ({operation_collection}) IN ({collection_sql}) AND {doc_filter}"
            )
            cursor_params.extend((*shared_ids, *collections, *doc_params))

        materialized = " MATERIALIZED" if self.postgres else ""
        cursor_cte = f"WITH doc_cursors AS{materialized} ({' UNION ALL '.join(cursor_branches)})"
        namespace_sql = " OR ".join("(h.namespace = ? AND h.namespace_id = ?)" for _ in namespaces)

        if len(namespaces) == 1:
            query = f"""{cursor_cte},
                winner_heads AS{materialized} (
                    SELECT h.namespace, h.namespace_id, h.collection, h.entity_id,
                           h.timestamp AS head_timestamp, h.op_id AS head_op_id,
                           h.winner_cursor, h.meta_cursor, h.meta_timestamp, h.meta_payload
                    FROM doc_cursors c
                    JOIN entity_heads h ON h.winner_cursor = c.cursor
                    WHERE ({namespace_sql}) AND h.collection IN ({collection_sql})
                )
                SELECT w.namespace, w.namespace_id, w.collection, w.entity_id,
                       w.head_timestamp, w.head_op_id, w.meta_cursor, w.meta_timestamp, w.meta_payload,
                       o.cursor AS winner_cursor, o.payload AS winner_payload, m.payload AS meta_operation_payload
                FROM winner_heads w
                JOIN operations o ON o.cursor = w.winner_cursor
                LEFT JOIN operations m ON m.cursor = w.meta_cursor"""
            query_params = (*cursor_params, *namespace_params, *collections)
        else:
            query = f"""{cursor_cte},
                matched_keys AS{materialized} (
                    SELECT DISTINCT h.collection, h.entity_id
                    FROM doc_cursors c
                    JOIN entity_heads h ON h.winner_cursor = c.cursor
                    WHERE ({namespace_sql}) AND h.collection IN ({collection_sql})
                )
                SELECT h.namespace, h.namespace_id, h.collection, h.entity_id,
                       h.timestamp AS head_timestamp, h.op_id AS head_op_id,
                       h.meta_cursor, h.meta_timestamp, h.meta_payload,
                       o.cursor AS winner_cursor, o.payload AS winner_payload, m.payload AS meta_operation_payload
                FROM matched_keys k
                JOIN entity_heads h ON h.collection = k.collection AND h.entity_id = k.entity_id
                JOIN operations o ON o.cursor = h.winner_cursor
                LEFT JOIN operations m ON m.cursor = h.meta_cursor
                WHERE ({namespace_sql})"""
            query_params = (*cursor_params, *namespace_params, *collections, *namespace_params)

        winners: dict[tuple[str, str], tuple[Any, dict]] = {}
        head_metadata: defaultdict[tuple[str, str], list] = defaultdict(list)
        with self.stream(query, query_params) as rows:
            for row in rows:
                operation = json.loads(row["winner_payload"])
                op_doc = operation.get("documentId")
                if doc_id is not None and op_doc != doc_id:
                    continue
                if doc_ids is not None and op_doc not in doc_ids:
                    continue
                key = (row["collection"], row["entity_id"])
                head_metadata[key].append(row)
                previous = winners.get(key)
                if previous is None or (row["head_timestamp"], row["head_op_id"]) > (
                    previous[0]["head_timestamp"],
                    previous[0]["head_op_id"],
                ):
                    winners[key] = (row, operation)
        if not winners:
            return entities

        deleted_docs: set[str] = set()
        if self.has_table("metadata"):
            deleted_field = self.json_field("metadata.payload", "deleted")
            truth = "'true'" if self.postgres else "1"
            with self.stream(
                f"SELECT id FROM metadata WHERE owner = ? AND kind = 'documents' AND ({deleted_field}) = {truth}",
                (owner,),
            ) as rows:
                deleted_docs = {row["id"] for row in rows}

        operations: dict[tuple[str, str], dict] = {}
        for key, (_, operation) in winners.items():
            if operation.get("action") != "put" or operation.get("documentId") in deleted_docs:
                continue
            operations[key] = operation
        layers_by_doc = self._layers_for_operations(owner, operations.values())
        for key, operation in operations.items():
            if doc_id is not None and operation.get("documentId") != doc_id:
                continue
            if doc_ids is not None and operation.get("documentId") not in doc_ids:
                continue
            if not self.visible(operation["documentId"]):
                continue
            name, value = operation["collection"], operation["value"]
            if name == "strokes":
                patch_heads = head_metadata[key]
                eligible_patches = []
                for head in patch_heads:
                    if (
                        not head["meta_payload"]
                        or head["meta_timestamp"] is None
                        or head["meta_timestamp"] <= operation.get("timestamp", 0)
                    ):
                        continue
                    patch_op_id = ""
                    if head["meta_cursor"] is not None:
                        if head["meta_operation_payload"] is None:
                            continue
                        meta_operation = json.loads(head["meta_operation_payload"])
                        if meta_operation.get("documentId") != operation.get("documentId"):
                            continue
                        patch_op_id = meta_operation.get("opId", "")
                    eligible_patches.append((head, patch_op_id))
                if eligible_patches:
                    patch_head, _ = max(
                        eligible_patches,
                        key=lambda item: (item[0]["meta_timestamp"], item[1]),
                    )
                    patch = json.loads(patch_head["meta_payload"])
                    if isinstance(patch, dict):
                        value.update(patch)
            if target_id is not None and value.get("targetId") != target_id:
                continue
            if not self._live_operation_visible(operation, layers_by_doc):
                continue
            if name == "strokes":
                value = _expand_runtime_stroke(value)
            if name == "strokes" and target_id is not None:
                _prepare_stroke(value)
            entities[name].append((operation["documentId"], operation["timestamp"], value))
        return entities

    def _layers_for_operations(self, owner, operations):
        if self.actor is None:
            return {}
        documents = {}
        content_doc_ids = set()
        for operation in operations:
            doc_id = operation["documentId"]
            if not self.visible(doc_id):
                continue
            if operation["collection"] == "documents":
                documents[doc_id] = operation["value"]
            else:
                content_doc_ids.add(doc_id)
        if missing := content_doc_ids.difference(documents):
            rows = self.query_live_entities(owner, ("documents",), doc_ids=frozenset(missing))
            documents.update((doc, value) for doc, _, value in rows["documents"])
        return {
            doc: {layer["id"]: layer for layer in value.get("layers", [])
                  if isinstance(layer, dict) and isinstance(layer.get("id"), str)}
            for doc, value in documents.items() if isinstance(value, dict)
        }

    def _live_operation_visible(self, operation, layers_by_doc):
        # A document head may be stamped private when only its private layers
        # changed. ACL-visible heads still supply the layer map for other rows.
        if self.actor is None or operation["collection"] == "documents":
            return True
        value = operation["value"]
        layer = layers_by_doc.get(operation["documentId"], {}).get(layer_id(value))
        return is_entity_visible(value, self.actor.user_id, layer=layer, op=operation)

    def query_live_entities(
        self,
        owner: str,
        collections: tuple[str, ...],
        doc_id: str | None = None,
        *,
        doc_ids: frozenset[str] | None = None,
        target_id: str | None = None,
        _use_heads: bool = True,
    ) -> defaultdict[str, list]:
        entities: defaultdict[str, list] = defaultdict(list)
        if doc_ids is not None and not doc_ids:
            return entities
        if (
            _use_heads
            and (doc_id is not None or doc_ids is not None)
            and self.entity_heads_current()
            and self.entity_heads_scope_compatible(owner)
        ):
            return self._query_live_entities_from_heads(owner, collections, doc_id, doc_ids, target_id)
        markers = ", ".join("?" for _ in collections)
        collection = self.json_field("payload", "collection")
        entity = self.json_field("payload", "entityId")
        timestamp = self.json_field("payload", "timestamp")
        if self.postgres:
            timestamp = f"({timestamp})::bigint"
        action = self.json_field("latest.payload", "action")
        document = self.json_field("latest.payload", "documentId")
        conditions = ["version = 1", f"({action}) = 'put'"]
        params: list[Any] = []
        if doc_id is not None:
            conditions.append(f"({document}) = ?")
            params.append(doc_id)
        if doc_ids is not None:
            conditions.append(f"({document}) IN ({', '.join('?' for _ in doc_ids)})")
            params.extend(doc_ids)
        if target_id is not None:
            target_field = (
                "(latest.payload::jsonb #>> '{value,targetId}')"
                if self.postgres
                else "json_extract(latest.payload, '$.value.targetId')"
            )
            conditions.append(f"({target_field}) = ?")
            params.append(target_id)
        if self.has_table("metadata"):
            deleted = self.json_field("metadata.payload", "deleted")
            truth = "'true'" if self.postgres else "1"
            conditions.append(
                f"""NOT EXISTS (SELECT 1 FROM metadata WHERE metadata.owner = ?
                AND metadata.kind = 'documents' AND metadata.id = ({document}) AND ({deleted}) = {truth})"""
            )
            params.append(owner)
        pushed = [f"({self.json_field('payload', 'collection')}) IN ({markers})"]
        pushed_values: list[Any] = list(collections)
        if doc_id is not None:
            pushed.append(f"({self.json_field('payload', 'documentId')}) = ?")
            pushed_values.append(doc_id)
        if doc_ids is not None:
            pushed.append(f"({self.json_field('payload', 'documentId')}) IN ({', '.join('?' for _ in doc_ids)})")
            pushed_values.extend(doc_ids)
        action_field = self.json_field("payload", "action")
        if target_id is not None:
            pushed_target = (
                "(payload::jsonb #>> '{value,targetId}')"
                if self.postgres
                else "json_extract(payload, '$.value.targetId')"
            )
            pushed.append(f"(({action_field}) = 'delete' OR ({pushed_target}) = ?)")
            pushed_values.append(target_id)
        cte = filtered_operations_sql(self, collections, extra_where=" AND ".join(pushed), materialize=False)
        query = f"""{cte}
            SELECT latest.payload FROM (
                SELECT payload, ROW_NUMBER() OVER (
                    PARTITION BY {collection}, {entity} ORDER BY {timestamp} DESC, op_id DESC
                ) AS version FROM filtered_ops WHERE ({collection}) IN ({markers})
                AND ({action_field}) IN ('put', 'delete')
            ) AS latest WHERE {' AND '.join(conditions)}
        """
        with self.stream(query, [*filtered_operations_params(self, owner, tuple(pushed_values)), *collections, *params]) as rows:
            operations = [json.loads(row["payload"]) for row in rows]
        stroke_patches = {}
        if "strokes" in collections:
            patch_filters = [
                f"({self.json_field('payload', 'collection')}) = 'strokes'",
                f"({self.json_field('payload', 'action')}) = 'patch'",
            ]
            patch_values: list[Any] = []
            if doc_id is not None:
                patch_filters.append(f"({self.json_field('payload', 'documentId')}) = ?")
                patch_values.append(doc_id)
            if doc_ids is not None:
                patch_filters.append(f"({self.json_field('payload', 'documentId')}) IN ({', '.join('?' for _ in doc_ids)})")
                patch_values.extend(doc_ids)
            patch_cte = filtered_operations_sql(
                self, ("strokes",), extra_where=" AND ".join(patch_filters), materialize=False,
            )
            patch_timestamp = self.json_field("payload", "timestamp")
            if self.postgres:
                patch_timestamp = f"({patch_timestamp})::bigint"
            patch_entity = self.json_field("payload", "entityId")
            patch_query = f"""{patch_cte} SELECT payload FROM (
                SELECT payload, ROW_NUMBER() OVER (
                    PARTITION BY {patch_entity} ORDER BY {patch_timestamp} DESC, op_id DESC
                ) AS version FROM filtered_ops
                WHERE ({self.json_field('payload', 'collection')}) = 'strokes'
                  AND ({self.json_field('payload', 'action')}) = 'patch'
            ) AS latest_patch WHERE version = 1"""
            with self.stream(patch_query, filtered_operations_params(self, owner, tuple(patch_values))) as rows:
                for row in rows:
                    patch = json.loads(row["payload"])
                    stroke_patches[patch["entityId"]] = patch
        layers_by_doc = self._layers_for_operations(owner, operations)
        for operation in operations:
            if not self.visible(operation["documentId"]):
                continue
            name, value = operation["collection"], operation["value"]
            if name == "strokes" and (patch := stroke_patches.get(operation["entityId"])):
                patch_value = patch.get("value")
                if (
                    patch.get("documentId") == operation["documentId"]
                    and patch.get("timestamp", 0) > operation.get("timestamp", 0)
                    and isinstance(patch_value, dict)
                ):
                    value.update(patch_value)
            if not self._live_operation_visible(operation, layers_by_doc):
                continue
            if name == "strokes":
                value = _expand_runtime_stroke(value)
            if name == "strokes" and target_id is not None:
                _prepare_stroke(value)
            entities[name].append((operation["documentId"], operation["timestamp"], value))
        return entities

    @contextmanager
    def stream_owner_operations(self, owner: str, collections: tuple[str, ...]):
        guard = _operation_prefix_guard(self, collections)
        sql = f"SELECT cursor, op_id, payload FROM operations WHERE owner = ? AND {guard}"
        with self.stream(sql, (owner,)) as rows:
            yield rows

    def stream_operations_by_cursors(self, owner: str, cursors: tuple[int, ...]):
        if self.postgres:
            queries = [("SELECT payload FROM operations WHERE owner = ? AND cursor = ANY(?)", (owner, list(cursors)))]
        else:
            queries = []
            for offset in range(0, len(cursors), 500):
                chunk = cursors[offset:offset + 500]
                markers = ", ".join("?" for _ in chunk)
                queries.append((
                    f"SELECT payload FROM operations WHERE owner = ? AND cursor IN ({markers})",
                    (owner, *chunk),
                ))
        for sql, params in queries:
            with self.stream(sql, params) as rows:
                for row in rows:
                    yield row["payload"]

    def latest_entity_operation(self, owner: str, collection: str, entity_id: str) -> dict | None:
        timestamp = self.json_field("payload", "timestamp")
        if self.postgres:
            timestamp = f"({timestamp})::bigint"
        cte = filtered_operations_sql(
            self,
            (collection,),
            extra_where=(
                f"({self.json_field('payload', 'collection')}) = ? AND "
                f"({self.json_field('payload', 'entityId')}) = ?"
            ),
            materialize=False,
        )
        params = (*filtered_operations_params(self, owner, (collection, entity_id)), collection, entity_id)
        row = self.execute(
            f"""{cte} SELECT payload FROM filtered_ops WHERE
                ({self.json_field('payload', 'collection')}) = ?
                AND ({self.json_field('payload', 'entityId')}) = ?
                ORDER BY {timestamp} DESC, op_id DESC LIMIT 1""",
            params,
        ).fetchone()
        operation = json.loads(row["payload"]) if row else None
        if operation and not self.visible(operation["documentId"]):
            raise PermissionDeniedError("Document outside MCP scope")
        return operation

    def list_spatial_link_deletions(self, owner: str, start: int, end: int) -> list[tuple[str, int, str]]:
        if not self.has_table("operations"):
            return []
        collection = self.json_field("payload", "collection")
        action = self.json_field("payload", "action")
        timestamp = self.json_field("payload", "timestamp")
        if self.postgres:
            timestamp = f"({timestamp})::bigint"
        cte = filtered_operations_sql(
            self, ("spatialLinks",), extra_where=f"({collection}) = 'spatialLinks'", materialize=False,
        )
        rows = self.execute(
            f"""{cte} SELECT payload FROM filtered_ops WHERE
                ({collection}) = 'spatialLinks' AND ({action}) = 'delete'
                AND ({timestamp}) BETWEEN ? AND ? ORDER BY cursor""",
            (*filtered_operations_params(self, owner), start, end),
        )
        operations = (json.loads(row["payload"]) for row in rows)
        return [
            (op["documentId"], op["timestamp"], op["entityId"])
            for op in operations
            if self.visible(op["documentId"])
        ]

    def list_workspace_snapshot_ops(self, owner: str, workspace_id: str, limit: int | None = 20) -> list[dict]:
        if not self.has_table("operations"):
            return []
        op_fields = {
            key: self.json_field("payload", key)
            for key in ("action", "collection", "documentId", "entityId", "timestamp")
        }
        fields = ("id", "kind", "label", "summary")
        values = "(payload::jsonb)->'value'" if self.postgres else "json_extract(payload, '$.value')"
        projection = ", ".join(f"({self.json_field('snapshot', key)}) AS {key}" for key in fields)
        workspace_field = self.json_field("snapshot", "workspaceId")
        created_at = self.json_field("snapshot", "createdAt")
        timestamp = op_fields["timestamp"]
        if self.postgres:
            timestamp = f"({timestamp})::bigint"
            created_at = f"({created_at})::bigint"
        cte = filtered_operations_sql(
            self,
            ("workspaceSnapshots",),
            snapshots_only=True,
            extra_where=(
                f"({op_fields['collection']}) = 'workspaceSnapshots' AND "
                f"({op_fields['documentId']}) = ?"
            ),
            materialize=False,
        )
        query = f"""{cte} SELECT {projection}, ({created_at}) AS created_at FROM (
            SELECT {values} AS snapshot, ({op_fields['action']}) AS action, ROW_NUMBER() OVER (
                PARTITION BY ({op_fields['entityId']}) ORDER BY ({timestamp}) DESC, op_id DESC
            ) AS version
            FROM filtered_ops WHERE ({op_fields['collection']}) = 'workspaceSnapshots'
            AND ({op_fields['documentId']}) = ?
        ) AS ranked WHERE version = 1 AND action = 'put' AND ({workspace_field}) = ?
        ORDER BY created_at DESC, id DESC"""
        params: list[Any] = [*filtered_operations_params(self, owner, (workspace_id,)), workspace_id, workspace_id]
        if limit is not None:
            query += " LIMIT ?"
            params.append(limit)
        return [
            {
                "id": row["id"],
                "workspaceId": workspace_id,
                "kind": row["kind"],
                "label": row["label"],
                "createdAt": row["created_at"],
                "summary": json.loads(row["summary"]) if row["summary"] else {},
            }
            for row in self.execute(query, params)
        ]


class _StoreDatabase(Database):
    """Join the tool's transaction so safety copies and operations commit together."""

    def __init__(self, url: str, store: McpStore):
        super().__init__(url)
        self.store = store

    @contextmanager
    def transaction(self, **options):
        if not options.get("write"):
            yield self.store.execute
            return
        self.store.execute("SAVEPOINT mcp_batch")
        try:
            yield self.store.execute
        except BaseException:
            self.store.execute("ROLLBACK TO SAVEPOINT mcp_batch")
            raise
        finally:
            self.store.execute("RELEASE SAVEPOINT mcp_batch")

    def append_operations(self, owner, operations, **options):
        # Bundle jobs run on a background thread and need a long-lived DB pool.
        options["warm_bundles"] = False
        return super().append_operations(owner, operations, **options)


def resolve_actor_scope(store: McpStore, db: Database, actor: UserIdentity, acl: TreeAclService) -> str:
    """Resolve accessible workspaces and documents on the active transaction snapshot."""
    root_id = actor.workspace_id
    owner = actor.user_id
    if root_id:
        acl.assert_can_read(actor, "workspace", root_id, run=store.execute)
        owner = db.workspace_owner(store.execute, root_id, owner)
        store.allowed_workspaces.add(root_id)
    allowed: set[str] = set()
    rows = list(store.list_metadata_rows(owner, "documents"))
    if not root_id:
        # Account-wide reference tokens must include workspaces shared with the
        # caller, whose metadata is stored under the canonical workspace owner.
        for workspace_id in store.list_acl_workspace_ids():
            if not acl.resolve_effective_role(actor.user_id, "workspace", workspace_id, run=store.execute):
                continue
            workspace_owner = db.workspace_owner(store.execute, workspace_id, actor.user_id)
            rows.extend(store.list_metadata_rows(workspace_owner, "documents"))
            allowed.add(workspace_id)
            store.allowed_workspaces.add(workspace_id)
            for node in db.acl_descendants(workspace_id, run=store.execute):
                if node["res_kind"] in ("document", "canvas") and acl.resolve_effective_role(
                    actor.user_id, node["res_kind"], node["res_id"], run=store.execute,
                ):
                    allowed.add(node["res_id"])
    seen_documents: set[str] = set()
    for doc_id, payload in rows:
        if doc_id in seen_documents:
            continue
        seen_documents.add(doc_id)
        parent = payload.get("parentWorkspaceId")
        if root_id and doc_id != root_id and parent != root_id:
            continue
        kind, _, workspace = resolve_target(db, store.execute, {"collection": "documents", "entityId": doc_id})
        if workspace and root_id and workspace != root_id:
            continue
        if acl.resolve_effective_role(actor.user_id, kind, doc_id, run=store.execute):
            allowed.add(doc_id)
    if root_id:
        allowed.add(root_id)
        for node in db.acl_descendants(root_id, run=store.execute):
            kind, resource = node["res_kind"], node["res_id"]
            if kind in ("document", "canvas") and acl.resolve_effective_role(
                actor.user_id, kind, resource, run=store.execute,
            ):
                allowed.add(resource)
    store.allowed_documents = allowed
    return owner


def read_watermark(store: McpStore, owner: str) -> OwnerCacheEntry | None:
    key = store.cache_key
    if key is None or key[1] != owner:
        return None
    if store.owner_state is not None:
        return store.owner_state
    # Observe snapshots in order for this owner. A reader keeps its entry for the
    # transaction even if a newer reader or commit evicts it from the shared cache.
    with _single_flight(key):
        with _CACHE_LOCK:
            generation = _CACHE_GENERATION
        watermark = store.owner_watermark(owner)
        if watermark is None:
            return None
        with _CACHE_LOCK:
            entry = _OWNER_CACHE.get(key)
            if generation != _CACHE_GENERATION:
                entry = OwnerCacheEntry(watermark)
            else:
                if entry is None or entry.watermark != watermark:
                    _evict_owner(key)
                    entry = _OWNER_CACHE[key] = OwnerCacheEntry(watermark)
                _OWNER_CACHE.move_to_end(key)
                while len(_OWNER_CACHE) > _CACHE_MAX_OWNERS:
                    _evict_owner(next(iter(_OWNER_CACHE)))
    if store.stable_snapshot:
        store.owner_state = entry
    return entry


def load_owner_entry(
    store: McpStore,
    owner: str,
    entry: OwnerCacheEntry,
    *,
    cluster_builder: Callable[[list], list],
) -> OwnerCacheEntry:
    with _CACHE_LOCK:
        if entry.loaded:
            return entry
    with _single_flight(store.cache_key):
        with _CACHE_LOCK:
            if entry.loaded:
                return entry

        deleted_docs = store.deleted_document_ids(owner)
        latest = {}
        latest_patches = {}
        link_deletions = []
        with store.stream_owner_operations(owner, OWNER_COLLECTIONS) as rows:
            for row in rows:
                op = json.loads(row["payload"])
                collection = op.get("collection")
                if collection not in OWNER_COLLECTIONS:
                    continue
                action, entity_id, doc_id, timestamp = op["action"], op["entityId"], op["documentId"], op["timestamp"]
                op_id, cursor = row["op_id"], row["cursor"]
                if collection == "spatialLinks" and action == "delete":
                    link_deletions.append((cursor, doc_id, timestamp, entity_id))

                key = (collection, entity_id)
                if action == "patch":
                    previous_patch = latest_patches.get(key)
                    if previous_patch is None or (timestamp, op_id) > previous_patch[:2]:
                        latest_patches[key] = (timestamp, op_id, doc_id, op.get("value"))
                    continue
                previous = latest.get(key)
                if previous is not None and (timestamp, op_id) <= previous[:2]:
                    continue
                value = op["value"] if action == "put" else None
                if action == "put" and collection == "strokes":
                    value = _expand_runtime_stroke(value)
                    _prepare_stroke(value)
                    value["_has_points"] = bool(value.get("points"))
                    for field_name in ("points", "rawPoints", "pressure", "pressures", "tilt", "timestamps"):
                        value.pop(field_name, None)
                latest[key] = (timestamp, op_id, cursor, action, doc_id, value)

        non_strokes: defaultdict[str, list] = defaultdict(list)
        stroke_summaries = []
        stroke_cursors: defaultdict[tuple[str, str], list[int]] = defaultdict(list)
        stroke_patches = {}
        for (collection, entity_id), (timestamp, _, cursor, action, doc_id, value) in latest.items():
            if action != "put" or doc_id in deleted_docs:
                continue
            if collection == "strokes":
                patch = latest_patches.get((collection, entity_id))
                if patch is not None and patch[2] == doc_id and patch[0] > timestamp and isinstance(patch[3], dict):
                    value.update(patch[3])
                    stroke_patches[entity_id] = (patch[0], patch[3])
                    effective_timestamp = patch[0]
                else:
                    effective_timestamp = timestamp
                stroke_summaries.append((doc_id, effective_timestamp, value))
                if target_id := value.get("targetId"):
                    stroke_cursors[(doc_id, target_id)].append(cursor)
            else:
                non_strokes[collection].append((doc_id, timestamp, value))

        link_deletions.sort(key=lambda deletion: deletion[0])
        spatial_link_deletions = [(doc_id, timestamp, entity_id) for _, doc_id, timestamp, entity_id in link_deletions]
        clusters = cluster_builder(stroke_summaries)
        cursors_by_target = {key: tuple(cursors) for key, cursors in stroke_cursors.items()}
        with _CACHE_LOCK:
            entry.spatial_link_deletions = spatial_link_deletions
            entry.clusters = clusters
            entry.stroke_cursors = cursors_by_target
            entry.stroke_patches = stroke_patches
            entry.non_strokes = dict(non_strokes)
            entry.stroke_summaries = stroke_summaries
            entry.loaded = True
        return entry


def read_live_entities(
    store: McpStore,
    owner: str,
    collections: Iterable[str],
    doc_id: str | None = None,
    *,
    doc_ids: Iterable[str] | None = None,
    target_id: str | None = None,
    full_strokes: bool = False,
    cluster_builder: Callable[[list], list],
) -> defaultdict[str, list]:
    collections = tuple(collections)
    ids = None if doc_ids is None else frozenset(doc_ids)
    result: defaultdict[str, list] = defaultdict(list)
    if not collections or ids == frozenset() or not store.has_table("operations"):
        return result
    state = read_watermark(store, owner)
    if (
        state is None
        or full_strokes
        or (target_id is not None and "strokes" in collections)
        or any(name not in OWNER_COLLECTIONS for name in collections)
    ):
        return store.query_live_entities(owner, collections, doc_id, doc_ids=ids, target_id=target_id)
    entry = load_owner_entry(store, owner, state, cluster_builder=cluster_builder)
    for name in collections:
        rows = entry.stroke_summaries if name == "strokes" else entry.non_strokes.get(name, ())
        selected = [
            (doc, timestamp, deepcopy(value))
            for doc, timestamp, value in rows
            if (doc_id is None or doc == doc_id)
            and (ids is None or doc in ids)
            and (target_id is None or value.get("targetId") == target_id)
            and (store.actor is None or is_entity_visible(value, store.actor.user_id))
        ]
        if selected:
            result[name] = selected
    return result


def read_render_strokes(
    store: McpStore,
    owner: str,
    doc_id: str,
    target_id: str,
    *,
    cluster_builder: Callable[[list], list],
    target_max_bytes: int | None = None,
) -> list:
    max_bytes = _TARGET_MAX_BYTES if target_max_bytes is None else target_max_bytes
    state = read_watermark(store, owner)
    if state is None:
        return read_live_entities(
            store, owner, ("strokes",), doc_id, target_id=target_id, cluster_builder=cluster_builder,
        )["strokes"]
    entry = load_owner_entry(store, owner, state, cluster_builder=cluster_builder)
    cursors = entry.stroke_cursors.get((doc_id, target_id), ())
    if not cursors:
        return []
    key = (store.cache_key, doc_id, target_id)
    with _single_flight(("target", *key)):
        with _CACHE_LOCK:
            cached = _TARGET_CACHE.get(key)
            if cached is not None and _OWNER_CACHE.get(store.cache_key) is entry:
                if cached.watermark == entry.watermark:
                    _TARGET_CACHE.move_to_end(key)
                    return list(cached.rows)
                del _TARGET_CACHE[key]
        strokes = []
        weight = 0
        for payload in store.stream_operations_by_cursors(owner, cursors):
            weight += len(payload)
            op = json.loads(payload)
            value = _expand_runtime_stroke(op["value"])
            if patch := entry.stroke_patches.get(op["entityId"]):
                if patch[0] > op["timestamp"]:
                    value.update(patch[1])
            strokes.append((op["documentId"], op["timestamp"], _prepare_stroke(value)))
        with _CACHE_LOCK:
            if _OWNER_CACHE.get(store.cache_key) is entry and weight <= max_bytes:
                _TARGET_CACHE[key] = TargetCacheEntry(entry.watermark, strokes, weight)
                total = sum(item.weight for item in _TARGET_CACHE.values())
                while len(_TARGET_CACHE) > _TARGET_MAX_COUNT or total > max_bytes:
                    _, evicted = _TARGET_CACHE.popitem(last=False)
                    total -= evicted.weight
        return list(strokes)


def read_spatial_link_deletions(
    store: McpStore,
    owner: str,
    start: int,
    end: int,
    *,
    cluster_builder: Callable[[list], list],
) -> list[tuple[str, int, str]]:
    if (state := read_watermark(store, owner)) is not None:
        entry = load_owner_entry(store, owner, state, cluster_builder=cluster_builder)
        return [
            (doc_id, timestamp, entity_id)
            for doc_id, timestamp, entity_id in entry.spatial_link_deletions
            if start <= timestamp <= end
        ]
    return store.list_spatial_link_deletions(owner, start, end)


@contextmanager
def open_mcp_store(
    url: str,
    *,
    default_blob_dir: Path,
    write: bool = False,
    actor: UserIdentity | None = None,
    owner: str = "local",
    acl_service: TreeAclService | None = None,
    share_room_hub: Any = None,
):
    """Open a transactional MCP repository handle backed by server.app.db.Database."""
    if not owner:
        raise ValueError("INKOS_MCP_OWNER must be a sync account ID")
    if actor and write and not actor.scopes.intersection({"write", "admin", "write_any_layer", "layout_human_layers"}):
        raise PermissionDeniedError("Missing MCP scope")
    if actor and not write and not actor.scopes.intersection({"read", "admin", "layout_human_layers"}):
        raise PermissionDeniedError("Missing MCP scope")

    postgres = url.startswith(("postgresql://", "postgres://"))
    db_identity: Any = None
    if postgres:
        db_identity = "postgres:" + sha256(url.encode()).hexdigest()
        blob_dir = default_blob_dir
    else:
        if not url.startswith("sqlite:///"):
            raise ValueError("DATABASE_URL must use sqlite:/// or postgresql://")
        path = url.removeprefix("sqlite:///")
        if not path or path == ":memory:":
            raise ValueError("InkOS MCP requires a file-backed SQLite database")
        resolved = Path(path).resolve()
        if write:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        if resolved.is_file():
            stat = resolved.stat()
            db_identity = ("sqlite", os.path.normcase(str(resolved)), stat.st_dev, stat.st_ino)
        blob_dir = Path(path).parent / "blobs"

    db_handle = Database(
        url,
        statement_timeout_ms=statement_timeout_ms() if postgres else None,
        read_only=not write,
    )
    connection = db_handle.open_connection(read_only=not write)
    cache_key = (db_identity, owner) if db_identity is not None else None
    store = McpStore(
        connection,
        postgres=postgres,
        blob_dir=blob_dir,
        cache_key=None if write or actor else cache_key,
        stable_snapshot=not write,
    )
    store.db_identity = db_identity
    try:
        if write and not store.has_table("mcp_sessions"):
            connection.commit()
            with closing(Database(url)) as schema:
                schema.initialize()
        if not postgres:
            store.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        elif not write:
            store.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        if write and postgres:
            store.execute("SELECT cursor FROM sync_sequence WHERE id = 1 FOR UPDATE")
        if actor or write:
            bound = _StoreDatabase(url, store)
            acl = acl_service or TreeAclService(bound, allow_unregistered=True)
            if actor:
                owner = resolve_actor_scope(store, bound, actor, acl)
            # Legacy local tools support transcription and user-selected layers.
            store.actor = actor or UserIdentity(owner, scope="read,write,write_any_layer", via="mcp")
            store.sync_service = SyncService(bound, acl, share_room_hub)
        elif cache_key is not None:
            read_watermark(store, owner)
        yield store, owner
        connection.commit()
    except BaseException:
        connection.rollback()
        raise
    finally:
        connection.close()
        db_handle.close()
    if write and cache_key is not None:
        invalidate_store_cache(cache_key)
    for operations, cursors in store.pending_publications:
        store.sync_service.publish(operations, cursors, owner=owner)
