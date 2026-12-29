"""Declarative diagram planning and atomic authoring on the caller's AI layer."""

from collections import OrderedDict
from copy import deepcopy
import hashlib
import json
import time
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict

from server.app.services.acl_service import PermissionDeniedError
from server.app.services.spatial_index import normalize_bbox
from server.app.services.sync_service import ConflictError
from ..ink_render import shape_paths
from ..ink_store import append_operations, as_bbox, cached_clusters, make_operation, millis
from .common import Box, Canvas, Id, UNTRUSTED_CONTENT_NOTICE, ai_layer, box_value, session
from .elements import _ensure_ai_layer


class DiagramItem(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    id: str | None = None
    title: str | None = None
    label: str | None = None
    text: str | None = None
    content: str | None = None
    markdown: str | None = None
    latex: str | None = None
    targetClusterId: str | None = None
    targetRef: Box | str | None = None
    bbox: Box | None = None
    parentId: str | None = None
    color: str | None = None
    width: float | None = None
    height: float | None = None
    preferredSide: Literal["closest", "right", "below", "above", "left", "margin", "bottom"] | None = None
    columns: list[str] | None = None
    cells: list[str] | None = None
    linkBack: bool = False


class DiagramEdge(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    fromId: Id
    toId: Id
    label: str | None = None
    color: str | None = None
    directed: bool = True


_PLANS = OrderedDict()
_PLAN_TTL = 600
_PLAN_LIMIT = 128


def _box(value):
    if value is None:
        return None
    if isinstance(value, str):
        return None
    bounds = normalize_bbox(box_value(value))
    return bounds["x"], bounds["y"], bounds["x2"], bounds["y2"]


def _overlap(left, right):
    return left[0] < right[2] and left[2] > right[0] and left[1] < right[3] and left[3] > right[1]


def _text(item):
    value = item.content or item.markdown or item.text or item.title or item.label or ""
    if item.latex and item.latex not in value:
        value = f"{value}\n\n$$\n{item.latex}\n$$" if value else f"$$\n{item.latex}\n$$"
    return value


def _stroke(target, layer, start, end, stamp, color, kind="arrow", width=2, **extra):
    x1, y1 = start
    x2, y2 = end
    shape = {"kind": kind, "x1": x1, "y1": y1, "x2": x2, "y2": y2,
             "fillMode": "stroke", "strokeColor": color, "fillColor": color,
             "strokeWidth": width, "opacity": 1, "maskReveal": False, "revealed": False, **extra}
    vertices = [point for path in shape_paths(shape) for point in path]
    xs, ys = zip(*vertices)
    return {"id": uuid4().hex, "targetId": target, "layerId": layer,
            "brush": {"id": "ink-gel", "name": "Gel", "kind": "gel", "color": color,
                      "size": width, "opacity": 1, "smoothing": 0},
            "points": [{"x": x, "y": y, "pressure": .5, "tiltX": 0, "tiltY": 0, "timestamp": stamp}
                       for x, y in vertices],
            "bbox": as_bbox((min(xs) - width / 2, min(ys) - width / 2,
                             max(xs) + width / 2, max(ys) + width / 2)),
            "shape": shape, "cluster_id": None, "dirty": False, "createdAt": stamp, "updatedAt": stamp}


def _frame(target, layer, rect, stamp, color, width=2):
    x1, y1, x2, y2 = rect
    return _stroke(target, layer, (x1, y1), (x2, y2), stamp, color, "rounded-rect", width,
                   fillMode="stroke", cornerRadius=12)


def _note(target, layer, rect, stamp, content, latex=None):
    x, y, right, bottom = rect
    value = {"id": uuid4().hex, "targetId": target, "layerId": layer, "content": content,
             "x": x, "y": y, "width": right - x, "height": bottom - y,
             "bbox": as_bbox(rect), "collapsed": False, "createdAt": stamp, "updatedAt": stamp}
    if latex:
        value["latex"] = latex
    return value


def _allocate(spatial_index, target, requests, reserve, auto_place):
    spaces = []
    for offset in range(0, len(requests), 32):
        part = requests[offset:offset + 32]
        result = spatial_index.find_open_spaces(target, part, reserve_rects=reserve)
        if result["unplacedIndices"]:
            raise ValueError("Unable to place all diagram elements without collisions")
        by_index = {item["index"]: item["bbox"] for item in result["spaces"]}
        spaces.extend(_box(by_index[index_key]) for index_key in range(len(part)) if index_key in by_index)
        reserve.extend(spaces[-len(part):])
    return spaces


def _make_plan(canvas, layer, kind, items, edges, title, bounds, auto_place, direction, gap, margin, store):
    if len(items) > 64:
        raise ValueError("Diagram plans support at most 64 items")
    stamp = millis()
    operations, placed, reserve = [], [], []
    spatial_index = canvas.index()
    ids = [item.id or f"item-{index + 1}" for index, item in enumerate(items)]
    if len(set(ids)) != len(ids):
        raise ValueError("Diagram item ids must be unique")
    target_boxes = {}
    clusters = sorted(
        (cluster for cluster in cached_clusters(store, canvas.owner, doc_id=canvas.doc_id, target_id=canvas.target)
         if all(canvas.visible_to_caller(stroke) for stroke in cluster.strokes)),
        key=lambda c: (c.bbox[1], c.bbox[0], c.cluster_id),
    )
    cluster_map = {cluster.cluster_id: cluster for cluster in clusters}
    for index, item in enumerate(items):
        key = item.targetClusterId or (item.targetRef if isinstance(item.targetRef, str) else None)
        if key and key.startswith("[C") and key.endswith("]") and key[2:-1].isdigit():
            key = clusters[int(key[2:-1]) - 1].cluster_id if int(key[2:-1]) <= len(clusters) else key
        if key in cluster_map:
            target_boxes[ids[index]] = tuple(cluster_map[key].bbox)
        else:
            target_boxes[ids[index]] = _box(item.bbox or (item.targetRef if not isinstance(item.targetRef, str) else None))
    if kind == "callout_arrows":
        requests = []
        for index, item in enumerate(items):
            width, height = item.width or 220, item.height or 120
            requests.append({"width": width, "height": height, "near": as_bbox(target_boxes[ids[index]]) if target_boxes[ids[index]] else None,
                             "preferredSide": item.preferredSide or "closest", "margin": margin})
        boxes = _allocate(spatial_index, canvas.target, requests, reserve, auto_place) if requests else []
        for item, key, rect in zip(items, ids, boxes):
            content = _text(item)
            note = _note(canvas.target, layer, rect, stamp, content, item.latex)
            operations.append(make_operation(canvas.doc_id, "notes", note["id"], stamp, note))
            placed.append({"id": note["id"], "kind": "note", "bbox": as_bbox(rect)})
            target_box = target_boxes[key]
            if target_box:
                a, b = rect, target_box
                dx = (b[0] + b[2] - a[0] - a[2]) / 2
                dy = (b[1] + b[3] - a[1] - a[3]) / 2
                if abs(dx) >= abs(dy):
                    start = (a[2], (a[1] + a[3]) / 2) if dx >= 0 else (a[0], (a[1] + a[3]) / 2)
                    end = (b[0], (b[1] + b[3]) / 2) if dx >= 0 else (b[2], (b[1] + b[3]) / 2)
                else:
                    start = ((a[0] + a[2]) / 2, a[3]) if dy >= 0 else ((a[0] + a[2]) / 2, a[1])
                    end = ((b[0] + b[2]) / 2, b[1]) if dy >= 0 else ((b[0] + b[2]) / 2, b[3])
                stroke = _stroke(canvas.target, layer, start, end, stamp, item.color or "#db2828")
                operations.append(make_operation(canvas.doc_id, "strokes", stroke["id"], stamp, stroke))
                placed.append({"id": stroke["id"], "kind": "stroke", "bbox": stroke["bbox"]})
                if item.linkBack:
                    link_id = uuid4().hex
                    link = {"id": link_id, "workspaceId": canvas.workspace, "kind": "link", "createdAt": stamp,
                            "layerId": layer, "label": item.title or item.label or "",
                            "from": {"kind": "note", "targetId": canvas.target, "docId": canvas.doc_id, "bbox": as_bbox(rect)},
                            "to": {"kind": "canvas-selection", "targetId": canvas.target, "docId": canvas.doc_id, "bbox": as_bbox(target_box)}}
                    operations.append(make_operation(canvas.workspace, "spatialLinks", link_id, stamp, link))
    elif kind == "section_frames":
        boxes = []
        for index, item in enumerate(items):
            target_box = target_boxes[ids[index]]
            if target_box:
                boxes.append((target_box[0] - margin, target_box[1] - margin, target_box[2] + margin, target_box[3] + margin))
            else:
                boxes.append(None)
        needs = [index for index, rect in enumerate(boxes) if rect is None]
        spaces = _allocate(spatial_index, canvas.target, [{"width": items[i].width or 320, "height": items[i].height or 220,
                                    "near": as_bbox(_box(bounds)) if bounds else None,
                                    "preferredSide": "closest", "margin": margin} for i in needs], reserve, auto_place) if needs else []
        for idx, rect in zip(needs, spaces):
            boxes[idx] = rect
        for idx, (item, rect) in enumerate(zip(items, boxes)):
            stroke = _frame(canvas.target, layer, rect, stamp, item.color or "#246bfd")
            operations.append(make_operation(canvas.doc_id, "strokes", stroke["id"], stamp, stroke))
            reserve.append(rect)
            header_req = [{"width": min(300, rect[2] - rect[0]), "height": 48, "near": as_bbox(rect),
                           "preferredSide": "above", "margin": 4}]
            header = _allocate(spatial_index, canvas.target, header_req, reserve, True)[0]
            note = _note(canvas.target, layer, header, stamp, item.title or item.label or f"Section {idx + 1}")
            operations.extend((make_operation(canvas.doc_id, "notes", note["id"], stamp, note),))
            placed.extend(({"id": stroke["id"], "kind": "stroke", "bbox": stroke["bbox"]},
                           {"id": note["id"], "kind": "note", "bbox": note["bbox"]}))
    else:
        widths = [item.width or 220 for item in items]
        heights = [item.height or 120 for item in items]
        if kind == "flowchart":
            cols = len(items) if direction == "LR" else 1
        elif kind == "mindmap":
            cols = max(1, min(len(items) or 1, 3))
        else:
            cols = max(1, min(len(items) or 1, 3))
        rows = (len(items) + cols - 1) // cols
        parents = {}
        if kind == "mindmap":
            for item, key in zip(items, ids):
                if item.parentId:
                    parents[key] = item.parentId
            for edge in edges or []:
                parents[edge.toId] = edge.fromId
            if not parents and ids:
                parents.update({key: ids[0] for key in ids[1:]})
            depths = {}
            for key in ids:
                trail = set()
                current, depth = key, 0
                while current in parents:
                    if current in trail:
                        raise ValueError("Mindmap parent relationships cannot contain cycles")
                    trail.add(current)
                    current = parents[current]
                    if current not in ids:
                        raise ValueError("Mindmap parentId references an unknown item")
                    depth += 1
                depths[key] = depth
            levels = max(depths.values(), default=0) + 1
            if direction == "TB":
                level_items = [[index for index, key in enumerate(ids) if depths[key] == level]
                               for level in range(levels)]
                region_width = max((sum(widths[index] for index in group) + gap * max(0, len(group) - 1)
                                    for group in level_items), default=1)
                region_height = sum(max((heights[index] for index in group), default=1)
                                    for group in level_items) + gap * max(0, levels - 1)
            else:
                level_items = [[index for index, key in enumerate(ids) if depths[key] == level]
                               for level in range(levels)]
                region_width = sum(max((widths[index] for index in group), default=1)
                                   for group in level_items) + gap * max(0, levels - 1)
                region_height = max((sum(heights[index] for index in group) + gap * max(0, len(group) - 1)
                                     for group in level_items), default=1)
        else:
            level_items = []
            region_width = sum(widths[index] for index in range(min(cols, len(items)))) + gap * max(0, min(cols, len(items)) - 1)
            region_height = sum(max(heights[index * cols:(index + 1) * cols]) for index in range(rows)) + gap * max(0, rows - 1)
        region_req = [{"width": max(region_width, 1), "height": max(region_height, 1),
                       "near": as_bbox(_box(bounds)) if bounds else None,
                       "preferredSide": "closest", "margin": margin}] if items else []
        region = _allocate(spatial_index, canvas.target, region_req, reserve, auto_place)[0] if region_req else None
        boxes = []
        if region and kind == "mindmap":
            origin_x, origin_y = region[0], region[1]
            boxes = [None] * len(items)
            if direction == "TB":
                y = origin_y
                for group in level_items:
                    row_width = sum(widths[index] for index in group) + gap * max(0, len(group) - 1)
                    x = origin_x + (region_width - row_width) / 2
                    row_height = max((heights[index] for index in group), default=1)
                    for index in group:
                        boxes[index] = (x, y, x + widths[index], y + heights[index])
                        x += widths[index] + gap
                    y += row_height + gap
            else:
                x = origin_x
                for group in level_items:
                    col_width = max((widths[index] for index in group), default=1)
                    col_height = sum(heights[index] for index in group) + gap * max(0, len(group) - 1)
                    y = origin_y + (region_height - col_height) / 2
                    for index in group:
                        boxes[index] = (x, y, x + widths[index], y + heights[index])
                        y += heights[index] + gap
                    x += col_width + gap
        elif region:
            origin_x, origin_y = region[0], region[1]
            y = origin_y
            for row in range(rows):
                row_items = range(row * cols, min((row + 1) * cols, len(items)))
                x = origin_x
                row_height = max(heights[index] for index in row_items)
                for index in row_items:
                    boxes.append((x, y, x + widths[index], y + heights[index]))
                    x += widths[index] + gap
                y += row_height + gap
        for item, key, rect in zip(items, ids, boxes):
            content = _text(item)
            if kind == "comparison_table":
                content = content or " | ".join(item.columns or item.cells or [])
            note = _note(canvas.target, layer, rect, stamp, content, item.latex)
            operations.append(make_operation(canvas.doc_id, "notes", note["id"], stamp, note))
            placed.append({"id": note["id"], "kind": "note", "bbox": note["bbox"]})
        if kind == "comparison_table" and boxes:
            outer = (min(box[0] for box in boxes) - margin, min(box[1] for box in boxes) - margin,
                     max(box[2] for box in boxes) + margin, max(box[3] for box in boxes) + margin)
            stroke = _frame(canvas.target, layer, outer, stamp, "#246bfd")
            operations.append(make_operation(canvas.doc_id, "strokes", stroke["id"], stamp, stroke))
            placed.append({"id": stroke["id"], "kind": "stroke", "bbox": stroke["bbox"]})
        if kind in {"flowchart", "mindmap"}:
            edge_list = edges or []
            if not edge_list and kind == "flowchart":
                edge_list = [DiagramEdge(fromId=ids[i], toId=ids[i + 1]) for i in range(len(ids) - 1)]
            if not edge_list and kind == "mindmap":
                parent_edges = [DiagramEdge(fromId=item.parentId, toId=key)
                                for item, key in zip(items, ids) if item.parentId]
                edge_list = parent_edges or ([DiagramEdge(fromId=ids[0], toId=ids[i])
                                              for i in range(1, len(ids))] if ids else [])
            box_by_id = dict(zip(ids, boxes))
            for edge in edge_list:
                if edge.fromId not in box_by_id or edge.toId not in box_by_id:
                    raise ValueError("Diagram edge references an unknown item")
                a, b = box_by_id[edge.fromId], box_by_id[edge.toId]
                start = ((a[0] + a[2]) / 2, a[3]) if direction == "TB" else (a[2], (a[1] + a[3]) / 2)
                end = ((b[0] + b[2]) / 2, b[1]) if direction == "TB" else (b[0], (b[1] + b[3]) / 2)
                stroke = _stroke(canvas.target, layer, start, end, stamp, edge.color or "#246bfd",
                                 kind="arrow" if edge.directed else "line")
                operations.append(make_operation(canvas.doc_id, "strokes", stroke["id"], stamp, stroke))
                placed.append({"id": stroke["id"], "kind": "stroke", "bbox": stroke["bbox"], "label": edge.label})
    if title and kind not in {"section_frames"}:
        anchor = _box(bounds) if bounds else (boxes[0] if "boxes" in locals() and boxes else (0, 0, 240, 120))
        req = [{"width": 280, "height": 48, "near": as_bbox(anchor), "preferredSide": "above", "margin": margin}]
        header = _allocate(spatial_index, canvas.target, req, reserve, auto_place)[0]
        note = _note(canvas.target, layer, header, stamp, title)
        operations.append(make_operation(canvas.doc_id, "notes", note["id"], stamp, note))
        placed.append({"id": note["id"], "kind": "note", "bbox": note["bbox"]})
    if len(operations) > 256:
        raise ValueError("Diagram plan exceeds 256 generated operations")
    return operations, placed


def author_diagram(canvasTargetId: Id, mode: Literal["dry_run", "commit"] = "dry_run",
                   kind: Literal["callout_arrows", "section_frames", "mindmap", "flowchart", "comparison_table", "formula_cards"] = "callout_arrows",
                   title: str | None = None, items: list[DiagramItem] | None = None,
                   edges: list[DiagramEdge] | None = None, bounds: Box | None = None,
                   autoPlace: bool = True, direction: Literal["TB", "LR"] = "TB", gap: float = 24,
                   margin: float = 20, layerId: Id | None = None, includePreview: bool = False,
                   baseVersion: int | None = None, planId: Id | None = None, planHash: str | None = None) -> dict:
    """Plan or atomically commit editable notes, strokes and links for a diagram."""
    if gap < 0 or margin < 0:
        raise ValueError("gap and margin must be nonnegative")
    if mode == "commit" and (not planId or not planHash or baseVersion is None):
        raise ValueError("commit requires planId, planHash, and baseVersion")
    with session(write=mode == "commit") as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=True)
        store.sync_service.assert_mcp_session(store.execute, store.actor)
        layer = ai_layer(store)
        if layerId is not None and layerId != layer:
            raise PermissionDeniedError("author_diagram can only write to the caller's AI layer")
        if mode == "commit":
            now = time.monotonic()
            for key in [key for key, value in _PLANS.items() if now - value["createdAt"] > _PLAN_TTL]:
                _PLANS.pop(key, None)
            plan = _PLANS.get(planId)
            if not plan or planHash != plan["planHash"]:
                raise ValueError("Unknown, expired, or mismatched diagram plan")
            if plan["actor"] != store.actor.user_id or plan["tokenHash"] != store.actor.token_hash or plan["target"] != canvasTargetId:
                raise PermissionDeniedError("Diagram plan belongs to another actor or canvas")
            if plan["baseVersion"] != baseVersion:
                raise ValueError("Diagram plan baseVersion mismatch")
            if canvas.cursor != baseVersion:
                raise ConflictError(canvasTargetId, baseVersion, canvas.cursor, None)
            operations = deepcopy(plan["operations"])
            _ensure_ai_layer(canvas, operations)
            for operation in operations:
                operation.update(batchId=plan["batchId"], baseVersion=baseVersion)
            cursors = append_operations(store, owner, operations)
            _PLANS.pop(planId, None)
            return {"mode": "commit", "kind": plan["kind"], "planId": planId, "planHash": planHash,
                    "baseVersion": baseVersion, "batchId": plan["batchId"], "layerId": layer,
                    "entityCount": len(operations), "elementIds": [op["entityId"] for op in operations],
                    "cursor": cursors[-1] if cursors else canvas.cursor, "cursors": cursors,
                    "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}
        if baseVersion is not None and baseVersion != canvas.cursor:
            raise ConflictError(canvasTargetId, baseVersion, canvas.cursor, None)
        operations, placed = _make_plan(canvas, layer, kind, items or [], edges or [], title, bounds,
                                        autoPlace, direction, gap, margin, store)
        canonical = {"target": canvasTargetId, "baseVersion": canvas.cursor, "kind": kind,
                     "entities": operations}
        plan_hash = hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
        plan_id, batch = "dp_" + uuid4().hex[:16], "b_diagram_" + uuid4().hex
        for operation in operations:
            operation.update(batchId=batch, baseVersion=canvas.cursor)
        _PLANS[plan_id] = {"createdAt": time.monotonic(), "planHash": plan_hash, "actor": store.actor.user_id,
                           "tokenHash": store.actor.token_hash, "target": canvasTargetId,
                           "baseVersion": canvas.cursor, "batchId": batch, "operations": operations, "kind": kind}
        while len(_PLANS) > _PLAN_LIMIT:
            _PLANS.popitem(last=False)
        counts = {}
        for operation in operations:
            counts[operation["collection"]] = counts.get(operation["collection"], 0) + 1
        result = {"mode": "dry_run", "kind": kind, "planId": plan_id, "planHash": plan_hash,
                  "baseVersion": canvas.cursor, "batchId": batch, "layerId": layer, "entityCount": len(operations),
                  "countsByCollection": counts, "placedElements": placed,
                  "summary": f"Plan {len(operations)} entities for {kind}.",
                  "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}
        if includePreview:
            from .layout import _preview
            preview_boxes = []
            for item in placed:
                box = normalize_bbox(item["bbox"])
                coords = [box["x"], box["y"], box["x2"], box["y2"]]
                preview_boxes.append({"before": coords, "after": coords})
            result["png_base64"] = _preview(preview_boxes)
        return result
