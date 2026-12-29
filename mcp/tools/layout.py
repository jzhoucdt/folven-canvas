"""Two-phase, bounded layout plans for canvas strokes."""

from collections import OrderedDict
from base64 import b64encode
from copy import deepcopy
import hashlib
from io import BytesIO
import json
import time
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict

from server.app.services.acl_service import PermissionDeniedError
from server.app.stroke_codec import translate_compact_points
from server.app.services.spatial_index import element_bbox
from ..ink_store import cached_clusters, create_workspace_snapshot, entity_timestamp, make_operation, millis, resolve_workspace
from .common import Box, Canvas, Id, UNTRUSTED_CONTENT_NOTICE, box_value, session


class ClusterMove(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    clusterId: Id
    dx: float | None = None
    dy: float | None = None
    targetX: float | None = None
    targetY: float | None = None

_PLANS = OrderedDict()
_PLAN_TTL = 600
_PLAN_LIMIT = 128


def _normalize_box(box):
    if not box:
        return None
    if isinstance(box, list):
        if len(box) != 4:
            raise ValueError("Expected four box coordinates")
        x1, y1, x2, y2 = box
    else:
        box = box_value(box)
        x1 = box.get("x1", box.get("minX", box.get("x")))
        y1 = box.get("y1", box.get("minY", box.get("y")))
        x2 = box.get("x2", box.get("maxX", (x1 or 0) + (box.get("width") or 0)))
        y2 = box.get("y2", box.get("maxY", (y1 or 0) + (box.get("height") or 0)))
    if None in (x1, y1, x2, y2) or x2 < x1 or y2 < y1:
        raise ValueError("Invalid regionBbox")
    return float(x1), float(y1), float(x2), float(y2)


def _translated(value, dx, dy):
    result = deepcopy(value)
    if result.get("compactPoints") is not None:
        dx, dy = translate_compact_points(result["compactPoints"], dx, dy)
    if result.get("points"):
        result["points"] = [{**point, "x": point["x"] + dx, "y": point["y"] + dy}
                            for point in result["points"]]
    def translate_geometry(item):
        if isinstance(item, dict):
            shifted = {}
            for key, child in item.items():
                delta = (dx if key in {"x", "x1", "x2", "minX", "maxX"} else
                         dy if key in {"y", "y1", "y2", "minY", "maxY"} else 0)
                shifted[key] = child + delta if delta and isinstance(child, (int, float)) else translate_geometry(child)
            return shifted
        if isinstance(item, list):
            return [translate_geometry(child) for child in item]
        return item

    for key in ("bbox", "shape", "snappedShape", "rulerSnap", "transcription"):
        if isinstance(result.get(key), dict):
            result[key] = translate_geometry(result[key])
    return result


def _expire_plans(now):
    expired = [key for key, value in _PLANS.items() if now - value["createdAt"] > _PLAN_TTL]
    for key in expired:
        _PLANS.pop(key, None)
    while len(_PLANS) > _PLAN_LIMIT:
        _PLANS.popitem(last=False)


def _preview(boxes):
    from PIL import Image, ImageDraw

    extents = [coordinate for item in boxes for side in (item["before"], item["after"]) for coordinate in side]
    if not extents:
        extents = [0, 0, 1, 1]
    left, top = min(extents[::2]), min(extents[1::2])
    right, bottom = max(extents[::2]), max(extents[1::2])
    scale = min(560 / max(right - left, 1), 360 / max(bottom - top, 1))
    image = Image.new("RGB", (600, 400), "white")
    draw = ImageDraw.Draw(image)
    draw.text((18, 10), "Before / after", fill="#202124")
    for item in boxes:
        for bounds, color in ((item["before"], "#9aa0a6"), (item["after"], "#246bfd")):
            x1, y1, x2, y2 = bounds
            rectangle = (20 + (x1 - left) * scale, 28 + (y1 - top) * scale,
                         20 + (x2 - left) * scale, 28 + (y2 - top) * scale)
            draw.rectangle(rectangle, outline=color, width=2)
    output = BytesIO()
    image.save(output, format="PNG")
    return b64encode(output.getvalue()).decode("ascii")


def arrange_layout(
    canvasTargetId: Id,
    mode: Literal["dry_run", "commit"] = "dry_run",
    action: Literal["move_clusters", "align", "stack", "pack_columns", "tidy_region", "group_into_sections"] = "pack_columns",
    clusterIds: list[Id] | None = None,
    groups: list[list[Id]] | None = None,
    moves: list[ClusterMove] | None = None,
    regionBbox: Box | None = None,
    alignEdge: Literal["left", "right", "top", "bottom", "center_x", "center_y"] = "left",
    direction: Literal["vertical", "horizontal"] = "vertical",
    gap: float = 24,
    columnGap: float = 48,
    maxColumns: int = 3,
    padding: float = 24,
    includeUnreadable: bool = False,
    includePreview: bool = False,
    baseVersion: int | None = None,
    planId: Id | None = None,
    planHash: str | None = None,
) -> dict:
    """Preview a deterministic cluster layout, then atomically commit it with a restore point."""
    if mode == "commit" and (not planId or not planHash or baseVersion is None):
        raise ValueError("commit requires planId, planHash, and baseVersion")
    if maxColumns < 1 or min(gap, columnGap, padding) < 0:
        raise ValueError("Layout columns must be positive and spacing cannot be negative")
    with session(write=mode == "commit") as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId, write=True)
        store.sync_service.assert_mcp_session(store.execute, store.actor, layout_operation=True)
        if mode == "commit":
            now = time.monotonic()
            _expire_plans(now)
            plan = _PLANS.get(planId)
            if not plan or planHash != plan["planHash"]:
                raise ValueError("Unknown, expired, or mismatched layout plan")
            if (plan["actor"] != store.actor.user_id or plan["tokenHash"] != store.actor.token_hash
                    or plan["target"] != canvasTargetId or plan["baseVersion"] != baseVersion):
                raise PermissionDeniedError("Layout plan belongs to another actor or canvas")
            if canvas.cursor != baseVersion:
                from server.app.services.sync_service import ConflictError
                raise ConflictError(canvasTargetId, baseVersion, canvas.cursor, None)
            workspace = resolve_workspace(store, owner, workspace_id=canvas.workspace)
            batch_id = plan["batchId"]
            snapshot = create_workspace_snapshot(store, owner, workspace, tool="arrange_layout",
                                                 manual_label=batch_id, persist=False)
            snapshot_op = make_operation(workspace.id, "workspaceSnapshots", snapshot["id"],
                                          snapshot["createdAt"], snapshot)
            snapshot_op["batchId"] = f"b_layout_snapshot_{batch_id.removeprefix('b_layout_')}"
            operations = deepcopy(plan["operations"])
            cursors = store.sync_service.apply_layout_batch(
                [snapshot_op, *operations], store.actor, publish=False,
                pending_publications=store.pending_publications,
            )
            _PLANS.pop(planId, None)
            return {"mode": "commit", "planId": planId, "planHash": planHash, "baseVersion": baseVersion,
                    "batchId": batch_id, "restoreSnapshotId": snapshot["id"], "movedClusters": plan["movedClusters"],
                    "movedStrokes": plan["movedStrokes"], "cursorCount": len(cursors),
                    "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}

        if baseVersion is not None and baseVersion != canvas.cursor:
            from server.app.services.sync_service import ConflictError
            raise ConflictError(canvasTargetId, baseVersion, canvas.cursor, None)
        canvas_ops = list(canvas.operations())
        compact_strokes = {
            operation["entityId"]: operation.get("value")
            for operation in canvas_ops
            if operation.get("collection") == "strokes" and isinstance(operation.get("value"), dict)
        }
        clusters = [cluster for cluster in cached_clusters(store, owner, doc_id=canvas.doc_id, target_id=canvas.target)]
        for cluster in clusters:
            cluster.strokes = [compact_strokes.get(stroke["id"], stroke) for stroke in cluster.strokes]
        clusters.sort(key=lambda item: (item.bbox[1], item.bbox[0], item.cluster_id))
        tags = {f"[C{index}]": cluster.cluster_id for index, cluster in enumerate(clusters, 1)}
        id_to_tag = {cluster_id: tag for tag, cluster_id in tags.items()}
        requested_moves = {tags.get(item.clusterId, item.clusterId): item.model_dump(exclude_none=True)
                           for item in (moves or [])}
        requested = set(clusterIds or [])
        requested.update(tags[value] for value in tuple(requested) if value in tags)
        if groups:
            requested.update(tags.get(member, member) for group in groups for member in group)
        if action == "move_clusters" and requested_moves and not requested:
            requested.update(requested_moves)
        region = _normalize_box(regionBbox)
        chosen = [cluster for cluster in clusters if (not requested or cluster.cluster_id in requested)
                  and (not region or (cluster.bbox[0] <= region[2] and cluster.bbox[2] >= region[0]
                                      and cluster.bbox[1] <= region[3] and cluster.bbox[3] >= region[1]))]
        skipped = []
        usable = []
        for cluster in chosen:
            transcription = cluster.transcription() or {}
            unreadable = bool(transcription.get("unreadable") or
                              (transcription.get("confidence") is not None and transcription["confidence"] < .45))
            if len(cluster.strokes) > 1 and not str(transcription.get("text") or "").strip():
                unreadable = True
            if unreadable and not includeUnreadable:
                skipped.append(cluster.cluster_id)
            else:
                usable.append(cluster)
        if action == "move_clusters" and not requested_moves:
            raise ValueError("move_clusters requires moves")
        translations = {}
        canvas_boxes = [element_bbox(operation.get("value") or {}) for operation in canvas_ops]
        canvas_boxes = [box for box in canvas_boxes if box]
        cursor_x = max((box["x2"] for box in canvas_boxes), default=0) + padding
        cursor_y = min((cluster.bbox[1] for cluster in usable), default=0)
        if action == "tidy_region" and region:
            cursor_x, cursor_y = region[0] + padding, region[1] + padding
        column_height = max(1, (len(usable) + maxColumns - 1) // maxColumns)
        column_width = max((cluster.bbox[2] - cluster.bbox[0] for cluster in usable), default=0)
        for index, cluster in enumerate(usable):
            item = requested_moves.get(cluster.cluster_id) or requested_moves.get(id_to_tag.get(cluster.cluster_id, ""))
            if action == "move_clusters":
                if item is None:
                    continue
                dx = float(item.get("dx", (item.get("targetX", cluster.bbox[0]) - cluster.bbox[0])))
                dy = float(item.get("dy", (item.get("targetY", cluster.bbox[1]) - cluster.bbox[1])))
            elif action == "align":
                anchor = usable[0].bbox
                dx = (anchor[0] - cluster.bbox[0] if alignEdge == "left" else
                      anchor[2] - cluster.bbox[2] if alignEdge == "right" else
                      (anchor[0] + anchor[2] - cluster.bbox[0] - cluster.bbox[2]) / 2 if alignEdge == "center_x" else 0)
                dy = (anchor[1] - cluster.bbox[1] if alignEdge == "top" else
                      anchor[3] - cluster.bbox[3] if alignEdge == "bottom" else
                      (anchor[1] + anchor[3] - cluster.bbox[1] - cluster.bbox[3]) / 2 if alignEdge == "center_y" else 0)
            else:
                if action == "pack_columns":
                    column = index // column_height
                    row = index % column_height
                    unit_x = cursor_x + column * (column_width + columnGap)
                    unit_y = min((item.bbox[1] for item in usable), default=0)
                    for previous in usable[column * column_height:column * column_height + row]:
                        unit_y += previous.bbox[3] - previous.bbox[1] + gap
                    dx, dy = unit_x - cluster.bbox[0], unit_y - cluster.bbox[1]
                else:
                    dx = cursor_x - cluster.bbox[0]
                    dy = cursor_y - cluster.bbox[1]
                if action != "pack_columns" and direction == "vertical":
                    cursor_y += cluster.bbox[3] - cluster.bbox[1] + gap
                elif action != "pack_columns":
                    cursor_x += cluster.bbox[2] - cluster.bbox[0] + gap
            if dx or dy:
                translations[cluster.cluster_id] = (dx, dy)
        for group in groups or []:
            member_ids = [tags.get(member, member) for member in group]
            anchor = next((member for member in member_ids if member in translations), None)
            if anchor is None:
                continue
            offset = translations[anchor]
            for member in member_ids:
                if any(cluster.cluster_id == member for cluster in usable):
                    translations[member] = offset
        moved_ids = set(translations)
        moved_strokes = sum(len(cluster.strokes) for cluster in usable if cluster.cluster_id in moved_ids)
        if len(translations) > 64 or moved_strokes > 20000:
            raise ValueError("Layout plan exceeds blast-radius limits")
        obstacles = [cluster.bbox for cluster in clusters if cluster.cluster_id not in moved_ids]
        moved_stroke_ids = {stroke["id"] for cluster in usable if cluster.cluster_id in moved_ids
                            for stroke in cluster.strokes}
        for operation in canvas_ops:
            if operation.get("collection") == "strokes" and operation.get("entityId") in moved_stroke_ids:
                continue
            box = element_bbox(operation.get("value") or {})
            if box:
                obstacles.append((box["x1"], box["y1"], box["x2"], box["y2"]))

        def overlaps(left, right):
            return left[0] < right[2] and left[2] > right[0] and left[1] < right[3] and left[3] > right[1]

        placed = []
        for cluster in usable:
            if cluster.cluster_id not in translations:
                continue
            dx, dy = translations[cluster.cluster_id]
            box = (cluster.bbox[0] + dx, cluster.bbox[1] + dy, cluster.bbox[2] + dx, cluster.bbox[3] + dy)
            if any(overlaps(box, obstacle) for obstacle in obstacles) or any(overlaps(box, prior) for prior in placed):
                raise ValueError(f"Layout placement collides with existing content for cluster {cluster.cluster_id}")
            placed.append(box)
        by_id = {stroke["id"]: stroke for cluster in usable for stroke in cluster.strokes}
        operations = []
        boxes = []
        timestamp = millis()
        for cluster_id, (dx, dy) in translations.items():
            cluster = next(item for item in usable if item.cluster_id == cluster_id)
            boxes.append({"clusterId": cluster_id, "before": list(cluster.bbox),
                          "after": [cluster.bbox[0] + dx, cluster.bbox[1] + dy,
                                    cluster.bbox[2] + dx, cluster.bbox[3] + dy]})
            for stroke in cluster.strokes:
                moved = _translated(stroke, dx, dy)
                operation_timestamp = max(timestamp, entity_timestamp(timestamp, stroke) + 1)
                operations.append(make_operation(canvas.doc_id, "strokes", stroke["id"], operation_timestamp, moved))
                operations[-1]["batchId"] = "pending"
        canonical = {"targetId": canvasTargetId, "baseVersion": canvas.cursor,
                     "moves": sorted((key, dx, dy) for key, (dx, dy) in translations.items())}
        plan_hash = hashlib.sha256(json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        plan_id = "lp_" + uuid4().hex[:16]
        batch = "b_layout_" + uuid4().hex
        for operation in operations:
            operation["batchId"] = batch
            operation["baseVersion"] = canvas.cursor
        plan = {"createdAt": time.monotonic(), "planHash": plan_hash, "actor": store.actor.user_id,
                "tokenHash": store.actor.token_hash, "target": canvasTargetId, "baseVersion": canvas.cursor,
                "batchId": batch, "operations": operations, "movedClusters": len(translations),
                "movedStrokes": moved_strokes}
        _PLANS[plan_id] = plan
        _expire_plans(time.monotonic())
        result = {"mode": "dry_run", "planId": plan_id, "planHash": plan_hash, "baseVersion": canvas.cursor,
                "movedClusters": len(translations), "movedStrokes": moved_strokes,
                "skippedUnreadable": skipped, "beforeAfterBoxes": boxes,
                "summary": f"Move {len(translations)} clusters ({moved_strokes} strokes) using {action}.",
                "touchesHumanLayers": any(stroke.get("layerId") != f"ai-{store.actor.user_id}"
                                           for stroke in by_id.values()),
                "untrustedContentNotice": UNTRUSTED_CONTENT_NOTICE}
        if includePreview:
            result["png_base64"] = _preview(boxes)
        return result
