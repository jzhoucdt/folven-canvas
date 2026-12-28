"""MCP domain helpers backed by server.app.services.mcp_repository."""

from bisect import bisect_left
from collections import Counter, defaultdict
from collections.abc import Iterable
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from hashlib import sha256
import json
from math import hypot
import os
from pathlib import Path
import re
from uuid import uuid4

from server.app.services.acl_service import PermissionDeniedError, UserIdentity
from server.app.services.mcp_repository import (
    McpStore as StoreConnection,
    NON_STROKE_COLLECTIONS,
    OWNER_COLLECTIONS,
    SNAPSHOT_COLLECTIONS,
    _FLIGHT_LOCKS,
    _OWNER_CACHE,
    _TARGET_CACHE,
    _TARGET_MAX_BYTES,
    clear_store_cache,
    filtered_operations_sql as _filtered_operations_sql,
    load_owner_entry,
    millis,
    open_mcp_store,
    read_live_entities,
    read_render_strokes,
    read_spatial_link_deletions,
    read_watermark,
    statement_timeout_ms,
)
from server.app.services.sync_service import resolve_target
from server.app.stroke_codec import compact_points_bounds
from server.app.transcription import stroke_fingerprint


request_actor: ContextVar[UserIdentity | None] = ContextVar("mcp_actor", default=None)
request_hub = ContextVar("mcp_room_hub", default=None)
DEFAULT_DB = Path(__file__).resolve().parents[1] / "server" / ".data" / "inkos.sqlite3"


def database_url():
    path = os.environ.get("INKOS_MCP_DB_PATH")
    return f"sqlite:///{path}" if path else os.environ.get("DATABASE_URL") or f"sqlite:///{DEFAULT_DB}"


_statement_timeout_ms = statement_timeout_ms


PAGE_TARGETS = frozenset({"pdf-page", "docx-page", "pdf-scratch-page"})
CONTENT_COLLECTIONS = ("strokes", "notes", "clips", "images")
DEFAULT_CANVAS_PAPER = {"pattern": "dot-ruled", "tone": "kokuyo", "spacing": 28, "opacity": 0.85}


__all__ = [
    "BOX_KEYS",
    "CONTENT_COLLECTIONS",
    "DEFAULT_CANVAS_PAPER",
    "DEFAULT_DB",
    "NON_STROKE_COLLECTIONS",
    "OWNER_COLLECTIONS",
    "PAGE_TARGETS",
    "SNAPSHOT_COLLECTIONS",
    "Cluster",
    "StoreConnection",
    "Target",
    "Workspace",
    "_FLIGHT_LOCKS",
    "_OWNER_CACHE",
    "_TARGET_CACHE",
    "_TARGET_MAX_BYTES",
    "_components",
    "_document_records",
    "_document_resource",
    "_filtered_operations_sql",
    "_resource_doc_id",
    "_statement_timeout_ms",
    "append_operations",
    "append_strokes",
    "as_bbox",
    "blob_available",
    "cached_clusters",
    "clear_store_cache",
    "cluster_components",
    "clusters_for",
    "create_pre_write_snapshot",
    "create_workspace_snapshot",
    "database",
    "database_url",
    "document_id_for_target",
    "document_records",
    "document_resource",
    "entity_timestamp",
    "estimate_scale",
    "find_cluster",
    "is_structural",
    "latest_entity_operation",
    "list_snapshots",
    "list_workspace_snapshots",
    "list_workspaces",
    "live_entities",
    "make_operation",
    "millis",
    "normalize_ink_color",
    "paper_for_target",
    "parse_target",
    "parse_target_page",
    "pdf_source_for_target",
    "read_blob",
    "read_blob_file",
    "read_session_state",
    "render_strokes",
    "request_actor",
    "request_hub",
    "resolve_blob_path",
    "resolve_workspace",
    "resource_doc_id",
    "save_transcription",
    "spatial_link_deletions",
    "statement_timeout_ms",
    "target_category",
    "union_boxes",
    "virtual_page",
    "workspace_entities",
    "workspace_for_target",
]


@dataclass(frozen=True)
class Target:
    kind: str
    doc_id: str
    page: int | None = None


def parse_target(target_id: str) -> Target:
    prefix, _, suffix = target_id.partition(":") if isinstance(target_id, str) else ("", "", "")
    if prefix in PAGE_TARGETS:
        doc_id, _, page = suffix.rpartition(":")
        if doc_id and re.fullmatch(r"[0-9]{1,16}", page) and 0 < int(page) <= 2**53 - 1:
            return Target(prefix, doc_id, int(page))
    elif prefix in {"board", "pdf-scratch-doc", "doc"} and suffix:
        return Target(prefix, suffix)
    elif prefix == "workspace-canvas":
        workspace_id, _, canvas_id = suffix.partition(":")
        if workspace_id and canvas_id:
            return Target(prefix, workspace_id)
    raise ValueError("Invalid InkOS target ID")


def document_id_for_target(target_id: str) -> str:
    return parse_target(target_id).doc_id


def parse_target_page(target_id: str) -> int | None:
    try:
        return parse_target(target_id).page
    except ValueError:
        return None


def _object_rows(value: object) -> list[dict]:
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def virtual_page(document: dict, page: int | None) -> dict | None:
    return next((row for row in _object_rows(document.get("virtualPages")) if page is not None and row.get("id") == page), None)


def target_category(target_id: str, document: dict | None = None) -> str:
    target = parse_target(target_id)
    if target.kind == "pdf-scratch-page":
        return "page_scratch_notes"
    if target.kind in {"workspace-canvas", "pdf-scratch-doc"}:
        return "workspace_canvases"
    if target.kind == "board" or (target.kind == "pdf-page" and virtual_page(document or {}, target.page)):
        return "virtual_note_pages_boards"
    return "page_annotations"


@contextmanager
def database(*, write=False, actor=None, acl_service=None, share_room_hub=None):
    url = database_url()
    actor = actor or request_actor.get()
    owner = actor.user_id if actor else os.environ.get("INKOS_MCP_OWNER", "local").strip()
    with open_mcp_store(
        url,
        default_blob_dir=DEFAULT_DB.parent / "blobs",
        write=write,
        actor=actor,
        owner=owner,
        acl_service=acl_service,
        share_room_hub=share_room_hub or request_hub.get(),
    ) as (store, resolved_owner):
        yield store, resolved_owner


def _prepare_stroke(stroke):
    if not all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS):
        points = stroke.get("points")
        if points:
            stroke["bbox"] = as_bbox((
                min(point["x"] for point in points), min(point["y"] for point in points),
                max(point["x"] for point in points), max(point["y"] for point in points),
            ))
        elif stroke.get("compactPoints") is not None:
            stroke["bbox"] = as_bbox(compact_points_bounds(stroke["compactPoints"]))
    return stroke


def _entity_heads_current(store):
    return store.entity_heads_current()


def live_entities(store, owner, collections, doc_id=None, *, doc_ids: Iterable[str] | None = None,
                  target_id: str | None = None, full_strokes=False):
    return read_live_entities(
        store,
        owner,
        collections,
        doc_id,
        doc_ids=doc_ids,
        target_id=target_id,
        full_strokes=full_strokes,
        cluster_builder=clusters_for,
    )


def cached_clusters(store, owner, *, doc_id=None, doc_ids=None, target_id=None):
    if store.actor is None:
        if not store.has_table("operations"):
            return []
        state = read_watermark(store, owner)
        if state is not None:
            clusters = load_owner_entry(store, owner, state, cluster_builder=clusters_for).clusters
            if doc_id is not None:
                clusters = [c for c in clusters if c.doc_id == doc_id]
            elif doc_ids is not None:
                allowed = set(doc_ids)
                clusters = [c for c in clusters if c.doc_id in allowed]
            if target_id is not None:
                clusters = [c for c in clusters if c.target_id == target_id]
            return clusters
    # Clusters encode geometry and counts. Build them from the actor-filtered
    # entity view so the owner-wide acceleration cache cannot cross privacy scopes.
    # Push down doc/target scope so rendering a single page does not load every
    # stroke across all workspaces into memory.
    rows = live_entities(store, owner, ("strokes",), doc_id, doc_ids=doc_ids, target_id=target_id)["strokes"]
    for _, _, stroke in rows:
        _prepare_stroke(stroke)
    return clusters_for(rows)


def render_strokes(store, owner, doc_id, target_id):
    return read_render_strokes(
        store, owner, doc_id, target_id, cluster_builder=clusters_for, target_max_bytes=_TARGET_MAX_BYTES,
    )


def latest_entity_operation(store, owner, collection, entity_id):
    return store.latest_entity_operation(owner, collection, entity_id)


def _workspace_config(document: dict) -> dict:
    for key in ("workspace", "studyWorkspace"):
        config = document.get(key)
        if isinstance(config, dict) and config:
            return config
    return {}


def resource_doc_id(resource: dict) -> str | None:
    if target_id := resource.get("targetId"):
        try:
            target = parse_target(target_id)
        except ValueError:
            pass
        else:
            if target.kind != "workspace-canvas":
                return target.doc_id
    doc_id = resource.get("docId") or (resource.get("id") if resource.get("kind") in ("pdf", "docx") else None)
    return doc_id if isinstance(doc_id, str) else None


def document_resource(document: dict) -> dict:
    doc_id = document["id"]
    kind = document.get("kind") or "board"
    resource = {"id": doc_id, "kind": kind, "sourceType": kind, "label": document.get("title") or doc_id,
                "createdAt": document.get("createdAt", 0)}
    if kind == "board":
        resource.update(kind="canvas", sourceType="canvas", targetId=f"board:{doc_id}")
    else:
        resource["docId"] = doc_id
    return resource


def document_records(store: StoreConnection, owner: str) -> dict[str, dict]:
    documents = {}
    for doc_id, timestamp, value in live_entities(store, owner, ("documents",))["documents"]:
        if not isinstance(value, dict):
            continue
        updated_at = value.get("updatedAt")
        documents[doc_id] = {**value, "id": doc_id, "updatedAt": max(timestamp, updated_at if type(updated_at) is int else 0)}
    for doc_id, record in store.list_metadata_rows(owner, "documents"):
        if not store.visible(doc_id):
            continue
        if not isinstance(record, dict):
            continue
        if record.get("deleted"):
            documents.pop(doc_id, None)
        else:
            updated_at = record.get("updatedAt")
            documents.setdefault(doc_id, {**record, "id": doc_id, "updatedAt": updated_at if type(updated_at) is int else 0})
    return documents


_resource_doc_id = resource_doc_id
_document_resource = document_resource
_document_records = document_records


def _workspace_ids(documents: dict[str, dict]) -> dict[str, str]:
    owners = {}
    for root in documents.values():
        if not root.get("parentWorkspaceId") and root.get("trashedAt") is None:
            for resource in _object_rows(_workspace_config(root).get("resources")):
                if (doc_id := _resource_doc_id(resource)) and doc_id != root["id"]:
                    owners.setdefault(doc_id, root["id"])
    for doc in documents.values():
        parent = doc.get("parentWorkspaceId")
        if isinstance(parent, str) and parent in documents and parent != doc["id"]:
            owners[doc["id"]] = parent
    return owners


@dataclass(frozen=True)
class Workspace:
    id: str
    root: dict
    documents: dict[str, dict]
    doc_ids: frozenset[str]
    config: dict

    @property
    def resources(self) -> list[dict]:
        return self.config["resources"]

    @property
    def is_study(self) -> bool:
        return bool(_workspace_config(self.root)) or len(self.doc_ids) > 1

    def resource_for_target(self, target_id: str) -> dict | None:
        return next((resource for resource in self.resources if resource.get("targetId") == target_id), None)


def _make_workspace(root_id: str, documents: dict[str, dict], owners: dict[str, str]) -> Workspace:
    root = documents.get(root_id, {"id": root_id})
    doc_ids = frozenset({root_id, *(child for child, owner in owners.items()
                                   if owner == root_id and documents.get(child, {}).get("trashedAt") is None)})
    members = {doc_id: documents[doc_id] for doc_id in sorted(doc_ids) if doc_id in documents}
    stored = _workspace_config(root)
    resources = {row["id"]: row for row in _object_rows(stored.get("resources"))
                 if isinstance(row.get("id"), str) and (not _resource_doc_id(row) or _resource_doc_id(row) in doc_ids)}
    for resource_id, row in resources.items():
        if row.get("kind") in {"pdf", "docx"} and (doc_id := _resource_doc_id(row)):
            resources[resource_id] = {**row, "docId": doc_id}
    if not stored or not resources:
        resources[root_id] = _document_resource(root)
    panes = [{"paneId": "p0", "resourceId": next(iter(resources))}]
    layout = "single"
    if not stored and root.get("kind") in ("pdf", "docx"):
        canvas_id, companion_id = f"canvas:{root_id}", f"companion:{root_id}"
        resources[canvas_id] = {"id": canvas_id, "kind": "canvas", "targetId": f"pdf-scratch-doc:{root_id}",
                                "label": "Workspace canvas", "sourceType": "canvas", "createdAt": root.get("createdAt", 0)}
        resources[companion_id] = {"id": companion_id, "kind": "companion", "label": "Page notes",
                                   "sourceType": "companion", "createdAt": root.get("createdAt", 0)}
        panes.append({"paneId": "p1", "resourceId": companion_id, "companionMode": "page",
                      "activeCanvasResourceId": canvas_id, "pinnedPage": None})
        reading = root.get("readingState")
        if isinstance(reading, dict) and reading.get("scratchpadOpen"):
            layout = "split-2"
    represented = {_resource_doc_id(resource) for resource in resources.values()}
    for doc_id, document in members.items():
        if doc_id != root_id and doc_id not in represented:
            resources.setdefault(doc_id, _document_resource(document))
    stored_layout = stored.get("layout")
    config = {"focusedPaneId": "p0", "focusedDocId": root_id if root.get("kind") in ("pdf", "docx") else None,
              **stored, "layout": stored_layout if stored_layout in ("single", "split-2", "split-3-t", "split-3-col") else layout,
              "panes": _object_rows(stored.get("panes")) or panes, "resources": list(resources.values()),
              "groups": _object_rows(stored.get("groups"))}
    return Workspace(root_id, root, members, doc_ids, config)


def list_workspaces(store: StoreConnection, owner: str) -> list[Workspace]:
    if store.actor:
        caller = store.actor.user_id
        accessible = {}

        # Legacy personal workspaces predate ACL nodes. The database owner is
        # the caller for account-wide sessions and the canonical owner for a
        # workspace-scoped token, so only expose this branch to the account
        # owner whose records were loaded.
        if owner == caller:
            documents = _document_records(store, caller)
            owners = _workspace_ids(documents)
            roots = [doc for doc in documents.values()
                     if doc["id"] not in owners and doc.get("trashedAt") is None]
            for root in roots:
                accessible[root["id"]] = _make_workspace(root["id"], documents, owners)

        acl = store.sync_service.acl
        for workspace_id in store.list_acl_workspace_ids():
            if not acl.resolve_effective_role(caller, "workspace", workspace_id, run=store.execute):
                continue
            workspace_owner = store.sync_service.db.workspace_owner(store.execute, workspace_id, owner)
            documents = document_records(store, workspace_owner)
            root = documents.get(workspace_id)
            if root and root.get("trashedAt") is None:
                accessible[workspace_id] = _make_workspace(workspace_id, documents, _workspace_ids(documents))

        result = list(accessible.values())
        result.sort(key=lambda item: (item.root.get("updatedAt") or 0, item.id), reverse=True)
        return result
    documents = _document_records(store, owner)
    owners = _workspace_ids(documents)
    roots = [doc for doc in documents.values() if doc["id"] not in owners and doc.get("trashedAt") is None]
    roots.sort(key=lambda doc: (doc.get("updatedAt") or 0, doc["id"]), reverse=True)
    return [_make_workspace(doc["id"], documents, owners) for doc in roots]


def resolve_workspace(store: StoreConnection, owner: str, *, workspace_id: str | None = None,
                      doc_id: str | None = None, allow_orphan: bool = False) -> Workspace:
    requested = workspace_id or doc_id
    if not isinstance(requested, str) or not requested or (doc_id is not None and not isinstance(doc_id, str)):
        raise ValueError("A workspace_id or doc_id is required")
    if not store.visible(requested) or (doc_id and not store.visible(doc_id)):
        raise PermissionDeniedError("Document outside MCP scope")
    documents = _document_records(store, owner)
    if store.actor and requested not in documents:
        # Shared workspace metadata and pre-share personal operations belong
        # to the workspace owner. Resolve that owner only after the request
        # has passed the actor visibility restriction and ACL check.
        kind, _, target_workspace = resolve_target(
            store.sync_service.db, store.execute, {"collection": "documents", "entityId": requested})
        if target_workspace and store.sync_service.acl.resolve_effective_role(
                store.actor.user_id, kind, requested, run=store.execute):
            workspace_owner = store.sync_service.db.workspace_owner(store.execute, target_workspace, owner)
            if workspace_owner != owner:
                documents = _document_records(store, workspace_owner)
    owners = _workspace_ids(documents)
    root_id = owners.get(requested, requested)
    root = documents.get(root_id)
    if (root is None and not allow_orphan) or (root is not None and root.get("trashedAt") is not None):
        raise ValueError(f"Unknown {'workspace' if workspace_id else 'document'}: {requested}")
    workspace = _make_workspace(root_id, documents, owners)
    if requested not in workspace.doc_ids or (doc_id is not None and doc_id not in workspace.doc_ids):
        raise ValueError("The document does not belong to the requested workspace")
    return workspace


def workspace_for_target(store: StoreConnection, owner: str, target_id: str, *,
                         workspace_id: str | None = None, doc_id: str | None = None) -> Workspace:
    target = parse_target(target_id)
    workspace = resolve_workspace(store, owner, workspace_id=workspace_id, doc_id=doc_id or target.doc_id,
                                  allow_orphan=workspace_id is None)
    if target.doc_id not in workspace.doc_ids or (target.kind == "workspace-canvas" and target.doc_id != workspace.id):
        raise ValueError("The target does not belong to the requested workspace or document")
    return workspace


def workspace_entities(store: StoreConnection, owner: str, workspace: Workspace, collections: Iterable[str], **filters):
    return live_entities(store, owner, collections, doc_ids=workspace.doc_ids, **filters)


def read_session_state(store: StoreConnection, owner: str) -> dict | None:
    if store.actor and store.actor.workspace_id:
        # Account-wide focus state can include private tabs and navigation history.
        return None
    state = store.get_account_session_state(owner)
    if state is not None:
        return state
    if not store.has_table("operations"):
        return None
    candidates = (latest_entity_operation(store, owner, collection, "__session_state__")
                  for collection in ("sessionState", "workspaces"))
    operation = max((row for row in candidates if row), key=lambda row: (row["timestamp"], row["opId"]), default={})
    value = operation.get("value")
    return value if operation.get("action") == "put" and isinstance(value, dict) else None


def spatial_link_deletions(store: StoreConnection, owner: str, start: int, end: int) -> list[tuple[str, int, str]]:
    return read_spatial_link_deletions(store, owner, start, end, cluster_builder=clusters_for)


def paper_for_target(workspace: Workspace, target_id: str) -> dict | None:
    target = parse_target(target_id)
    document = workspace.documents.get(target.doc_id, workspace.root)
    resource = workspace.resource_for_target(target_id) or {}
    paper = resource.get("paperOverride")
    if isinstance(paper, dict):
        return paper
    if target.kind == "pdf-page" and (page := virtual_page(document, target.page)):
        paper = page.get("paperConfig")
        return paper if isinstance(paper, dict) else {
            "pattern": page.get("paper") or "blank", "tone": "kokuyo", "spacing": 28, "opacity": 0.85,
        }
    if target.kind in {"pdf-scratch-page", "pdf-scratch-doc"}:
        for owner in (document, workspace.root):
            paper = owner.get("scratchpadPaperOverride")
            if isinstance(paper, dict):
                return paper
    paper = next((paper for key in ("paperOverride", "paper") if isinstance(paper := document.get(key), dict)), None)
    if paper is None and target.kind in {"board", "workspace-canvas", "pdf-scratch-page", "pdf-scratch-doc"}:
        return DEFAULT_CANVAS_PAPER.copy()
    return paper


def _valid_blob_hash(digest: str | None) -> bool:
    return isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest) is not None


def resolve_blob_path(sha256: str | None, *, blob_dir: Path | None = None) -> Path | None:
    """Return the local file for a content hash without reading its contents."""
    if not _valid_blob_hash(sha256):
        return None
    if configured_dir := os.environ.get("INKOS_BLOB_DIR"):
        blob_dir = Path(configured_dir)
    if blob_dir is None:
        return None
    path = blob_dir / sha256
    try:
        return path if path.is_file() else None
    except OSError:
        return None


def _owns_blob(store: StoreConnection, owner: str, digest: str | None) -> bool:
    return store.owns_blob(owner, digest)


def read_blob_file(store: StoreConnection, owner: str, sha256: str | None) -> Path | None:
    return resolve_blob_path(sha256, blob_dir=store.blob_dir) if _owns_blob(store, owner, sha256) else None


def blob_available(store: StoreConnection, owner: str, sha256: str | None) -> bool:
    return _owns_blob(store, owner, sha256) and (
        resolve_blob_path(sha256, blob_dir=store.blob_dir) is not None
        or store.get_blob_contents(sha256, include_contents=False) is not None
    )


def read_blob(store: StoreConnection, owner: str, sha256: str | None) -> bytes | None:
    if not _owns_blob(store, owner, sha256):
        return None
    if path := resolve_blob_path(sha256, blob_dir=store.blob_dir):
        try:
            return path.read_bytes()
        except OSError:
            pass
    contents = store.get_blob_contents(sha256, include_contents=True)
    if contents is not None:
        return contents

    location = store.get_registered_blob(sha256)
    if location is None:
        return None
    backend = location["storage_backend"] or "local"
    key = location["storage_key"]
    if not key:
        from server.app.storage.base import blob_key
        key = blob_key(sha256)
    try:
        if backend == "local":
            from server.app.storage.local_disk import LocalDiskStorage
            if store.blob_dir is None:
                return None
            return LocalDiskStorage(store.blob_dir).get_bytes(key)
        if store.media_storage is None:
            from server.app.storage import create_storage
            store.media_storage = create_storage(store.blob_dir)
        media = store.media_storage
        if hasattr(media, "for_backend"):
            media = media.for_backend(backend)
        return media.get_bytes(key)
    except (OSError, RuntimeError, ValueError):
        return None


def pdf_source_for_target(store: StoreConnection, owner: str, workspace: Workspace,
                          target_id: str) -> Path | bytes | None:
    target = parse_target(target_id)
    if target.kind != "pdf-page":
        return None
    document = workspace.documents.get(target.doc_id, {})
    if virtual_page(document, target.page):
        return None
    resource = next((row for row in workspace.resources if row.get("kind") == "pdf" and _resource_doc_id(row) == target.doc_id), {})
    digest = document.get("sourceSha256") or document.get("blobHash") or resource.get("blobHash")
    return read_blob_file(store, owner, digest) or read_blob(store, owner, digest)


def make_operation(doc_id, collection, entity_id, timestamp, value=None):
    operation = {"opId": f"{timestamp:016d}-{uuid4()}", "documentId": doc_id, "collection": collection,
                 "entityId": entity_id, "action": "delete" if value is None else "put", "timestamp": timestamp}
    if value is not None:
        operation["value"] = value
    return operation


def append_operations(store, owner, operations):
    if not operations:
        return []
    if store.sync_service is None:
        raise PermissionDeniedError("MCP operations require a write transaction")
    for op in operations:
        if op["collection"] not in {*CONTENT_COLLECTIONS, "documents", "folders", "spatialLinks", "workspaceSnapshots",
                                    "docRefs", "pageFrames", "toolPresets", "workspaces"}:
            raise ValueError("Invalid InkOS sync collection")
        if op["action"] not in {"put", "delete", "patch"}:
            raise ValueError("Invalid InkOS sync action")
    return store.sync_service.apply_batch(operations, store.actor, publish=False,
                                          pending_publications=store.pending_publications)


def append_strokes(store, owner, doc_id, strokes, timestamp):
    append_operations(store, owner, [make_operation(doc_id, "strokes", stroke["id"], timestamp, stroke)
                                     for stroke in strokes])


def create_pre_write_snapshot(store, owner, doc_id, *, tool, summary=""):
    rows = live_entities(store, owner, SNAPSHOT_COLLECTIONS, doc_id)
    state = {key: [value for _, _, value in rows[key]] for key in SNAPSHOT_COLLECTIONS}
    last = store.latest_snapshot_timestamp(owner, doc_id)
    timestamp, snapshot_id = max(millis(), (last or 0) + 1), str(uuid4())
    state["metadata"] = {"auto": True, "reason": "pre-ai-write", "tool": tool, "summary": summary,
                         "capturedAt": timestamp}
    store.sync_service.safety_snapshot(store.execute, store.actor, doc_id, snapshot_id, state)
    return {"id": snapshot_id, "createdAt": timestamp, "state": state}


def list_snapshots(store, owner, doc_id, limit=20):
    return store.stream_document_snapshots(owner, doc_id, limit)


def list_workspace_snapshots(store: StoreConnection, owner: str, workspace: Workspace,
                             limit: int | None = 20) -> list[dict]:
    return store.list_workspace_snapshot_ops(owner, workspace.id, limit)


def create_workspace_snapshot(store: StoreConnection, owner: str, workspace: Workspace, *,
                              tool: str, summary: str = "", manual_label: str | None = None,
                              layout_batch_id: str | None = None, persist: bool = True) -> dict:
    collections = ("strokes", "notes", "clips", "images", "docRefs", "pageFrames")
    rows = workspace_entities(store, owner, workspace, (*collections, "spatialLinks"), full_strokes=True)
    # The client restores only these root settings and the complete child document records.
    root_fields = ("id", "workspace", "paperOverride", "scratchpadPaperOverride", "virtualPages", "toolWheel", "title")
    root_doc = {key: workspace.root[key] for key in root_fields if key in workspace.root}
    if "workspace" not in root_doc and _workspace_config(workspace.root):
        root_doc["workspace"] = _workspace_config(workspace.root)
    payload = {"rootDoc": root_doc, "childDocs": [doc for doc_id, doc in workspace.documents.items() if doc_id != workspace.id],
               "spatialLinks": [row for _, _, row in rows["spatialLinks"] if row.get("workspaceId") == workspace.id]}
    previous = next(iter(list_workspace_snapshots(store, owner, workspace, 1)), {})
    reference = previous.get("summary") or {}
    stats = {}
    for collection in collections:
        grouped = defaultdict(list)
        for _, _, value in rows[collection]:
            if target_id := value.get("targetId"):
                grouped[target_id].append(value)
        payload[f"{collection}ByTarget"] = dict(grouped)
        if collection != "images":
            key = f"total{collection.title()}"
            stats[key] = sum(len(group) for group in grouped.values())
            stats[f"{collection}Delta"] = stats[key] - reference.get(key, 0)
    stats["totalLinks"] = len(payload["spatialLinks"])
    stats["linksDelta"] = stats["totalLinks"] - reference.get("totalLinks", 0)
    timestamp = max(millis(), previous.get("createdAt", 0) + 1)
    label = f"Before {tool}" + (f" ({summary})" if summary else "")
    snapshot = {"id": str(uuid4()), "workspaceId": workspace.id,
                "kind": "manual" if manual_label is not None else "safety",
                "label": manual_label if manual_label is not None else label,
                "createdAt": timestamp, "summary": stats, "payload": payload}
    operation = make_operation(workspace.id, "workspaceSnapshots", snapshot["id"], timestamp, snapshot)
    if not persist:
        return snapshot
    if layout_batch_id:
        operation["batchId"] = f"b_layout_snapshot_{layout_batch_id.removeprefix('b_layout_')}"
        store.sync_service.apply_batch([operation], store.actor, publish=False,
                                       pending_publications=store.pending_publications, layout_operation=True)
    else:
        append_operations(store, owner, [operation])
    return snapshot


def entity_timestamp(operation_timestamp, value):
    return max(operation_timestamp, value.get("createdAt") or 0, value.get("updatedAt") or 0)


BOX_KEYS = ("minX", "minY", "maxX", "maxY")


def as_bbox(box):
    return dict(zip(BOX_KEYS, box))


def union_boxes(boxes):
    return (min(box[0] for box in boxes), min(box[1] for box in boxes),
            max(box[2] for box in boxes), max(box[3] for box in boxes))


@dataclass
class Cluster:
    doc_id: str
    target_id: str
    cluster_id: str
    bbox: tuple
    strokes: list
    updated_at: int

    def summary(self):
        return {"cluster_id": self.cluster_id, "bbox": as_bbox(self.bbox),
                "strokeCount": len(self.strokes), "updatedAt": self.updated_at}

    def source_hash(self):
        geometry = [[stroke.get(key) for key in ("id", "points", "brush", "snappedShape", "pressureGamma")]
                    for stroke in self.strokes]
        return sha256(json.dumps(geometry, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def transcription(self):
        expected_members = None
        expected_fingerprint = None
        last_edit = max(stroke.get("updatedAt", 0) for stroke in self.strokes)
        candidates = []
        for stroke in self.strokes:
            value = stroke.get("transcription")
            if not (isinstance(value, dict) and value.get("clusterId") == self.cluster_id
                    and isinstance(value.get("text"), str) and isinstance(value.get("updatedAt"), int)
                    and value["updatedAt"] >= last_edit
                    and value.get("source") in {"local-ocr", "cloud-vlm"}):
                continue
            members = value.get("strokeIds")
            if isinstance(members, list):
                if expected_members is None:
                    expected_members = sorted(stroke["id"] for stroke in self.strokes)
                matches = all(isinstance(member, str) for member in members) and sorted(members) == expected_members
            else:
                if expected_fingerprint is None:
                    expected_fingerprint = stroke_fingerprint(stroke["id"] for stroke in self.strokes)
                matches = (value.get("strokeCount"), value.get("strokeHash")) == expected_fingerprint
            if matches:
                candidates.append(value)
        return max(candidates, key=lambda value: (value["source"] == "cloud-vlm", value["updatedAt"]), default=None)


def normalize_ink_color(value):
    """Normalize CSS hex/rgb ink colors to the six visual clustering groups."""
    if not isinstance(value, str):
        return "dark"
    color = value.strip().lower()
    match = re.fullmatch(r"#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})", color)
    if match:
        raw = match.group(1)
        rgb = [int(ch * 2, 16) for ch in raw] if len(raw) == 3 else [int(raw[i:i + 2], 16) for i in (0, 2, 4)]
    else:
        match = re.fullmatch(r"rgba?\(\s*([^/)]+)(?:/[^)]+)?\)", color)
        if not match:
            return "dark"
        channels = re.split(r"[,\s]+", match.group(1).strip())[:3]
        if len(channels) != 3:
            return "dark"
        try:
            rgb = [max(0, min(255, float(ch.rstrip("%")) * (2.55 if ch.endswith("%") else 1)))
                   for ch in channels]
        except ValueError:
            return "dark"
    red, green, blue = rgb
    high, low = max(rgb), min(rgb)
    chroma = high - low
    if high <= 64 or chroma / high < 0.20:
        return "dark"
    sector = ((green - blue) / chroma if high == red else
              2 + (blue - red) / chroma if high == green else 4 + (red - green) / chroma)
    hue = (sector * 60 + 360) % 360
    return ("red" if hue < 20 or hue >= 340 else "orange" if hue < 65 else
            "green" if hue < 170 else "blue" if hue < 255 else "purple")


def estimate_scale(boxes):
    heights = sorted(box[3] - box[1] for box in boxes if box[3] - box[1] >= 6)
    sample = heights or sorted(max(box[3] - box[1], box[2] - box[0]) for box in boxes
                               if max(box[3] - box[1], box[2] - box[0]) > 0)
    middle = len(sample) // 2
    height = sample[middle] if len(sample) % 2 else (sample[middle - 1] + sample[middle]) / 2 if sample else 6.0
    return height, 2.15 * height, 0.50 * height


def is_structural(box, height):
    width, stroke_height = box[2] - box[0], box[3] - box[1]
    return stroke_height > 3.5 * height or width > 7 * height or hypot(width, stroke_height) > 8 * height


def cluster_components(rows):
    """Adaptive, color-aware ink grouping with scale-sensitive anisotropic padding."""
    rows = sorted(rows, key=lambda row: row[1]["id"])
    boxes = [tuple(stroke["bbox"][key] for key in BOX_KEYS) for _, stroke in rows]
    count = len(rows)
    if not count:
        return
    height, pad_x, pad_y = estimate_scale(boxes)
    colors = [normalize_ink_color((stroke.get("brush") or {}).get("color")) for _, stroke in rows]
    labels = [stroke.get("cluster_id") or None for _, stroke in rows]
    parent = list(range(count))
    sizes = [1] * count

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def join(left, right, *, color_rule=True):
        left, right = root(left), root(right)
        if left == right or (labels[left] and labels[right] and labels[left] != labels[right]):
            return
        if color_rule and colors[left] != colors[right]:
            return
        if sizes[left] < sizes[right]:
            left, right = right, left
        parent[right] = left
        sizes[left] += sizes[right]
        labels[left] = labels[left] or labels[right]

    by_label = {}
    for index, label in enumerate(labels):
        if label:
            prior = by_label.setdefault(label, index)
            join(prior, index, color_rule=False)

    structural = set()
    for index, box in enumerate(boxes):
        if is_structural(box, height):
            structural.add(index)

    # A bounded uniform grid supplies local candidates without comparing every
    # pair in a dense canvas. Very large marks live in a separate overflow list.
    cell = max(height, 1.0)
    grid = defaultdict(list)
    large = []

    def cell_range(box):
        return (int(box[0] // cell), int(box[2] // cell),
                int(box[1] // cell), int(box[3] // cell))

    def add_grid(index):
        x1, x2, y1, y2 = cell_range(boxes[index])
        cells = (x2 - x1 + 1) * (y2 - y1 + 1)
        if cells > 64:
            large.append(index)
            return
        for gx in range(x1, x2 + 1):
            for gy in range(y1, y2 + 1):
                grid[gx, gy].append(index)

    for index in range(count):
        add_grid(index)

    # Centers in one half-padding cell are guaranteed to satisfy both
    # anisotropic proximity limits. Collapse those dense buckets once so a
    # pile of coincident samples never enumerates every pair.
    center_cell = {}
    dense_buckets = defaultdict(list)
    cell_width, cell_height = max(pad_x / 2, 0.5), max(pad_y / 2, 0.5)
    for index, box in enumerate(boxes):
        if index in structural:
            continue
        center_x = (box[0] + box[2]) / 2
        center_y = (box[1] + box[3]) / 2
        key = (colors[index], int(center_x // cell_width), int(center_y // cell_height))
        center_cell[index] = key
        dense_buckets[key].append(index)
    for indices in dense_buckets.values():
        by_persisted_label = defaultdict(list)
        for index in indices:
            by_persisted_label[labels[root(index)]].append(index)
        unlabelled = by_persisted_label.pop(None, [])
        for members in by_persisted_label.values():
            anchor = members[0]
            for member in members[1:]:
                join(anchor, member)
        if unlabelled:
            anchor = unlabelled[0]
            for member in unlabelled[1:]:
                join(anchor, member)
            if by_persisted_label:
                persisted_anchor = min(min(members) for members in by_persisted_label.values())
                join(persisted_anchor, anchor)

    coarse_center_keys = {cell_key: {center_cell[index] for index in members if index in center_cell}
                          for cell_key, members in grid.items()}

    def nearby(box, pad_x, pad_y, *, exclude_center_cell=None):
        area = (box[0] - pad_x, box[1] - pad_y, box[2] + pad_x, box[3] + pad_y)
        x1, x2, y1, y2 = cell_range(area)
        result = set(large) if exclude_center_cell is None else {
            index for index in large if center_cell.get(index) != exclude_center_cell
        }
        for gx in range(x1, x2 + 1):
            for gy in range(y1, y2 + 1):
                if exclude_center_cell is None:
                    result.update(grid.get((gx, gy), ()))
                else:
                    for key in coarse_center_keys.get((gx, gy), ()):
                        if key != exclude_center_cell:
                            result.update(dense_buckets[key])
        return result

    bucket_representatives = set()
    for key, indices in dense_buckets.items():
        same_geometry = len({boxes[index] for index in indices}) == 1
        if same_geometry:
            representatives = {}
            for index in indices:
                representatives.setdefault(root(index), index)
            bucket_representatives.update(representatives.values())
        else:
            bucket_representatives.update(indices)

    for index in range(count):
        if index not in structural and index not in bucket_representatives:
            continue
        box = boxes[index]
        reach_x = 8 * height if index in structural else pad_x
        reach_y = 1.1 * height if index in structural else pad_y
        for other in nearby(box, reach_x, reach_y, exclude_center_cell=center_cell.get(index)):
            if other <= index:
                continue
            if root(other) == root(index):
                continue
            candidate = boxes[other]
            dx = max(0, candidate[0] - box[2], box[0] - candidate[2])
            dy = max(0, candidate[1] - box[3], box[1] - candidate[3])
            if other not in structural and index not in structural:
                if dx <= pad_x and dy <= pad_y:
                    join(other, index)
            elif colors[other] == colors[index] and dx <= reach_x and dy <= reach_y:
                join(other, index)

    def component_state():
        members = defaultdict(list)
        for member in range(count):
            members[root(member)].append(member)
        state = {}
        for group_root, indices in members.items():
            bounds = union_boxes([boxes[member] for member in indices])
            state[group_root] = (indices, bounds, colors[group_root])
        return state

    # Attach small foreign-color accents to larger compact hosts from a stable
    # candidate snapshot, matching the v2.1 color cohesion pass.
    state = component_state()
    attachments = []
    for guest, (guest_members, guest_box, guest_color) in state.items():
        for candidate in nearby(guest_box, pad_x, 0.15 * height):
            host = root(candidate)
            if host == guest or host not in state:
                continue
            host_members, host_box, host_color = state[host]
            if guest_color == host_color or len(guest_members) >= len(host_members):
                continue
            ox = min(guest_box[2], host_box[2]) - max(guest_box[0], host_box[0])
            oy = min(guest_box[3], host_box[3]) - max(guest_box[1], host_box[1])
            if ((len(guest_members) > 4 or guest_box[3] - guest_box[1] > 1.5 * height)
                    and oy < 0.25 * min(guest_box[3] - guest_box[1], host_box[3] - host_box[1])):
                continue
            distance = max(0, -ox) / pad_x + max(0, -oy) / height
            overlap = max(0, ox) * max(0, oy)
            attachments.append((-overlap, distance, -oy,
                                abs((guest_box[1] + guest_box[3] - host_box[1] - host_box[3]) / 2), host, guest))
    used_guests, used_hosts = set(), set()
    for _, _, _, _, host, guest in sorted(attachments):
        host, guest = root(host), root(guest)
        if host == guest or guest in used_guests or host in used_hosts or colors[host] == colors[guest]:
            continue
        if host in state and guest in state:
            join(host, guest, color_rule=False)
            used_guests.add(guest)
            used_hosts.add(host)

    # Pair same-color tall boundaries when compact ink lies between them.
    tall_edges = [index for index in sorted(structural, key=lambda item: boxes[item][0])
                  if boxes[index][3] - boxes[index][1] > 3.5 * height
                  and boxes[index][3] - boxes[index][1] <= 15 * height
                  and boxes[index][3] - boxes[index][1] >= boxes[index][2] - boxes[index][0]]
    paired = set()
    panels = []
    compact_indices = [index for index in range(count) if index not in structural]

    def boundary_direction(index):
        stroke = rows[index][1]
        points = stroke.get("points")
        box = boxes[index]
        box_height = box[3] - box[1]
        if not isinstance(points, list) or len(points) < 2 or abs(points[0]["y"] - points[-1]["y"]) < 0.70 * box_height:
            return None
        middle_x = [point["x"] for point in points if abs(point["y"] - (box[1] + box[3]) / 2) <= 0.25 * box_height]
        if not middle_x:
            return 0
        ordered = sorted(middle_x)
        center = ordered[len(ordered) // 2] if len(ordered) % 2 else (ordered[len(ordered) // 2 - 1] + ordered[len(ordered) // 2]) / 2
        opening = (points[0]["x"] + points[-1]["x"]) / 2 - center
        return 0 if abs(opening) < 0.35 * height else 1 if opening > 0 else -1

    directions = {index: boundary_direction(index) for index in tall_edges}
    directions = {index: direction for index, direction in directions.items() if direction is not None}
    for left in tall_edges:
        if directions.get(left) == -1:
            continue
        a = boxes[left]
        candidates = sorted(index for index in nearby(a, 8 * max(a[3] - a[1], 3.5 * height),
                                                        max(a[3] - a[1], 3.5 * height))
                            if index in structural and index != left and boxes[index][0] >= a[0])
        for right in candidates:
            b = boxes[right]
            edge_height = max(a[3] - a[1], b[3] - b[1])
            gap = b[0] - a[2]
            if gap > 8 * edge_height:
                break
            overlap_y = min(a[3], b[3]) - max(a[1], b[1])
            if (left in paired or right in paired or colors[left] != colors[right]
                    or directions.get(right) == 1 or right not in directions
                    or gap < 0.5 * height or overlap_y < 0.65 * edge_height):
                continue
            inner = [index for index in nearby((a[2], max(a[1], b[1]), b[0], min(a[3], b[3])), 0, 0)
                     if index in compact_indices
                     if a[2] <= (boxes[index][0] + boxes[index][2]) / 2 <= b[0]
                     and min(a[3], b[3], boxes[index][3]) - max(a[1], b[1], boxes[index][1])
                     >= 0.5 * max(boxes[index][3] - boxes[index][1], 1)]
            if not inner:
                continue
            inner_boxes = sorted((boxes[index] for index in inner), key=lambda item: item[0])
            edge = a[2]
            max_gap = max(6 * height, 2.2 * edge_height)
            if any(item[0] - edge > max_gap for item in inner_boxes):
                continue
            edge = max(edge, *(item[2] for item in inner_boxes))
            if b[0] - edge > max_gap:
                continue
            join(left, right)
            for index in inner:
                if colors[index] == colors[left]:
                    join(left, index)
            paired.update((left, right))
            panel_band = union_boxes((a, b))
            panels.append((left, panel_band, max(1.45 * (panel_band[3] - panel_band[1]),
                                                  panel_band[3] - panel_band[1] + 3 * height)))

    state = component_state()
    structural_attachments = []
    for index in sorted(structural):
        box = boxes[index]
        width, stroke_height = box[2] - box[0], box[3] - box[1]
        near_roots = {root(member) for member in nearby(box, pad_x, 1.1 * height)}
        near_roots.discard(root(index))
        same_color = [candidate for candidate in near_roots
                      if candidate in state and state[candidate][2] == colors[index]]
        enclosed = []
        limit = 0
        if stroke_height > 3.5 * height and stroke_height <= 15 * height and stroke_height >= width:
            for candidate in same_color:
                other_box = state[candidate][1]
                overlap_x = min(box[2], other_box[2]) - max(box[0], other_box[0])
                overlap_y = min(box[3], other_box[3]) - max(box[1], other_box[1])
                if (overlap_x >= -pad_x and overlap_y >= 0.5 * max(other_box[3] - other_box[1], 1)
                        and other_box[3] - other_box[1] <= stroke_height + 1.5 * height):
                    enclosed.append(candidate)
            limit = max(1.45 * stroke_height, stroke_height + 3 * height)
        elif width > 7 * height and width <= 15 * height and width > stroke_height:
            contained = [candidate for candidate in same_color
                         if min(box[3], state[candidate][1][3]) - max(box[1], state[candidate][1][1]) >= -1.1 * height
                         and box[0] - height <= state[candidate][1][0]
                         and state[candidate][1][2] <= box[2] + height]
            above = [candidate for candidate in contained
                     if (state[candidate][1][1] + state[candidate][1][3]) / 2 < box[1]]
            below = [candidate for candidate in contained
                     if (state[candidate][1][1] + state[candidate][1][3]) / 2 > box[3]]
            if above and below:
                enclosed = above + below
                limit = 8 * height
        if enclosed:
            extent = union_boxes([box, *(state[candidate][1] for candidate in enclosed)])
            if extent[3] - extent[1] <= limit:
                for candidate in enclosed:
                    join(index, candidate)
                continue
        options = []
        for candidate in near_roots:
            if candidate not in state:
                continue
            other_box = state[candidate][1]
            overlap_x = min(box[2], other_box[2]) - max(box[0], other_box[0])
            overlap_y = min(box[3], other_box[3]) - max(box[1], other_box[1])
            dx, dy = max(0, -overlap_x), max(0, -overlap_y)
            if dx > pad_x or dy > pad_y or (width > 7 * height and width > stroke_height and overlap_x <= 0):
                continue
            overlap = max(0, overlap_x if width > stroke_height else overlap_y)
            distance = dx / pad_x + 2.5 * dy / height
            foreign = state[candidate][2] != colors[index]
            options.append((int(foreign), distance, -overlap,
                            abs((box[1] + box[3] - other_box[1] - other_box[3]) / 2), candidate))
        if options:
            _, _, _, _, candidate = min(options)
            structural_attachments.append((candidate, index))
    for host, guest in structural_attachments:
        join(host, guest, color_rule=colors[host] == colors[guest])

    if panels:
        state = component_state()
        foreign_panel_attachments = []
        reach = max(pad_x, 2.8 * height)
        panel_roots = {root(panel_root) for panel_root, _, _ in panels}
        for panel_root, band, limit in panels:
            panel_root = root(panel_root)
            if panel_root not in state:
                continue
            extent = state[panel_root][1]
            for member in nearby(extent, reach, 0):
                neighbor_root = root(member)
                if neighbor_root == panel_root or neighbor_root not in state:
                    continue
                neighbor = state[neighbor_root][1]
                overlap = min(band[3], neighbor[3]) - max(band[1], neighbor[1])
                neighbor_height = neighbor[3] - neighbor[1]
                band_height = band[3] - band[1]
                neighbor_center = (neighbor[1] + neighbor[3]) / 2
                band_center = (band[1] + band[3]) / 2
                if ((band[0] <= (neighbor[0] + neighbor[2]) / 2 <= band[2])
                        or abs(band_center - neighbor_center) > 0.45 * band_height
                        or overlap < 0.50 * max(neighbor_height, 1)
                        or neighbor_height > band_height + 1.5 * height
                        or max(extent[3], neighbor[3]) - min(extent[1], neighbor[1]) > limit):
                    continue
                if state[panel_root][2] == state[neighbor_root][2]:
                    join(panel_root, neighbor_root)
                elif neighbor_root not in panel_roots:
                    x_overlap = min(extent[2], neighbor[2]) - max(extent[0], neighbor[0])
                    foreign_panel_attachments.append((-overlap, -x_overlap, panel_root, neighbor_root))
        foreign_guests, foreign_hosts = set(), set()
        for _, _, panel_root, neighbor_root in sorted(foreign_panel_attachments):
            panel_root, neighbor_root = root(panel_root), root(neighbor_root)
            if panel_root == neighbor_root or neighbor_root in foreign_guests or panel_root in foreign_hosts:
                continue
            join(panel_root, neighbor_root, color_rule=False)
            foreign_guests.add(neighbor_root)
            foreign_hosts.add(panel_root)

    # Absorb small isolated symbols into nearby groups using geometric and
    # creation-time proximity, while reserving cross-color transfers for guests
    # that remain isolated after same-color transfers.
    state = component_state()
    small = {group for group, (members, box, _) in state.items()
             if (len(members) <= 3 and max(box[2] - box[0], box[3] - box[1]) <= 3.5 * height)
             or (len(members) <= 2 and max(box[2] - box[0], box[3] - box[1]) <= 4 * height)}
    times = {}
    for group, (members, _, color) in state.items():
        times[group] = sorted(stroke["createdAt"] for member in members
                              if colors[member] == color
                              and isinstance((stroke := rows[member][1]).get("createdAt"), (int, float)))

    transfers = []
    for guest in small:
        guest_box = state[guest][1]
        candidates = []
        for member in nearby(guest_box, 4.2 * height, 1.8 * height):
            host = root(member)
            if host == guest or host not in state:
                continue
            host_box = state[host][1]
            overlap_x = min(guest_box[2], host_box[2]) - max(guest_box[0], host_box[0])
            overlap_y = min(guest_box[3], host_box[3]) - max(guest_box[1], host_box[1])
            dx, dy = max(0, -overlap_x), max(0, -overlap_y)
            time_gap = float("inf")
            for guest_time in times[guest]:
                offset = bisect_left(times[host], guest_time)
                if offset < len(times[host]):
                    time_gap = min(time_gap, abs(guest_time - times[host][offset]))
                if offset:
                    time_gap = min(time_gap, abs(guest_time - times[host][offset - 1]))
            horizontal = (overlap_y > 0 or dy <= 0.70 * height) and dx <= (4.2 if time_gap <= 20_000 else 3.2) * height
            vertical = (overlap_x > 0 or dx <= 0.80 * height) and dy <= (1.8 if time_gap <= 15_000 else 1.3) * height
            if horizontal or vertical:
                distance = (dx / pad_x + 2.5 * dy / height) * (0.75 if time_gap <= 15_000 else 1)
                candidates.append((int(state[guest][2] != state[host][2]), int(host in small), distance,
                                   time_gap, host, guest))
        if candidates:
            transfers.append(min(candidates))
    foreign_transfers = []
    for foreign, _, _, _, host, guest in sorted(transfers):
        if foreign:
            foreign_transfers.append((host, guest))
        else:
            join(host, guest)
    for host, guest in foreign_transfers:
        if root(guest) == guest and sizes[guest] == len(state[guest][0]):
            join(host, guest, color_rule=False)

    # Join same-color neighboring components when narrow facing ink indicates
    # a shared expression, using grid candidates rather than a canvas-wide scan.
    state = component_state()
    for left, (left_members, left_box, left_color) in list(state.items()):
        reach_box = (left_box[0], left_box[1] - 0.7 * height,
                     left_box[2] + 2.8 * height, left_box[3] + 0.7 * height)
        candidates = {root(member) for member in nearby(reach_box, 0, 0)}
        for right in candidates:
            if (right == left or right not in state or state[right][2] != left_color
                    or state[right][1][0] < left_box[2]):
                continue
            right_members, right_box, _ = state[right]
            if (min(left_box[3], right_box[3]) - max(left_box[1], right_box[1]) <= 0
                    and abs((left_box[1] + left_box[3] - right_box[1] - right_box[3]) / 2) > 0.7 * height):
                continue
            if max(left_box[3] - left_box[1], right_box[3] - right_box[1]) > max(
                    3 * height, 1.75 * min(left_box[3] - left_box[1], right_box[3] - right_box[1])):
                continue
            midline = (left_box[1] + left_box[3] + right_box[1] + right_box[3]) / 4

            def facing(members, bounds):
                edge = (bounds[2] - 1.8 * height, midline - 0.8 * height,
                        bounds[2], midline + 0.8 * height)
                visible = []
                for member in members:
                    if member in structural or colors[member] != left_color:
                        continue
                    item = boxes[member]
                    overlaps = (min(item[2], edge[2]) >= max(item[0], edge[0])
                                and min(item[3], edge[3]) >= max(item[1], edge[1]))
                    if overlaps:
                        visible.append(item)
                    width, item_height = item[2] - item[0], item[3] - item[1]
                    if overlaps and ((0.35 * height <= width <= 2.8 * height and item_height <= 0.55 * height
                                      and width >= 1.5 * item_height)
                                     or max(width, item_height) <= 0.3 * height):
                        return True
                if not visible or len(visible) > 4:
                    return False
                symbol = union_boxes(visible)
                symbol_width, symbol_height = symbol[2] - symbol[0], symbol[3] - symbol[1]
                symbol_center = (symbol[1] + symbol[3]) / 2
                if (abs(symbol_center - midline) <= 0.45 * height and symbol_width <= 2.8 * height
                        and symbol_height <= 1.2 * height and symbol_width <= 2.8 * height
                        and symbol_width >= 1.4 * symbol_height):
                    return True
                return False

            if facing(left_members, left_box) or facing(right_members, right_box):
                join(left, right)

    grouped = defaultdict(list)
    for index in range(count):
        grouped[root(index)].append(index)
    for anchor, indices in grouped.items():
        cluster_id = labels[anchor] or f'ocr:{rows[min(indices)][1]["id"]}'

        def split_whitespace(members):
            bounds = union_boxes([boxes[member] for member in members])
            extent = bounds[3] - bounds[1]
            if not ((extent > 14 * height and len(members) > 120)
                    or (extent > 16 * height and len(members) > 90)):
                return [members]
            deltas = defaultdict(lambda: [0, 0])
            deltas[int(bounds[1] // 1)][0] += 0
            deltas[int(-(-bounds[3] // 1)) + 1][0] += 0
            for member in members:
                item = boxes[member]
                item_height = item[3] - item[1]
                if member not in structural:
                    deltas[int((item[1] + 0.05 * item_height) // 1)][0] += 1
                    deltas[int((item[3] - 0.05 * item_height) // 1) + 1][0] -= 1
                elif item_height > 3.5 * height and item_height >= item[2] - item[0]:
                    deltas[int((item[1] + 0.30 * height) // 1) + 1][1] += 1
                    deltas[int(-(-(item[3] - 0.30 * height) // 1))][1] -= 1
            positions = sorted(deltas)
            spans = []
            ink = bars = 0
            for position, following in zip(positions, positions[1:]):
                ink += deltas[position][0]
                bars += deltas[position][1]
                spans.append((position, following, ink, bars))
            peak = max((span[2] for span in spans), default=0)
            if not peak:
                return [members]
            valleys = []
            for start, end, density, bar_count in spans:
                if density > 0.05 * peak or bar_count != 0:
                    continue
                total = density * (end - start)
                if valleys and valleys[-1][1] == start:
                    prior_start, _, prior_total = valleys[-1]
                    valleys[-1] = (prior_start, end, prior_total + total)
                else:
                    valleys.append((start, end, total))
            candidates = [((start + end - 1) / 2, end - start, total / (end - start))
                          for start, end, total in valleys if end - start >= 0.25 * height]
            for cut, _, _ in sorted(candidates, key=lambda item: (item[2], -item[1], item[0])):
                upper = [member for member in members if (boxes[member][1] + boxes[member][3]) / 2 < cut]
                upper_members = set(upper)
                lower = [member for member in members if member not in upper_members]
                if len(upper) < 4 or len(lower) < 4:
                    continue
                upper_box = union_boxes([boxes[member] for member in upper])
                lower_box = union_boxes([boxes[member] for member in lower])
                if min(upper_box[3] - upper_box[1], lower_box[3] - lower_box[1]) < 1.5 * height:
                    continue
                return split_whitespace(upper) + split_whitespace(lower)
            return [members]

        for split in split_whitespace(indices):
            split_id = cluster_id if len(split) == len(indices) else f'ocr:{rows[min(split)][1]["id"]}'
            yield split_id, union_boxes([boxes[index] for index in split]), [rows[index] for index in split]


_components = cluster_components


def clusters_for(stroke_rows):
    targets = defaultdict(list)
    for doc_id, timestamp, stroke in stroke_rows:
        if (stroke.get("targetId") and stroke.get("layerId") != "ai-notes"
                and stroke.get("brush", {}).get("kind") not in {"highlighter", "eraser"}
                and (stroke.get("points") or stroke.get("_has_points"))
                and all(key in (stroke.get("bbox") or {}) for key in BOX_KEYS)):
            targets[(doc_id, stroke["targetId"])].append((timestamp, stroke))
    clusters = [Cluster(doc_id, target, cluster_id, bbox, [stroke for _, stroke in rows],
                        max(entity_timestamp(timestamp, stroke) for timestamp, stroke in rows))
                for (doc_id, target), strokes in targets.items() for cluster_id, bbox, rows in cluster_components(strokes)]
    count = Counter(cluster.cluster_id for cluster in clusters)
    for cluster in clusters:
        if count[cluster.cluster_id] > 1:
            scope = json.dumps([cluster.doc_id, cluster.target_id, cluster.cluster_id])
            cluster.cluster_id = f"ink:{sha256(scope.encode()).hexdigest()}"
    return sorted(clusters, key=lambda c: (c.doc_id, c.target_id, c.bbox[1], c.bbox[0], c.cluster_id))


def find_cluster(clusters, cluster_id):
    for cluster in clusters:
        if cluster.cluster_id == cluster_id:
            return cluster
    raise ValueError(f"Unknown cluster: {cluster_id}")


def save_transcription(db, owner, cluster, item, timestamp):
    signature = cluster.source_hash()
    embedded = cluster.transcription()
    if embedded and embedded["source"] == "cloud-vlm" and item["source"] == "local-ocr":
        return False
    if not db.sync_service.index_transcription(db.execute, db.actor, cluster.doc_id, cluster.target_id,
                                               cluster.cluster_id, as_bbox(cluster.bbox), signature, item, timestamp):
        return False
    stroke_count, stroke_hash = stroke_fingerprint(stroke["id"] for stroke in cluster.strokes)
    transcription = {"clusterId": cluster.cluster_id, "bbox": as_bbox(cluster.bbox),
                     "strokeCount": stroke_count, "strokeHash": stroke_hash, "updatedAt": timestamp,
                     "text": item["text"], "latex": item["latex"], "source": item["source"]}
    strokes = [{**stroke, "dirty": False, "cluster_id": cluster.cluster_id,
                "transcription": transcription, "updatedAt": timestamp} for stroke in cluster.strokes]
    append_strokes(db, owner, cluster.doc_id, strokes, timestamp)
    return True
