"""Regression coverage for compact stroke edits and bounded text extraction."""

import json
from math import isfinite

import pytest
from fastapi.testclient import TestClient

from mcp.ink_mcp_server import dispatch
from mcp.ink_store import append_operations, as_bbox, make_operation
from mcp.tools import elements
from mcp.tools.common import Canvas, frame_untrusted_text, session
from mcp.tools.containers import manage_workspace
from mcp.tools.content import extract_content
from server.app import stroke_codec
from server.app.db import Database
from server.app.main import create_app
from server.app.services import spatial_index


DOC = "mcp-v2-p0"
TARGET = f"board:{DOC}"
LAYER = "ai-ink-owner"
STROKE = "compact-stroke"
POINTS = [
    {"x": -3, "y": -4, "pressure": 0.157, "tiltX": -11.3, "tiltY": 4.5, "timestamp": 1001},
    {"x": 1, "y": -2, "pressure": 0.623, "tiltX": 8.2, "tiltY": 0, "timestamp": 1012},
    {"x": 3, "y": 4, "pressure": 0.815, "tiltX": 3.7, "tiltY": -5.4, "timestamp": 1029},
]


@pytest.fixture
def board(tmp_path, monkeypatch):
    path = tmp_path / "board.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    try:
        with TestClient(app) as client:
            response = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer ink-owner"},
                                   json={"scope": "read,write"})
            assert response.status_code == 200, response.text
            monkeypatch.setenv("INKOS_MCP_TOKEN", response.json()["token"])
            manage_workspace("create", DOC, title="Compact ink")
            yield TARGET
    finally:
        db.close()


def _compact_stroke():
    return {
        "compactPoints": stroke_codec.encode_compact_points(POINTS),
        "bbox": as_bbox((-3, -4, 3, 4)),
        "layerId": LAYER,
        "color": "#7654ab",
        "width": 2.5,
        "shape": {"kind": "ellipse", "x1": -3, "y1": -4, "x2": 3, "y2": 4, "strokeWidth": 2.5},
        "snappedShape": {"kind": "ellipse", "points": [{"x": -3, "y": -4}, {"x": 3, "y": 4}],
                         "center": {"x": 0, "y": 0}, "rx": 3, "ry": 4, "angle": 0},
        "rulerSnap": {"start": {"x": -3, "y": -4}, "end": {"x": 3, "y": 4}},
        "transcription": {"text": "inset transcription", "bbox": as_bbox((-2, -3, 2, 3))},
    }


def _create_stroke(target, value):
    elements.mutate_elements(target, "create", [{"collection": "strokes", "entityId": STROKE, "value": value}])


def _stored_stroke(target):
    with session() as (store, owner):
        canvas = Canvas(store, owner, target)
        return next(op["value"] for op in canvas.operations() if op["entityId"] == STROKE)


def _edit_stroke(target, operation, x, y, width, height):
    elements.mutate_elements(target, operation, [{"collection": "strokes", "entityId": STROKE,
        "newBbox": {"x": x, "y": y, "width": width, "height": height}}])


def test_query_redacts_raw_streams_and_keeps_stroke_metadata(board):
    value = _compact_stroke()
    value["transcription"]["metadata"] = {"compactPoints": value["compactPoints"], "label": "verified"}
    _create_stroke(board, value)
    response = dispatch("tools/call", {"name": "query_elements", "arguments": {"canvasTargetId": board}})
    assert not response.get("isError"), response
    serialized = json.dumps(response["structuredContent"])
    tool_text = response["content"][0]["text"]
    for field in ("compactPoints", "points", "d", "x0", "y0", "t0", "tilt"):
        assert f'"{field}"' not in serialized
        assert f'"{field}"' not in tool_text
    [entry] = response["structuredContent"]["elements"]
    assert entry["bbox"]["width"] == 6
    assert entry["layerId"] == LAYER
    semantic = entry["value"]
    for key in ("bbox", "width", "color", "layerId"):
        assert semantic[key] == value[key]
    assert semantic["transcription"] == {
        "text": frame_untrusted_text("inset transcription"),
        "bbox": value["transcription"]["bbox"],
        "metadata": {"label": frame_untrusted_text("verified")},
    }


def test_move_updates_only_compact_origin_and_translates_auxiliary_geometry(board, monkeypatch):
    value = _compact_stroke()
    _create_stroke(board, value)
    original = value["compactPoints"]
    decode = stroke_codec.decode_compact_points
    encode = stroke_codec.encode_compact_points

    def unexpected_codec_call(*args, **kwargs):
        pytest.fail("Moving a compact stroke with a cached bbox must not decode or encode samples")

    for module in (stroke_codec, elements, spatial_index):
        for name, function in vars(module).copy().items():
            if function is decode or function is encode:
                monkeypatch.setattr(module, name, unexpected_codec_call)

    _edit_stroke(board, "move", 12.25, -11.5, 80, 90)
    moved = _stored_stroke(board)
    assert "points" not in moved
    assert moved["compactPoints"] == {**original, "x0": 1225, "y0": -1150}
    assert decode(moved["compactPoints"]) == [
        {**point, "x": point["x"] + 15.25, "y": point["y"] - 7.5} for point in POINTS
    ]
    assert moved["bbox"] == as_bbox((12.25, -11.5, 18.25, -3.5))
    assert moved["shape"] == {**value["shape"], "x1": 12.25, "y1": -11.5, "x2": 18.25, "y2": -3.5}
    start, end = {"x": 12.25, "y": -11.5}, {"x": 18.25, "y": -3.5}
    assert moved["snappedShape"] == {**value["snappedShape"], "points": [start, end],
                                     "center": {"x": 15.25, "y": -7.5}}
    assert moved["rulerSnap"] == {"start": start, "end": end}
    assert moved["transcription"] == {**value["transcription"], "bbox": as_bbox((13.25, -10.5, 17.25, -4.5))}


def test_move_uses_codec_coordinate_quantization(board):
    value = _compact_stroke()
    _create_stroke(board, value)
    _edit_stroke(board, "move", 0.127, -0.126, 1, 1)
    compact = _stored_stroke(board)["compactPoints"]
    assert compact == {**value["compactPoints"], "x0": 13, "y0": -13}


def test_resize_affine_maps_compact_points_and_auxiliary_geometry(board):
    value = _compact_stroke()
    _create_stroke(board, value)
    _edit_stroke(board, "resize", 30, -10, 18, 16)
    resized = _stored_stroke(board)
    expected = [{**point, "x": 30 + 3 * (point["x"] + 3), "y": -10 + 2 * (point["y"] + 4)} for point in POINTS]
    assert "points" not in resized
    assert resized["compactPoints"] == stroke_codec.encode_compact_points(expected)
    assert stroke_codec.decode_compact_points(resized["compactPoints"]) == expected
    assert resized["bbox"] == as_bbox((30, -10, 48, 6))
    assert resized["shape"] == {**value["shape"], "x1": 30, "y1": -10, "x2": 48, "y2": 6}
    start, end = {"x": 30, "y": -10}, {"x": 48, "y": 6}
    assert resized["snappedShape"] == {**value["snappedShape"], "points": [start, end],
                                       "center": {"x": 39, "y": -2}, "rx": 9, "ry": 8}
    assert resized["rulerSnap"] == {"start": start, "end": end}
    assert resized["transcription"] == {**value["transcription"], "bbox": as_bbox((33, -8, 45, 4))}


@pytest.mark.parametrize("x_span,y_span", [(0, 8), (8, 0), (0, 0)])
def test_resize_handles_degenerate_stroke_bounds(board, x_span, y_span):
    points = [{**POINTS[0], "x": 2, "y": 5}, {**POINTS[1], "x": 2 + x_span, "y": 5 + y_span}]
    box = as_bbox((2, 5, 2 + x_span, 5 + y_span))
    _create_stroke(board, {"compactPoints": stroke_codec.encode_compact_points(points), "bbox": box,
                           "layerId": LAYER, "transcription": {"text": "line", "bbox": box}})
    _edit_stroke(board, "resize", 20, 30, 12, 16)
    resized = _stored_stroke(board)
    decoded = stroke_codec.decode_compact_points(resized["compactPoints"])
    assert [(p["pressure"], p["tiltX"], p["tiltY"], p["timestamp"]) for p in decoded] == [
        (p["pressure"], p["tiltX"], p["tiltY"], p["timestamp"]) for p in points
    ]
    assert all(20 <= p["x"] <= 32 and 30 <= p["y"] <= 46 for p in decoded)
    for axis, span in (("x", x_span), ("y", y_span)):
        assert (decoded[0][axis] == decoded[1][axis]) == (span == 0)
    assert resized["bbox"] == as_bbox((20, 30, 32, 46))
    assert all(isfinite(coordinate) for coordinate in resized["transcription"]["bbox"].values())


@pytest.mark.parametrize("field", ["points", "compactPoints"])
def test_validate_geometry_accepts_both_stroke_representations(field):
    samples = POINTS if field == "points" else stroke_codec.encode_compact_points(POINTS)
    value = {field: samples}
    elements._validate_geometry(None, "strokes", value)
    assert value["bbox"] == as_bbox((-3, -4, 3, 4))
    assert value[field] == samples


@pytest.mark.parametrize("malformed", [
    {"v": 2}, {"v": True}, {"x0": "1"}, {"y0": float("inf")}, {"t0": 1.5},
    {"d": []}, {"d": [0, 0, 500]}, {"d": [0, False, 500, 0]},
    {"tilt": [1, 2]}, {"tilt": [0, 0, None, 0, 0, 0]}, {"x0": 10 ** 400},
])
def test_validate_geometry_rejects_malformed_compact_stream_even_with_cached_bbox(malformed):
    value = _compact_stroke()
    value["compactPoints"].update(malformed)
    with pytest.raises(ValueError, match=r"(?i)compact"):
        elements._validate_geometry(None, "strokes", value)


def test_malformed_compact_create_returns_clean_error_and_writes_nothing(board):
    value = _compact_stroke()
    value["compactPoints"]["d"] = []
    result = dispatch("tools/call", {"name": "mutate_elements", "arguments": {
        "canvasTargetId": board, "operation": "create",
        "entities": [{"collection": "strokes", "entityId": STROKE, "value": value}],
    }})
    assert result["isError"] is True
    assert result["structuredContent"]["status"] == 422
    assert "compact" in result["structuredContent"]["message"].casefold()
    assert elements.query_elements(board)["elements"] == []


@pytest.mark.parametrize("cached_bbox", [False, True])
def test_element_bbox_finds_compact_stroke_bounds(cached_bbox):
    points = [{"x": 9.55, "y": -15.01}, {"x": -4.11, "y": 7.15}, {"x": 0, "y": -0.02}]
    value = {"compactPoints": stroke_codec.encode_compact_points(points)}
    if cached_bbox:
        value["bbox"] = as_bbox((-4.11, -15.01, 9.55, 7.15))
    assert spatial_index.element_bbox(value) == pytest.approx({
        "x": -4.11, "y": -15.01, "width": 13.66, "height": 22.16,
        "x1": -4.11, "y1": -15.01, "x2": 9.55, "y2": 7.15,
    })


@pytest.fixture
def clustered_board(board):
    operations = []
    for index in reversed(range(264)):
        group, local = divmod(index, 44)
        x, y = 300 * group + local % 9, 200 * group + local % 7
        entity_id = f"stroke-{index:03d}"
        points = [{"x": x, "y": y}, {"x": x + 5, "y": y + 4}]
        value = {"id": entity_id, "targetId": board, "layerId": LAYER}
        if local % 2 == 0:
            value["compactPoints"] = stroke_codec.encode_compact_points(points)
        else:
            value["points"] = points
            value["bbox"] = as_bbox((x, y, x + 5, y + 4))
        if index == 0:
            value["transcription"] = {"text": "The first cluster"}
        operations.append(make_operation(DOC, "strokes", entity_id, 100 + index, value))
    with session(write=True) as (store, owner):
        append_operations(store, owner, operations)
    return board


def _json_size(value):
    return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))


def _nested_refs(response):
    return [ref for page in response["pages"] for layer in page["layers"]
            for author in layer["authors"] for ref in author["spatialRefs"]]


def _collect_pages(first, fetch, *, mode, limit):
    total = first["totalRefs"]
    page = first
    collected, cursors = [], set()
    while True:
        assert page["totalRefs"] == total
        assert page["refModeApplied"] == mode
        refs = page["spatialRefs"]
        assert 0 < len(refs) <= limit
        assert _json_size(refs) < 8192
        assert _json_size(page) < 8192
        assert {ref["elementId"] for ref in _nested_refs(page)} == {ref["elementId"] for ref in refs}
        collected.extend(refs)
        assert page["hasMore"] is (len(collected) < total)
        cursor = page["nextCursor"]
        if not page["hasMore"]:
            assert cursor is None
            break
        assert isinstance(cursor, str) and cursor and cursor not in cursors
        cursors.add(cursor)
        page = fetch(cursor)
    assert len(collected) == total
    return collected


def test_extract_text_defaults_and_dispatch_paginate_all_stroke_refs(clustered_board):
    schema = next(tool["inputSchema"] for tool in dispatch("tools/list", {})["tools"]
                  if tool["name"] == "extract_content")
    assert set(schema["required"]) == {"canvasTargetId", "operation"}
    assert schema["properties"]["refMode"]["default"] == "stroke"
    assert set(schema["properties"]["refMode"]["enum"]) == {"stroke", "cluster"}
    assert schema["properties"]["limit"]["default"] is None
    assert schema["properties"]["cursor"]["default"] is None

    def fetch(**options):
        result = dispatch("tools/call", {"name": "extract_content", "arguments": {
            "canvasTargetId": clustered_board, "operation": "text", **options,
        }})
        assert not result.get("isError"), result
        return result["structuredContent"]

    first = fetch()
    assert first == fetch()
    assert first["totalRefs"] == 264
    assert 0 < len(first["spatialRefs"]) <= 32
    assert first["hasMore"] is True
    assert "The first cluster" in first["text"]
    refs = _collect_pages(first, lambda cursor: fetch(cursor=cursor), mode="stroke", limit=32)
    assert {ref["elementId"] for ref in refs} == {f"stroke-{i:03d}" for i in range(264)}


def test_extract_text_cluster_refs_use_spatial_grouping_and_same_pagination(clustered_board):
    def fetch(cursor=None):
        return extract_content(clustered_board, "text", refMode="cluster", cursor=cursor, limit=2)

    first = fetch()
    assert first == fetch()
    assert first["totalRefs"] == 6
    assert len(first["spatialRefs"]) == 2
    assert first["hasMore"] is True
    refs = _collect_pages(first, fetch, mode="cluster", limit=2)
    assert len({ref["clusterId"] for ref in refs}) == 6
    assert {ref["marker"] for ref in refs} == {f"[C{i}]" for i in range(1, 7)}
    assert all(ref["kind"] == "cluster" and ref["strokeCount"] == 44 and ref["layerId"] == LAYER for ref in refs)
    assert {int(ref["entityId"].split("-")[1]) // 44 for ref in refs} == set(range(6))
    assert [ref["bbox"] for ref in sorted(refs, key=lambda ref: ref["bbox"]["x"])] == [
        {"x": group * 300, "y": group * 200, "w": 13, "h": 10} for group in range(6)
    ]
    assert sum("The first cluster" in (ref.get("text") or "") for ref in refs) == 1


def test_extract_text_budget_splits_pages_before_the_limit_for_wide_utf8_ids(board, monkeypatch):
    entity_ids = {f"{index:03d}-" + "界" * 90 for index in range(90)}
    box = as_bbox((0, 0, 5, 4))

    def operations(_canvas):
        for entity_id in sorted(entity_ids):
            yield {"entityId": entity_id, "collection": "strokes", "authorUserId": "ink-owner", "timestamp": 10,
                   "value": {"bbox": box, "layerId": LAYER}}

    monkeypatch.setattr(Canvas, "operations", operations)

    def fetch(cursor=None):
        return extract_content(board, "text", cursor=cursor, limit=100)

    first = fetch()
    assert first["totalRefs"] == 90 and 0 < len(first["spatialRefs"]) < 90
    assert first["hasMore"] is True
    refs = _collect_pages(first, fetch, mode="stroke", limit=100)
    assert {ref["elementId"] for ref in refs} == entity_ids


def test_extract_text_empty_board_returns_complete_pagination_metadata(board):
    for mode in ("stroke", "cluster"):
        output = extract_content(board, "text", refMode=mode)
        assert output["spatialRefs"] == []
        assert output["totalRefs"] == 0
        assert output["hasMore"] is False
        assert output["nextCursor"] is None
        assert output["refModeApplied"] == mode


def test_large_untranscribed_board_has_bounded_text_and_no_nested_overflow(board, monkeypatch):
    stroke_value = {"layerId": LAYER, "bbox": as_bbox((0, 0, 5, 4)),
                    "compactPoints": stroke_codec.encode_compact_points([{"x": 0, "y": 0}, {"x": 5, "y": 4}])}

    def operations(_canvas):
        for index in range(11204):
            yield {"entityId": f"stroke-{index:05d}", "collection": "strokes", "timestamp": index,
                   "authorUserId": "ink-owner", "value": stroke_value}

    monkeypatch.setattr(Canvas, "operations", operations)
    page = extract_content(board, "text")
    assert page["totalRefs"] == 11204
    assert page["hasMore"] is True and page["nextCursor"]
    assert page["text"] == frame_untrusted_text("")
    assert len(page["spatialRefs"]) == len(_nested_refs(page)) <= 32
    assert _json_size(page) < 8192
