"""Layer metadata, editable annotations, document references and spatial links."""

from base64 import b64decode, urlsafe_b64encode
from hashlib import sha256
import json
import re
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from server.app.services.acl_service import PermissionDeniedError
from server.app.services.spatial_index import element_bbox, normalize_bbox
from ..ink_render import open_pdf_page, pdf_text
from ..ink_store import (
    _components, append_operations, as_bbox, cached_clusters, find_cluster, live_entities, make_operation, millis, parse_target,
    pdf_source_for_target, read_blob, resolve_workspace,
)
from .common import (Box, Canvas, Id, UNTRUSTED_CONTENT_NOTICE, ai_layer, batch_id,
                     box_value, check_document, frame_untrusted_fields, frame_untrusted_strings, frame_untrusted_text,
                     history, ink_box, session)
from .elements import Create, Delete, Update, commit_mutations, layer_operation


class LayerFields(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Id | None = None
    visible: bool | None = None
    locked: bool | None = None
    opacity: Annotated[float, Field(ge=0, le=1)] | None = None
    isAiLayer: bool | None = None
    visibility: Literal["shared", "private"] | None = None
    ownerUserId: Id | None = None


def manage_layers(canvasTargetId: Id, operation: Literal["list", "get", "create", "update", "delete"],
                  layerId: Id | None = None, layer: LayerFields | None = None) -> dict:
    """Manage document LayerMeta. The default is the caller's independent AI layer."""
    write = operation not in {"list", "get"}
    with session(write=write) as (store, owner):
        if isinstance(layer, dict):
            layer = LayerFields.model_validate(layer)
        canvas = Canvas(store, owner, canvasTargetId, write=write)
        all_layers = list(canvas.document.get("layers") or [])
        visible_layers = [item for item in all_layers if not (
            item.get("visibility") == "private" and
            item.get("ownerUserId", item.get("owner_user_id")) != store.actor.user_id)]
        if operation == "list":
            return {"layers": visible_layers}
        key = layerId or ai_layer(store)
        previous = next((item for item in all_layers if item["id"] == key), None)
        if previous is None and operation != "create":
            raise ValueError("Unknown layer")
        if operation == "get":
            return {"layer": previous if previous in visible_layers else None}
        owns_private_layer = previous is not None and previous.get("visibility") == "private" and \
            previous.get("ownerUserId", previous.get("owner_user_id")) == store.actor.user_id
        if operation != "create" and key != ai_layer(store) and "write_any_layer" not in store.actor.scopes and not owns_private_layer:
            raise PermissionDeniedError("write_any_layer is required")
        fields = layer.model_dump(exclude_none=True) if layer else {}
        if operation == "create":
            if previous:
                raise ValueError("Layer already exists")
            visibility = fields.get("visibility", "shared")
            layer_owner = fields.get("ownerUserId")
            if visibility == "private":
                layer_owner = layer_owner or store.actor.user_id
                if layer_owner != store.actor.user_id and "write_any_layer" not in store.actor.scopes:
                    raise PermissionDeniedError("Only the private layer owner can create this layer")
                fields["ownerUserId"] = layer_owner
            elif layer_owner is not None:
                raise ValueError("ownerUserId requires a private layer")
            new_layer = {"id": key, "name": key, "visible": True, "locked": False, "opacity": 1,
                         "isAiLayer": key == ai_layer(store), **fields}
            layers = [*visible_layers, new_layer]
        elif operation == "delete":
            layers = [item for item in visible_layers if item is not previous]
        else:
            if previous.get("visibility") == "private" and previous.get("ownerUserId", previous.get("owner_user_id")) != store.actor.user_id:
                raise PermissionDeniedError("Only the private layer owner can update this layer")
            if fields.get("ownerUserId") not in (None, store.actor.user_id) and "write_any_layer" not in store.actor.scopes:
                raise PermissionDeniedError("Only the private layer owner can assign this layer")
            previous.update(fields)
            layers = visible_layers
        op = layer_operation(canvas, layers)
        cursor = append_operations(store, owner, [op])[0]
        return {"layers": layers, "layerId": key, "batchId": op["batchId"], "cursor": cursor}


class Annotation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    entityId: Id | None = None
    bbox: Box | None = None
    text: str | None = None
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] | None = None
    clusterId: Id | None = None
    latex: str | None = None
    layerId: Id | None = None


def _annotation(canvas, operation, item):
    from ..ink_mcp_server import _new_vector

    key = item.entityId or uuid4().hex
    box = box_value(item.bbox)
    if box is None and item.clusterId:
        cluster = find_cluster(
            cached_clusters(canvas.store, canvas.owner, doc_id=canvas.doc_id, target_id=canvas.target),
            item.clusterId,
        )
        if cluster.target_id != canvas.target:
            raise ValueError("Handwriting cluster belongs to another target")
        box = as_bbox(cluster.bbox)
    if box is None:
        raise ValueError("Provide bbox or a known handwriting clusterId")
    bounds = normalize_bbox(box)
    x, y, right, bottom = (bounds[k] for k in ("x", "y", "x2", "y2"))
    if min(bounds["width"], bounds["height"]) <= 0:
        raise ValueError("Annotation bounds require positive area")
    color = item.color or {"highlight": "#fde047", "mask_tape": "#304662"}.get(operation, "#db2828")
    if operation == "transcription":
        if not item.clusterId or not (item.text or item.latex):
            raise ValueError("Transcription needs clusterId and text or latex")
        # A companion note preserves the human source ink, including its dirty state.
        value = {"bbox": box, "clusterId": item.clusterId, "content": item.text or f"${item.latex}$",
                 "latex": item.latex, "annotationType": operation}
        collection = "notes"
    else:
        collection = "strokes"
        width, opacity, brush, shape = 2, 1, "gel", None
        if operation == "highlight":
            width, opacity, brush = bounds["height"], .35, "highlighter"
            vertices = [(x, (y + bottom) / 2), (right, (y + bottom) / 2)]
        elif operation == "underline":
            vertices = [(x, bottom), (right, bottom)]
        else:
            mask = operation == "mask_tape"
            vertices = [(x, y), (right, y), (right, bottom), (x, bottom), (x, y)]
            shape = {"kind": "rect", "x1": x, "y1": y, "x2": right, "y2": bottom,
                     "fillMode": "fill" if mask else "stroke", "strokeColor": color, "fillColor": color,
                     "strokeWidth": width, "opacity": 1, "maskReveal": mask, "revealed": False}
        value = _new_vector(canvas.target, key, vertices, millis(), kind=brush, color=color,
                            width=width, opacity=opacity, shape=shape)
        value.update(id=key, annotationType=operation, text=item.text, bbox=ink_box(box))
    value["layerId"] = item.layerId or ai_layer(canvas.store)
    return Create(operation="create", collection=collection, entityId=key, value=value)


def manage_annotations(canvasTargetId: Id,
                       operation: Literal["highlight", "underline", "annotation", "mask_tape", "transcription",
                                          "list", "update", "delete"],
                       items: Annotated[list[Annotation], Field(max_length=50)] | None = None) -> dict:
    """Create editable marks from items [{bbox,text?,color?}], transcribe a cluster, list, update or delete by entityId."""
    with session(write=operation != "list") as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=operation != "list")
        if operation in ("list", "update", "delete"):
            existing = {op["entityId"]: op for op in canvas.operations() if op["value"].get("annotationType")}
            if operation == "list":
                return {"annotations": [op["value"] for op in existing.values()]}
        if not items:
            raise ValueError("Provide at least one annotation item")
        changes = []
        for item in items:
            if operation not in ("update", "delete"):
                changes.append(_annotation(canvas, operation, item))
                continue
            op = existing.get(item.entityId)
            if not op:
                raise ValueError("Unknown annotation")
            if operation == "delete":
                changes.append(Delete(operation="delete", collection=op["collection"], entityId=item.entityId))
                continue
            prior = op["value"]
            original = {"bbox": prior.get("bbox", prior), "text": prior.get("content", prior.get("text")),
                        "color": prior.get("brush", {}).get("color"), "layerId": prior.get("layerId"),
                        "clusterId": prior.get("clusterId"), "latex": prior.get("latex")}
            merged = Annotation(**{**original, **item.model_dump(exclude_none=True)})
            new = _annotation(canvas, prior["annotationType"], merged)
            changes.append(Update(operation="update", collection=op["collection"], entityId=item.entityId,
                                  value={**new.value.model_dump(exclude_unset=True),
                                         "createdAt": prior.get("createdAt")}))
        return commit_mutations(canvas, changes, canvas.cursor)


class Anchor(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    targetId: Id
    docId: Id | None = None
    kind: Literal["pdf-region", "canvas-selection", "clip", "note", "video-timestamp", "document"]
    bbox: Box | None = None
    elementIds: list[Id] | None = None
    pageNumber: int | None = None
    resourceId: Id | None = None
    timestampSec: Annotated[float, Field(ge=0)] | None = None


def _anchor(store, workspace, anchor):
    if not anchor:
        raise ValueError("A link requires source and target anchors")
    parsed = parse_target(anchor.targetId)
    doc = parsed.doc_id
    if doc not in workspace.doc_ids or (anchor.docId and anchor.docId != doc):
        raise PermissionDeniedError("Anchor outside workspace")
    check_document(store, doc)
    if parsed.page:
        count = workspace.documents[doc].get("pageCount")
        if anchor.pageNumber is not None and anchor.pageNumber != parsed.page:
            raise ValueError("Anchor pageNumber disagrees with targetId")
        if count and parsed.page > count and not any(
            page.get("id") == parsed.page for page in workspace.documents[doc].get("virtualPages") or []
        ):
            raise ValueError("Anchor page outside document")
    if anchor.kind == "video-timestamp" and anchor.timestampSec is None:
        raise ValueError("A video anchor requires timestampSec")
    if anchor.bbox is None and anchor.kind not in ("video-timestamp", "document"):
        raise ValueError("A spatial anchor requires bbox")
    return {**anchor.model_dump(exclude_none=True), "docId": doc, "bbox": ink_box(anchor.bbox or [0, 0, 1, 1])}


def manage_links(workspaceId: Id, operation: Literal["list", "create", "delete"],
                 source: Anchor | None = None, target: Anchor | None = None, label: str | None = None,
                 linkId: Id | None = None, canvasTargetId: Id | None = None) -> dict:
    """Create a bidirectional SpatialLink, list either endpoint's links, or delete by linkId."""
    with session(write=operation != "list") as (store, owner):
        namespace = check_document(store, workspaceId, write=operation != "list")
        workspace = resolve_workspace(store, owner, workspace_id=workspaceId)
        if workspace.id != workspaceId:
            raise ValueError("Expected workspace root")
        if operation == "list":
            rows = live_entities(store, owner, ("spatialLinks",), workspaceId)["spatialLinks"]
            links = [link for _, _, link in rows if link.get("workspaceId") == workspaceId
                     and all(isinstance(link.get(end), dict) and store.visible(link[end].get("docId"))
                             for end in ("from", "to"))
                     and (not canvasTargetId or any(link[end]["targetId"] == canvasTargetId for end in ("from", "to")))]
            return {"links": links}
        key = linkId or uuid4().hex
        prior = history(store, namespace, workspaceId, "spatialLinks", key)
        stamp = max(millis(), prior["timestamp"] + 1 if prior else 0)
        if operation == "create":
            if prior:
                raise ValueError("Duplicate linkId")
            value = {"id": key, "workspaceId": workspaceId, "kind": "link", "createdAt": stamp,
                     "from": _anchor(store, workspace, source), "to": _anchor(store, workspace, target),
                     "layerId": ai_layer(store), "label": label or ""}
        else:
            if not prior or not linkId:
                raise ValueError("Unknown link")
            previous = json.loads(prior["payload"]).get("value")
            if not previous or previous.get("workspaceId") != workspaceId:
                raise ValueError("Unknown link")
            value = None
        op = {**make_operation(workspaceId, "spatialLinks", key, stamp, value), "batchId": batch_id()}
        cursor = append_operations(store, owner, [op])[0]
        return {"linkId": key, "link": value, "batchId": op["batchId"], "cursor": cursor}


def import_content(canvasTargetId: Id, operation: Literal["pdf", "docx", "docRef", "text", "image"],
                   sourceDocId: Id | None = None, pages: Annotated[list[int], Field(min_length=1, max_length=50)] | None = None,
                   bbox: Box | None = None, text: str | None = None, imageDataUrl: str | None = None,
                   imageSha256: str | None = None, imageBlobHash: str | None = None,
                   imageMime: str | None = None, imageBytes: int | None = None,
                   layerId: Id | None = None) -> dict:
    """Insert a PDF/DOCX page frame per one-based source page, a docRef, text or an inline image. Omit bbox to auto-place."""
    with session(write=True) as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=True)
        layer = layerId or ai_layer(store)
        if operation in ("pdf", "docx", "docRef"):
            if not sourceDocId:
                raise ValueError("sourceDocId is required")
            check_document(store, sourceDocId)
            workspace = resolve_workspace(store, owner, doc_id=canvas.doc_id)
            source = workspace.documents.get(sourceDocId)
            if not source or (operation != "docRef" and source.get("kind") != operation):
                raise ValueError("Invalid source document in this workspace")
        dimensions = (420, 594) if operation in ("pdf", "docx") else (320, 160)
        if bbox is None:
            width, height = dimensions
            count = len(pages) if operation in ("pdf", "docx") and pages else 1
            space = canvas.index().find_free_rect(canvasTargetId, width, (height + 16) * count - 16)["recommendedBbox"]
            bbox = {"x": space["x"], "y": space["y"], "width": width, "height": height}
        box = normalize_bbox(box_value(bbox))
        common = {"layerId": layer, "bbox": box}
        if operation == "text":
            if not text:
                raise ValueError("text is required")
            changes = [Create(operation="create", collection="notes", value={**common, "content": text})]
        elif operation == "image":
            digest = imageSha256 or imageBlobHash
            if imageDataUrl:
                if not imageDataUrl.startswith("data:image/"):
                    raise ValueError("imageDataUrl must be a data:image URL")
                image = {"imageDataUrl": imageDataUrl}
            elif isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest):
                contents = read_blob(store, owner, digest)
                if contents is None:
                    raise ValueError("The referenced image blob is unavailable")
                image = {"imageSha256": digest, "imageDataUrl": "",
                         "imageMime": imageMime or "application/octet-stream",
                         "imageBytes": imageBytes if imageBytes is not None else len(contents)}
            else:
                raise ValueError("imageDataUrl or imageSha256 is required")
            changes = [Create(operation="create", collection="images", value={**common, **image})]
        elif operation == "docRef":
            changes = [Create(operation="create", collection="docRefs", value={
                **common, "docId": sourceDocId, "titleSnapshot": source.get("title") or sourceDocId})]
        else:
            changes = []
            for index, page in enumerate(pages or [1]):
                if page < 1 or (source.get("pageCount") and page > source["pageCount"]):
                    raise ValueError("Page outside source document")
                frame = {**box, "y": box["y"] + index * (box["height"] + 16)}
                changes.append(Create(operation="create", collection="pageFrames", value={
                    **common, "bbox": frame, "docId": sourceDocId, "page": page, "z": index}))
        return commit_mutations(canvas, changes, canvas.cursor)


_REF_BUDGET = 6_000
_TEXT_BUDGET = 1_024


def _bounded_text(value, budget):
    encoded = value.encode("utf-8")
    if len(encoded) <= budget:
        return value, False, len(encoded)
    clipped = encoded[:budget].decode("utf-8", errors="ignore")
    return clipped, True, len(clipped.encode("utf-8"))


def _cluster_spatial_refs(rows, notes):
    components = sorted(_components(rows), key=lambda item: (item[1][1], item[1][0], item[0]))
    for number, (cluster_id, (left, top, right, bottom), members) in enumerate(components, 1):
        group, representative = members[0]
        layers = sorted({member["layerId"] for _, member in members})
        ref = {"kind": "cluster", "clusterId": cluster_id, "marker": f"[C{number}]",
               "entityId": representative["id"], "elementId": representative["id"],
               "bbox": {"x": left, "y": top, "w": right - left, "h": bottom - top},
               "strokeCount": len(members)}
        if len(layers) == 1:
            ref["layerId"] = layers[0]
        else:
            ref.update(layerIds=layers[:3], layerCount=len(layers))
        snippet = notes.get(cluster_id) or next(
            (member["snippet"] for _, member in members if member["snippet"]), None)
        if snippet:
            ref["text"] = frame_untrusted_text(snippet[:160] + ("…" if len(snippet) > 160 else ""))
        yield group, ref


def _spatial_ref_page(refs, scope, cursor, limit, text_bytes=0):
    offset = 0
    if cursor is not None:
        try:
            decoded = b64decode(cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True).decode("ascii")
            cursor_scope, position = decoded.split(":")
            offset = int(position)
            if cursor_scope != scope or not 0 < offset < len(refs):
                raise ValueError
        except ValueError:
            raise ValueError("Invalid or stale spatialRefs cursor. Restart extract_content.") from None

    page_size = 32 if limit is None else max(1, min(100, limit))
    page, byte_count = [], 2  # JSON array brackets
    budget = max(256, _REF_BUDGET - text_bytes)
    for item in refs[offset:offset + page_size]:
        size = 2 * len(json.dumps(item[1], ensure_ascii=False).encode("utf-8")) + (4 if page else 0)
        if page and byte_count + size >= budget:
            break
        page.append(item)
        byte_count += size
    next_offset = offset + len(page)
    next_cursor = None
    if next_offset < len(refs):
        next_cursor = urlsafe_b64encode(f"{scope}:{next_offset}".encode()).decode().rstrip("=")
    return page, next_cursor, next_offset


def _author_pages(canvas, page_index, layers, page, details, unlocated, complete, include_unlocated):
    page_groups = {}
    for group, ref in page:
        page_groups.setdefault(group, []).append(ref)
    result = []
    roles = {canvas.store.actor.user_id: canvas.role}
    semantic_bytes = 0
    unlocated_truncated = False
    for layer in layers.values():
        authors = []
        for author_id, author in layer["authors"].items():
            group = (layer["id"], author_id)
            spatial_refs = page_groups.get(group, [])
            if not complete and not spatial_refs:
                continue
            if author_id not in roles:
                roles[author_id] = canvas.store.sync_service.acl.resolve_effective_role(
                    author_id, "workspace", canvas.workspace, run=canvas.store.execute) or "collaborator"
            summaries = []
            if include_unlocated and semantic_bytes < 768:
                for text, latex, annotation in unlocated.get(group, ()):
                    remaining = 768 - semantic_bytes
                    summary = (text[:128] if text else None, latex[:128] if latex else None, annotation)
                    size = sum(len(item.encode("utf-8")) for item in summary[:2] if item)
                    if size > remaining:
                        unlocated_truncated = True
                        break
                    summaries.append(summary)
                    semantic_bytes += size
            elif include_unlocated and unlocated.get(group):
                unlocated_truncated = True
            for ref in spatial_refs:
                detail = details.get(("strokes" if ref["kind"] == "cluster" else ref["kind"], ref["elementId"]))
                if detail:
                    summaries.append(detail)
            clipped_annotations = []
            clipped_ocr = []
            clipped_math = []
            for _, _, annotation in summaries:
                if annotation:
                    remaining = max(0, 768 - semantic_bytes)
                    annotation_text = (annotation.get("text") or "")[:128]
                    bounded, was_clipped, used = _bounded_text(annotation_text, remaining)
                    semantic_bytes += used
                    unlocated_truncated = unlocated_truncated or was_clipped
                    clipped_annotations.append({**annotation, "text": bounded})
            for text, latex, _ in summaries:
                for value, output in ((text, clipped_ocr), (latex, clipped_math)):
                    if not value:
                        continue
                    remaining = max(0, 768 - semantic_bytes)
                    bounded, was_clipped, used = _bounded_text(value[:128], remaining)
                    semantic_bytes += used
                    unlocated_truncated = unlocated_truncated or was_clipped
                    output.append(bounded)
            authors.append({**author, "role": roles[author_id], "spatialRefs": spatial_refs,
                            "ocrText": clipped_ocr,
                            "mathExpressions": clipped_math,
                            "annotations": frame_untrusted_fields(clipped_annotations)})
        if authors:
            result.append({**layer, "authors": authors})
    return [{"pageIndex": page_index, "layers": result}], unlocated_truncated


def _extract_text(canvas, bbox, group_by_author, author_filter, layer_filter, ref_mode, cursor, limit):
    target = parse_target(canvas.target)
    parts, text_bytes, text_truncated = [], 0, False
    if canvas.target.startswith("pdf-page:"):
        workspace = resolve_workspace(canvas.store, canvas.owner, doc_id=canvas.doc_id)
        source = pdf_source_for_target(canvas.store, canvas.owner, workspace, canvas.target)
        with open_pdf_page(source, target.page) as page:
            if page is not None:
                pdf_part, text_truncated, text_bytes = _bounded_text(
                    pdf_text(page, ink_box(bbox) if bbox else None), _TEXT_BUDGET)
                parts.append(pdf_part)
    bounds = normalize_bbox(box_value(bbox)) if bbox is not None else None
    selected = None if bounds is None else {
        (item["collection"], item["elementId"])
        for item in canvas.index().occupied_rects(canvas.target, bounds)["rects"]}
    author_filter = author_filter.casefold() if author_filter else None
    layer_filter = layer_filter.casefold() if layer_filter else None
    scope = sha256(json.dumps([canvas.target, canvas.store.actor.user_id, canvas.cursor, bounds,
                               author_filter, layer_filter, ref_mode]).encode()).hexdigest()[:24]
    refs, cluster_rows = [], []
    layers, details, unlocated, notes = {}, {}, {}, {}
    for op in canvas.operations():
        collection, entity_id, value = op["collection"], op["entityId"], op["value"]
        key = (collection, entity_id)
        if selected is not None and key not in selected:
            continue
        layer_id = value.get("layerId") or "default"
        layer = canvas.layers.get(layer_id, {})
        if layer_filter and all(layer_filter not in str(item).casefold()
                                for item in (layer_id, layer.get("name", ""))):
            continue
        author_id = op.get("authorUserId") or value.get("authorUserId") or value.get("authorName") or "unknown"
        author_name = value.get("authorName") or author_id
        if author_filter and all(author_filter not in str(item).casefold() for item in (author_id, author_name)):
            continue
        group = (layer_id, author_id)
        transcription = value.get("transcription")
        transcription = transcription if isinstance(transcription, dict) else {}
        text = value.get("content") or value.get("text") or transcription.get("text")
        text = text if isinstance(text, str) else None
        if text and not text_truncated:
            separator_bytes = 1 if parts else 0
            remaining = max(0, _TEXT_BUDGET - text_bytes - separator_bytes)
            bounded, was_truncated, used = _bounded_text(text, remaining)
            if bounded:
                parts.append(bounded)
                text_bytes += separator_bytes + used
            text_truncated = was_truncated or used < len(text.encode("utf-8"))
        box = element_bbox(value)
        if box and ref_mode == "cluster" and collection == "strokes":
            snippet = transcription.get("text") or transcription.get("latex")
            cluster_rows.append((group, {"id": entity_id, "layerId": layer_id,
                                         "cluster_id": value.get("cluster_id"),
                                         "bbox": as_bbox((box["x"], box["y"], box["x"] + box["width"],
                                                          box["y"] + box["height"])),
                                         "snippet": snippet if isinstance(snippet, str) else None}))
        elif box:
            refs.append((group, {"elementId": entity_id, "kind": collection, "pageIndex": None,
                                 "bbox": {"x": box["x"], "y": box["y"], "w": box["width"], "h": box["height"]},
                                 "regionLabel": None, "layerId": layer_id}))
        if ref_mode == "cluster" and value.get("annotationType") == "transcription" and text:
            notes[value.get("clusterId")] = text
        if not group_by_author:
            continue
        entry = layers.setdefault(layer_id, {"id": layer_id, "name": layer.get("name", layer_id),
            "visibility": layer.get("visibility", "shared"), "ownerUserId": layer.get("ownerUserId"),
            "protected": bool(layer.get("protected") or layer.get("locked")), "authors": {}})
        stamp = op.get("timestamp") or None
        author = entry["authors"].setdefault(author_id, {"authorUserId": author_id, "authorName": author_name,
                "strokeCount": 0, "timestamps": {"firstAt": stamp, "lastAt": stamp}})
        if stamp is not None:
            times = author["timestamps"]
            times["firstAt"] = min(times["firstAt"] or stamp, stamp)
            times["lastAt"] = max(times["lastAt"] or stamp, stamp)
        author["strokeCount"] += collection == "strokes"
        latex = value.get("latex") or transcription.get("latex")
        annotation = None
        if collection != "strokes" or value.get("annotationType") or value.get("content"):
            annotation = {"elementId": entity_id, "kind": collection, "text": text}
        if box and (text or latex or annotation):
            details[key] = (text, latex, annotation)
        elif text or latex:
            unlocated.setdefault(group, []).append((text, latex, annotation))
    refs.extend(_cluster_spatial_refs(cluster_rows, notes))
    refs.sort(key=lambda item: (item[1]["kind"], item[1].get("elementId", ""),
                                item[1].get("clusterId", ""), item[0]))
    page, next_cursor, page_end = _spatial_ref_page(refs, scope, cursor, limit, text_bytes)

    def make_result(current_page, following):
        pages, summaries_truncated = _author_pages(
            canvas, target.page, layers, current_page, details, unlocated,
            complete=ref_mode == "stroke" and len(current_page) == len(refs),
            include_unlocated=cursor is None)
        response = {"text": frame_untrusted_strings("\n".join(parts)),
                    "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE, "baseVersion": canvas.cursor,
                    "spatialRefs": [ref for _, ref in current_page], "totalRefs": len(refs),
                    "hasMore": following is not None, "nextCursor": following, "refModeApplied": ref_mode,
                    "pages": pages if group_by_author else []}
        return response, summaries_truncated

    result, summaries_truncated = make_result(page, next_cursor)
    while len(page) > 1 and len(json.dumps(result, ensure_ascii=False).encode("utf-8")) >= _REF_BUDGET + _TEXT_BUDGET + 768:
        page.pop()
        page_end -= 1
        next_cursor = (urlsafe_b64encode(f"{scope}:{page_end}".encode()).decode().rstrip("=")
                       if page_end < len(refs) else None)
        result, summaries_truncated = make_result(page, next_cursor)
    if text_truncated or summaries_truncated:
        result["textTruncated"] = True
    return result


def extract_content(canvasTargetId: Id, operation: Literal["text", "ocr", "preview"],
                    bbox: Box | None = None, engine: Literal["auto", "rapidocr", "pix2text", "rapid-latex-ocr"] = "auto",
                    highlightSince: int | None = None, group_by_author: bool = True,
                    author_filter: str | None = None, layer_filter: str | None = None,
                    annotate_authors: bool = False,
                    refMode: Annotated[Literal["stroke", "cluster"], Field(
                        description="Text mode spatial refs use individual strokes or handwriting clusters.")] = "stroke",
                    cursor: Annotated[str | None, Field(
                        description="Opaque nextCursor from a previous text result for the same canvas and filters.")] = None,
                    limit: Annotated[int | None, Field(
                        description="Maximum text spatial refs per page, default 32, clamped to 1–100.")] = None) -> dict:
    """Read PDF text and notes, recognize a region with OCR, or render PNG with ruler metadata.

    For text, refMode selects stroke or cluster references. Pass nextCursor as cursor
    for subsequent pages. The limit defaults to 32 and the JSON byte budget may shorten a page.
    """
    from ..ink_mcp_server import ink_render_page_overview, ink_render_region

    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        if operation == "text":
            return _extract_text(canvas, bbox, group_by_author, author_filter, layer_filter, refMode, cursor, limit)
        render_args = {"doc_id": canvas.doc_id, "target_id": canvasTargetId, "highlight_since": highlightSince,
                       "author_filter": author_filter, "layer_filter": layer_filter,
                       "annotate_authors": annotate_authors}
        image = (ink_render_region(sub_box=ink_box(bbox), **render_args) if bbox else
                 ink_render_page_overview(**render_args))
        if operation == "preview":
            return {**image, "ruler": {"bounds": image["bbox"], "gridStep": 32,
                                       "coordinateSystem": canvas.coordinate_system}}
    try:
        from sidecar import ocr_worker
        result = ocr_worker.recognize({"engine": engine, "clusterId": canvasTargetId, "imageBase64": image["png_base64"]})
    except (ImportError, FileNotFoundError):
        return {"available": False, "detail": "Local OCR dependencies unavailable"}
    return {"available": True, **frame_untrusted_strings(result),
            "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}
