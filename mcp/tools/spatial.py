"""Spatial planning reads the same winners and version as element queries."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, PositiveFloat

from ..ink_store import as_bbox, cached_clusters
from .common import Box, Canvas, Id, ai_layer, box_value, session


class Size(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    width: PositiveFloat
    height: PositiveFloat


class SpaceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    width: PositiveFloat
    height: PositiveFloat
    nearBbox: Box | None = None
    near: Box | str | None = None
    preferredSide: Literal["closest", "bottom", "right", "margin", "left", "above", "below"] = "closest"
    margin: float = 16


def _resolve_cluster(canvas, ref):
    # The preview assigns IDs to connected handwriting even before a client
    # persists cluster_id. Resolve those using the same grouping algorithm.
    ref = box_value(ref)
    key = ref.get("clusterId") if isinstance(ref, dict) else ref
    if isinstance(key, str) and key.startswith(("ocr:", "ink:")):
        for cluster in cached_clusters(canvas.store, canvas.owner, doc_id=canvas.doc_id, target_id=canvas.target):
            if cluster.cluster_id == key and cluster.target_id == canvas.target:
                return as_bbox(cluster.bbox)
    return ref


def query_spatial(canvasTargetId: Id, operation: Literal["occupied_rects", "find_free_rect", "find_open_spaces"],
                  bbox: Box | None = None, includeKinds: list[str] | None = None,
                  includeLayers: list[str] | None = None, size: Size | None = None,
                  near: Box | str | None = None, strategy: Literal["closest", "bottom", "right", "margin"] = "closest",
                  margin: float = 16, excludeLayers: list[str] | None = None,
                  reserveRects: list[Box] | None = None,
                  requests: Annotated[list[SpaceRequest], Field(min_length=1, max_length=32)] | None = None,
                  count: Annotated[int, Field(ge=1, le=32)] | None = None) -> dict:
    """List occupied rectangles or find collision-free placement rectangles."""
    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        index = canvas.index()
        if operation == "occupied_rects":
            return index.occupied_rects(canvasTargetId, box_value(bbox), includeKinds, includeLayers)
        if operation == "find_open_spaces":
            if requests is None:
                if size is None or count is None:
                    raise ValueError("find_open_spaces requires requests or size and count")
                if not 1 <= count <= 32:
                    raise ValueError("count must be between 1 and 32")
                requests = [SpaceRequest(width=size.width, height=size.height, near=near, preferredSide=strategy,
                                         margin=margin) for _ in range(count)]
            elif count is not None:
                raise ValueError("count cannot be combined with requests")
            if not 1 <= len(requests) <= 32:
                raise ValueError("requests must contain between 1 and 32 items")
            normalized_requests = [
                {"width": request.width, "height": request.height,
                 "near": _resolve_cluster(canvas, box_value(request.near) if request.near is not None else
                                          box_value(request.nearBbox) if request.nearBbox is not None else None),
                 "preferredSide": request.preferredSide, "margin": request.margin}
                for request in requests
            ]
            result = index.find_open_spaces(
                canvasTargetId, normalized_requests,
                exclude_layers=excludeLayers,
                reserve_rects=[box_value(rect) for rect in reserveRects] if reserveRects else None,
            )
            return {**result, "cursor": canvas.cursor, "coordinateSystem": index.coordinate_system}
        if size is None:
            raise ValueError("find_free_rect requires size")
        result = index.find_free_rect(canvasTargetId, size.width, size.height, _resolve_cluster(canvas, near), strategy, margin,
                                      excludeLayers, [box_value(rect) for rect in reserveRects] if reserveRects else None)
        return {**result, "cursor": canvas.cursor, "coordinateSystem": index.coordinate_system}


class TargetRefObject(BaseModel):
    """Element, cluster or region reference for spatial anchoring."""
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    elementId: str | None = None
    clusterId: str | None = None
    bbox: Box | None = None
    page: int | None = None
    docId: str | None = None


def anchor_to(canvasTargetId: Id, targetRef: Id | TargetRefObject,
              placement: Literal["right", "below", "above", "left", "margin-right", "margin-left"],
              size: Size, gap: float = 16, cascade: bool = False, layerId: Id | None = None) -> dict:
    """Plan a placement by element, cluster or pdfRegion:page:x1,y1,x2,y2. Commit proposed moves with batch_edit."""
    with session() as (store, owner):
        canvas = Canvas(store, owner, canvasTargetId)
        ref = _resolve_cluster(canvas, box_value(targetRef))
        result = canvas.index().anchor_to(canvasTargetId, ref, placement, size.width, size.height, gap,
                                          cascade, layerId or ai_layer(store))
        return {**result, "cursor": canvas.cursor}
