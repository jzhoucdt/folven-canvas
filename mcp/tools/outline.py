"""Compact semantic board outlines and ACL-scoped cross-board search."""

from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
import json
import re
from threading import RLock

from pydantic import Field
from typing import Annotated, Literal

from ..ink_store import cached_clusters, list_workspaces, live_entities, normalize_ink_color, workspace_for_target
from .common import (Box, Canvas, Id, UNTRUSTED_CONTENT_NOTICE, box_value,
                     frame_untrusted_text, session)


_CACHE = OrderedDict()
_CACHE_LOCK = RLock()
_CACHE_LIMIT = 32


def _color(value):
    return normalize_ink_color(value)


def _review_color(value):
    if isinstance(value, str) and value.strip().casefold() in {"dark", "red", "orange", "green", "blue", "purple"}:
        return value.strip().casefold()
    return _color(value)


def _bbox(box):
    x1, y1, x2, y2 = box
    return {"x": x1, "y": y1, "width": x2 - x1, "height": y2 - y1,
            "x1": x1, "y1": y1, "x2": x2, "y2": y2}


def _intersects(left, right):
    return left[0] <= right[2] and left[2] >= right[0] and left[1] <= right[3] and left[3] >= right[1]


def _cluster_records(store, owner, canvas):
    result = []
    clusters = [cluster for cluster in cached_clusters(store, owner, doc_id=canvas.doc_id, target_id=canvas.target)
                if all(canvas.visible_to_caller(stroke) for stroke in cluster.strokes)]
    ordered = sorted(clusters, key=lambda c: (c.bbox[1], c.bbox[0], c.cluster_id))
    if not ordered:
        return result
    # Projection gaps between cluster boxes define horizontal columns.
    x_ranges = sorted((c.bbox[0], c.bbox[2]) for c in ordered)
    columns = []
    for left, right in x_ranges:
        if columns and left <= columns[-1][1] + 40:
            columns[-1] = (columns[-1][0], max(columns[-1][1], right))
        else:
            columns.append((left, right))
    by_cluster = {}
    centers = {}
    for cluster in ordered:
        strokes = cluster.strokes
        color_counts = {}
        created = [s.get("createdAt", 0) for s in strokes if type(s.get("createdAt", 0)) is int]
        updated = [s.get("updatedAt", 0) for s in strokes if type(s.get("updatedAt", 0)) is int]
        texts, latex, confidences = [], [], []
        for stroke in strokes:
            tr = stroke.get("transcription")
            if isinstance(tr, dict):
                if tr.get("text") and tr["text"] not in texts:
                    texts.append(str(tr["text"]))
                if tr.get("latex") and tr["latex"] not in latex:
                    latex.append(str(tr["latex"]))
                if isinstance(tr.get("confidence"), (int, float)):
                    confidences.append(float(tr["confidence"]))
            color = _color(stroke.get("color"))
            color_counts[color] = color_counts.get(color, 0) + 1
        transcription = cluster.transcription()
        if transcription:
            if transcription.get("text") and transcription["text"] not in texts:
                texts.append(str(transcription["text"]))
            if transcription.get("latex") and transcription["latex"] not in latex:
                latex.append(str(transcription["latex"]))
            if isinstance(transcription.get("confidence"), (int, float)):
                confidences.append(float(transcription["confidence"]))
        confidence = min(confidences) if confidences else None
        text = " ".join(texts)
        unreadable = (confidence is not None and confidence < 0.45) or any(
            isinstance(s.get("transcription"), dict) and s["transcription"].get("unreadable") for s in strokes)
        if not text.strip() and len(strokes) > 1:
            unreadable = True
        center = (cluster.bbox[0] + cluster.bbox[2]) / 2
        column = next((i for i, (left, right) in enumerate(columns) if left - 40 <= center <= right + 40), 0)
        item = {"clusterId": cluster.cluster_id, "tag": f"[C{len(result) + 1}]", "bbox": _bbox(cluster.bbox),
                "strokeCount": len(strokes), "dominantColor": max(color_counts, key=color_counts.get) if color_counts else "dark",
                "layerId": strokes[0].get("layerId") or "default", "earliestCreatedAt": min(created, default=0),
                "latestUpdatedAt": max(updated, default=cluster.updated_at), "text": frame_untrusted_text(text),
                "latex": [frame_untrusted_text(value) for value in latex] if len(latex) != 1 else
                         (frame_untrusted_text(latex[0]) if latex else ""), "confidence": confidence,
                "unreadable": bool(unreadable), "readingOrder": len(result) + 1, "columnIndex": column,
                "adjacentHints": {}}
        result.append(item)
        by_cluster[cluster.cluster_id] = cluster
        centers[cluster.cluster_id] = ((cluster.bbox[0] + cluster.bbox[2]) / 2,
                                       (cluster.bbox[1] + cluster.bbox[3]) / 2)
    # Sorted center indexes provide deterministic directional neighbors in O(n log n).
    vertical = sorted(result, key=lambda item: (centers[item["clusterId"]][1], centers[item["clusterId"]][0]))
    horizontal = sorted(result, key=lambda item: (centers[item["clusterId"]][0], centers[item["clusterId"]][1]))
    vertical_pos = {item["clusterId"]: i for i, item in enumerate(vertical)}
    horizontal_pos = {item["clusterId"]: i for i, item in enumerate(horizontal)}
    for item in result:
        cluster_id = item["clusterId"]
        vi, hi = vertical_pos[cluster_id], horizontal_pos[cluster_id]
        if vi:
            item["adjacentHints"]["above"] = vertical[vi - 1]["tag"]
        if vi + 1 < len(vertical):
            item["adjacentHints"]["below"] = vertical[vi + 1]["tag"]
        if hi:
            item["adjacentHints"]["leftOf"] = horizontal[hi - 1]["tag"]
        if hi + 1 < len(horizontal):
            item["adjacentHints"]["rightOf"] = horizontal[hi + 1]["tag"]
    return result


def _outline(store, owner, canvas, bbox, cursor, limit, budget_tokens, include_preview):
    bounds_key = tuple(bbox[key] for key in ("minX", "minY", "maxX", "maxY")) if bbox else None
    cache_key = (owner, store.actor.user_id, store.actor.token_hash, store.actor.workspace_id,
                 getattr(store.actor, "role", None), canvas.target, canvas.cursor, bounds_key)
    with _CACHE_LOCK:
        full = _CACHE.get(cache_key)
        if full is not None:
            _CACHE.move_to_end(cache_key)
    if full is None:
        clusters = _cluster_records(store, owner, canvas)
        elements = []
        non_strokes = live_entities(store, owner, ("notes", "clips", "images", "pageFrames"),
                                    doc_id=canvas.doc_id, target_id=canvas.target)
        for collection in ("notes", "clips", "images", "pageFrames"):
            for _, timestamp, value in non_strokes.get(collection, ()):
                if not canvas.visible_to_caller(value):
                    continue
                raw = value.get("bbox")
                if not isinstance(raw, dict):
                    continue
                box = (raw.get("minX", raw.get("x1", raw.get("x", 0))), raw.get("minY", raw.get("y1", raw.get("y", 0))),
                       raw.get("maxX", raw.get("x2", raw.get("x", 0) + raw.get("width", 0))),
                       raw.get("maxY", raw.get("y2", raw.get("y", 0) + raw.get("height", 0))))
                if bbox is not None and not _intersects(box, (bbox["minX"], bbox["minY"], bbox["maxX"], bbox["maxY"])):
                    continue
                kind = {"pageFrames": "pageFrame"}.get(collection, collection[:-1])
                snippet = value.get("content") or value.get("text") or value.get("title") or value.get("label") or ""
                elements.append({"id": value.get("id"), "kind": kind, "bbox": _bbox(box),
                                 "layerId": value.get("layerId") or "default",
                                 "createdAt": value.get("createdAt", timestamp),
                                 "updatedAt": value.get("updatedAt", timestamp),
                                 "snippet": frame_untrusted_text(str(snippet)[:240])})
        full = {"clusters": clusters, "elements": elements}
        with _CACHE_LOCK:
            _CACHE[cache_key] = full
            _CACHE.move_to_end(cache_key)
            while len(_CACHE) > _CACHE_LIMIT:
                _CACHE.popitem(last=False)
    start = 0
    if cursor:
        match = re.fullmatch(r"([0-9]+):([0-9]+)", cursor)
        if not match or int(match.group(1)) != canvas.cursor:
            raise ValueError("Invalid or stale outline cursor. Restart query_outline.")
        start = int(match.group(2))
    rows = full["clusters"] + full["elements"]
    page = []
    used = 0
    for row in rows[start:start + limit]:
        size = len(str(row).encode("utf-8")) // 4 + 1
        if page and used + size > budget_tokens:
            break
        if size > budget_tokens and not page:
            raise ValueError("budgetTokens is too small for one outline item")
        page.append(row)
        used += size
    cluster_page = [row for row in page if "clusterId" in row]
    element_page = [row for row in page if "clusterId" not in row]
    next_index = start + len(page)
    result = {"clusters": cluster_page, "elements": element_page,
              "summary": {"totalClusters": len(full["clusters"]),
                          "totalStrokes": sum(row["strokeCount"] for row in full["clusters"]),
                          "columnCount": max((row["columnIndex"] for row in full["clusters"]), default=-1) + 1,
                          "nonStrokeCount": len(full["elements"]), "canvasCursor": canvas.cursor,
                          "outlineText": " ".join(f'{row["tag"]} {row["text"]}' for row in cluster_page)},
              "nextCursor": f"{canvas.cursor}:{next_index}" if next_index < len(rows) else None,
              "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}
    while page and len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > budget_tokens * 4:
        page.pop()
        cluster_page = [row for row in page if "clusterId" in row]
        element_page = [row for row in page if "clusterId" not in row]
        next_index = start + len(page)
        result["clusters"] = cluster_page
        result["elements"] = element_page
        result["summary"]["outlineText"] = " ".join(f'{row["tag"]} {row["text"]}' for row in cluster_page)
        result["nextCursor"] = f"{canvas.cursor}:{next_index}" if next_index < len(rows) else None
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > budget_tokens * 4:
        raise ValueError("budgetTokens is too small for outline metadata")
    if include_preview:
        from .content import extract_content
        result["png_base64"] = extract_content(canvas.target, "preview").get("png_base64")
    return result


def _norm(value):
    return re.sub(r"\s+", "", str(value or "")).casefold()


def _search(store, owner, query, workspace_id, document_id, limit, cursor):
    needle = _norm(query)
    if not needle:
        raise ValueError("query must not be empty")
    workspaces = list_workspaces(store, owner)
    hits = []
    for workspace in workspaces:
        if workspace_id and workspace.id != workspace_id:
            continue
        workspace_title = str(workspace.root.get("title") or "")
        if (not document_id or document_id == workspace.id) and needle in _norm(workspace_title):
            hits.append({"workspaceId": workspace.id, "docId": workspace.id,
                         "canvasTargetId": f"board:{workspace.id}", "kind": "workspace",
                         "entityId": workspace.id, "bbox": None,
                         "createdAt": workspace.root.get("createdAt", 0),
                         "updatedAt": workspace.root.get("updatedAt", 0), "score": 4,
                         "snippet": frame_untrusted_text(workspace_title)})
        for doc_id in workspace.doc_ids:
            if document_id and doc_id != document_id:
                continue
            doc = workspace.documents.get(doc_id, {})
            target = f"board:{doc_id}"
            canvas = Canvas(store, owner, target)
            title = str(doc.get("title") or "")
            if needle in _norm(title):
                hits.append({"workspaceId": workspace.id, "docId": doc_id, "canvasTargetId": f"board:{doc_id}",
                             "kind": "document", "entityId": doc_id, "bbox": None, "createdAt": doc.get("createdAt", 0),
                             "updatedAt": doc.get("updatedAt", 0), "score": 3, "snippet": frame_untrusted_text(title)})
            entities = live_entities(store, owner, ("notes", "clips"), doc_id=doc_id)
            for collection in ("notes", "clips"):
                for entity_doc, timestamp, value in entities.get(collection, ()):
                    if not canvas.visible_to_caller(value):
                        continue
                    fields = (value.get(key, "") for key in ("content", "text", "markdown", "title", "label", "name"))
                    combined = " ".join(str(part) for part in fields if part)
                    if needle in _norm(combined):
                        hit = {"workspaceId": workspace.id, "docId": entity_doc,
                               "canvasTargetId": value.get("targetId") or value.get("canvasTargetId") or f"board:{entity_doc}",
                               "kind": collection[:-1], "entityId": value.get("id"), "bbox": value.get("bbox"),
                               "createdAt": value.get("createdAt", timestamp), "updatedAt": value.get("updatedAt", timestamp),
                               "score": 2, "snippet": frame_untrusted_text(combined[:240])}
                        hits.append(hit)
            links = live_entities(store, owner, ("spatialLinks",), doc_id=doc_id, target_id=target).get("spatialLinks", ())
            for entity_doc, timestamp, value in links:
                if not canvas.visible_to_caller(value):
                    continue
                combined = " ".join(str(value.get(key, "")) for key in ("label", "title", "name")
                                    if value.get(key))
                if needle in _norm(combined):
                    hits.append({"workspaceId": workspace.id, "docId": entity_doc, "canvasTargetId": target,
                                 "kind": "spatialLink", "entityId": value.get("id"), "bbox": value.get("bbox"),
                                 "createdAt": value.get("createdAt", timestamp),
                                 "updatedAt": value.get("updatedAt", timestamp), "score": 2,
                                 "snippet": frame_untrusted_text(combined[:240])})
            for cluster in cached_clusters(store, owner, doc_id=doc_id):
                if not all(canvas.visible_to_caller(stroke) for stroke in cluster.strokes):
                    continue
                transcription = cluster.transcription()
                combined = " ".join(str(stroke.get("transcription", {}).get(key, ""))
                                    for stroke in cluster.strokes if isinstance(stroke.get("transcription"), dict)
                                    for key in ("text", "latex"))
                if transcription:
                    combined += " " + str(transcription.get("text", "")) + " " + str(transcription.get("latex", ""))
                if needle in _norm(combined):
                    hits.append({"workspaceId": workspace.id, "docId": doc_id, "canvasTargetId": cluster.target_id,
                                 "kind": "strokeCluster", "clusterId": cluster.cluster_id,
                                 "bbox": _bbox(cluster.bbox), "createdAt": min((s.get("createdAt", 0) for s in cluster.strokes), default=0),
                                 "updatedAt": cluster.updated_at, "score": 1, "snippet": frame_untrusted_text(combined[:240])})
    hits.sort(key=lambda item: (-item["score"], item.get("workspaceId", ""), item.get("docId", ""), item.get("entityId", item.get("clusterId", ""))))
    offset = 0
    if cursor:
        if not cursor.isdigit():
            raise ValueError("Invalid search cursor")
        offset = int(cursor)
    selected = hits[offset:offset + limit]
    end = offset + len(selected)
    return {"hits": selected, "totalHits": len(hits), "nextCursor": str(end) if end < len(hits) else None,
            "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}


def _date_millis(value, *, end=False):
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("date filters must be ISO-8601 strings or epoch milliseconds")
    if isinstance(value, int):
        return value
    if not isinstance(value, str):
        raise ValueError("date filters must be ISO-8601 strings or epoch milliseconds")
    try:
        parsed = date.fromisoformat(value) if len(value) == 10 else datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("date filters must be valid ISO-8601 values") from exc
    if isinstance(parsed, date) and not isinstance(parsed, datetime):
        parsed = datetime.combine(parsed, datetime.max.time() if end else datetime.min.time(), tzinfo=timezone.utc)
    elif parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


def _review_pack(store, owner, workspace_id, document_id, target_id, cluster_ids, query,
                 date_from, date_to, color, tag, limit, cursor, include_guide):
    generated = datetime.now(timezone.utc)
    generated_ms = int(generated.timestamp() * 1000)
    from_ms, to_ms = _date_millis(date_from), _date_millis(date_to, end=True)
    if from_ms is not None and to_ms is not None and from_ms > to_ms:
        raise ValueError("dateFrom must not be later than dateTo")
    selected_ids = set(cluster_ids) if cluster_ids is not None else None
    needle = _norm(query) if query else None
    tag_needle = _norm(tag) if tag else None
    normalized_color = _review_color(color) if color else None
    matches = []
    workspace_ids = []
    for workspace in list_workspaces(store, owner):
        if workspace_id and workspace.id != workspace_id:
            continue
        workspace_ids.append(workspace.id)
        for doc_id in sorted(workspace.doc_ids):
            if document_id and document_id != doc_id:
                continue
            document = workspace.documents.get(doc_id, {})
            doc_title = str(document.get("title") or workspace.root.get("title") or doc_id)
            clusters_for_doc = cached_clusters(store, owner, doc_id=doc_id)
            possible_targets = {f"board:{doc_id}", *(cluster.target_id for cluster in clusters_for_doc)}
            if target_id:
                if target_id not in possible_targets:
                    continue
                possible_targets = {target_id}
            for current_target in sorted(possible_targets):
                canvas = Canvas(store, owner, current_target)
                annotations = live_entities(store, owner, ("annotations",), doc_id=doc_id,
                                            target_id=current_target).get("annotations", ())
                visible_annotations = [value for _, _, value in annotations if canvas.visible_to_caller(value)]
                for cluster in (cluster for cluster in clusters_for_doc if cluster.target_id == current_target):
                    if not all(canvas.visible_to_caller(stroke) for stroke in cluster.strokes):
                        continue
                    if selected_ids is not None and cluster.cluster_id not in selected_ids:
                        continue
                    created_at = min((s.get("createdAt", 0) for s in cluster.strokes
                                      if type(s.get("createdAt", 0)) is int), default=0)
                    updated_at = max((s.get("updatedAt", 0) for s in cluster.strokes
                                      if type(s.get("updatedAt", 0)) is int), default=cluster.updated_at)
                    if from_ms is not None and created_at < from_ms or to_ms is not None and created_at > to_ms:
                        continue
                    colors = [_color(stroke.get("color")) for stroke in cluster.strokes]
                    counts = {value: colors.count(value) for value in set(colors)}
                    dominant = max(counts, key=counts.get) if counts else "dark"
                    transcription = cluster.transcription() or {}
                    texts, latex_values = [], []
                    annotation_labels = []
                    for stroke in cluster.strokes:
                        for key in ("label", "annotationLabel"):
                            if stroke.get(key):
                                annotation_labels.append(str(stroke[key]))
                        trans = stroke.get("transcription")
                        if isinstance(trans, dict):
                            if trans.get("text"):
                                texts.append(str(trans["text"]))
                            if trans.get("latex"):
                                latex_values.append(str(trans["latex"]))
                    if transcription.get("text"):
                        texts.append(str(transcription["text"]))
                    if transcription.get("latex"):
                        latex_values.append(str(transcription["latex"]))
                    raw_text = " ".join(dict.fromkeys(texts))
                    raw_latex = " ".join(dict.fromkeys(latex_values))
                    if normalized_color and normalized_color not in colors:
                        continue
                    for annotation in visible_annotations:
                        raw_box = annotation.get("bbox")
                        if not isinstance(raw_box, dict):
                            continue
                        annotation_box = (raw_box.get("minX", raw_box.get("x1", raw_box.get("x", 0))),
                                          raw_box.get("minY", raw_box.get("y1", raw_box.get("y", 0))),
                                          raw_box.get("maxX", raw_box.get("x2", raw_box.get("x", 0) + raw_box.get("width", 0))),
                                          raw_box.get("maxY", raw_box.get("y2", raw_box.get("y", 0) + raw_box.get("height", 0))))
                        if _intersects(annotation_box, cluster.bbox):
                            for key in ("label", "text", "title"):
                                if annotation.get(key):
                                    annotation_labels.append(str(annotation[key]))
                    searchable = _norm(f"{raw_text} {raw_latex} {' '.join(colors)} {' '.join(annotation_labels)}")
                    if needle and needle not in searchable:
                        continue
                    if tag_needle and tag_needle not in searchable:
                        continue
                    bbox = _bbox(cluster.bbox)
                    deep_link = (f"folvencanvas://workspace/{workspace.id}/board/{doc_id}#{cluster.cluster_id}"
                                 if current_target == f"board:{doc_id}" else
                                 f"folvencanvas://workspace/{workspace.id}/target/{current_target}#{cluster.cluster_id}")
                    base = created_at if created_at > 0 else generated_ms
                    schedule = []
                    for stage, interval in enumerate((1, 3, 7, 14), 1):
                        due = datetime.fromtimestamp(base / 1000, timezone.utc) + timedelta(days=interval)
                        schedule.append({"intervalDays": interval, "stage": stage,
                                         "dueDate": due.isoformat().replace("+00:00", "Z")})
                    matches.append({"clusterId": cluster.cluster_id, "workspaceId": workspace.id, "docId": doc_id,
                                    "docTitle": frame_untrusted_text(doc_title), "canvasTargetId": current_target,
                                    "deepLink": deep_link,
                                    "sourceAnchor": {"workspaceId": workspace.id, "docId": doc_id,
                                                     "canvasTargetId": current_target, "clusterId": cluster.cluster_id,
                                                     "bbox": bbox},
                                    "bbox": bbox, "dominantColor": dominant, "strokeCount": len(cluster.strokes),
                                    "text": frame_untrusted_text(raw_text),
                                    "latex": frame_untrusted_text(raw_latex),
                                    "confidence": transcription.get("confidence"), "createdAt": created_at,
                                    "updatedAt": updated_at, "suggestedReviewSchedule": schedule})
    matches.sort(key=lambda item: (item["workspaceId"], item["docId"], item["createdAt"], item["clusterId"]))
    offset = 0
    if cursor:
        if not cursor.isdigit():
            raise ValueError("Invalid review-pack cursor")
        offset = int(cursor)
    items = matches[offset:offset + limit]
    end = offset + len(items)
    workspace_values = sorted(set(workspace_ids))
    return {"packVersion": "1.0", "schemaVersion": "1.0",
            "generatedAt": generated.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
            "workspaceId": workspace_values[0] if len(workspace_values) == 1 else None,
            "workspaceIds": workspace_values,
            "filters": {"workspaceId": workspace_id, "documentId": document_id,
                        "canvasTargetId": target_id, "clusterIds": cluster_ids, "query": query,
                        "dateFrom": date_from, "dateTo": date_to, "color": normalized_color, "tag": tag},
            "totalItems": len(matches), "items": items,
            "nextCursor": str(end) if end < len(matches) else None,
            "handoff": {"tool": "daily_create_task", "contract":
                        {"title": "Review canvas cluster", "dueDate": "items[].suggestedReviewSchedule[].dueDate",
                         "sourceAnchor": "items[].sourceAnchor", "deepLink": "items[].deepLink"},
                        **({"createReviewBoardGuide": {"tools": ["manage_document", "author_diagram", "manage_links"],
                                                       "spatialLinks": "link review items bidirectionally to source anchors"}}
                           if include_guide else {})},
            "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}


def query_outline(operation: Literal["outline", "search", "review_pack"] = "outline", canvasTargetId: Id | None = None,
                  documentId: Id | None = None, workspaceId: Id | None = None, bbox: Box | None = None,
                  cursor: str | None = None, limit: Annotated[int, Field(ge=1, le=100)] = 16,
                  budgetTokens: Annotated[int, Field(ge=64, le=20000)] = 2000, includePreview: bool = False,
                  query: Annotated[str, Field(min_length=1, max_length=1000)] | None = None,
                  clusterIds: list[Id] | None = None, dateFrom: str | int | None = None,
                  dateTo: str | int | None = None, color: str | None = None, tag: str | None = None,
                  includeReviewBoardGuide: bool = False) -> dict:
    """Return a paginated semantic board outline or search accessible boards."""
    with session() as (store, owner):
        if operation == "search":
            if query is None:
                raise ValueError("search requires query")
            return _search(store, owner, query, workspaceId, documentId, limit, cursor)
        if operation == "review_pack":
            return _review_pack(store, owner, workspaceId, documentId, canvasTargetId, clusterIds,
                                query, dateFrom, dateTo, color, tag, limit, cursor, includeReviewBoardGuide)
        if canvasTargetId is None:
            if documentId is None:
                raise ValueError("outline requires canvasTargetId or documentId")
            canvasTargetId = f"board:{documentId}"
        canvas = Canvas(store, owner, canvasTargetId)
        if workspaceId is not None and workspace_for_target(store, owner, canvasTargetId).id != workspaceId:
            raise ValueError("canvasTargetId is outside workspaceId")
        box = box_value(bbox)
        if isinstance(box, list):
            if len(box) != 4:
                raise ValueError("bbox must contain four coordinates")
            box = dict(zip(("minX", "minY", "maxX", "maxY"), box))
        elif isinstance(box, dict) and not all(key in box for key in ("minX", "minY", "maxX", "maxY")):
            box = {"minX": box.get("x", box.get("x1")), "minY": box.get("y", box.get("y1")),
                   "maxX": box.get("x2", box.get("x", 0) + box.get("width", 0)),
                   "maxY": box.get("y2", box.get("y", 0) + box.get("height", 0))}
        return _outline(store, owner, canvas, box, cursor, limit, budgetTokens, includePreview)
