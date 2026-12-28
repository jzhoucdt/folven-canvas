from unittest.mock import patch
from time import perf_counter

import pytest

from mcp.ink_store import _components, estimate_scale, normalize_ink_color
from server.app.services import spatial_index


def ink(stroke_id, x, y, *, color="#111111", width=4, height=8, cluster_id=None):
    value = {"id": stroke_id, "bbox": {"minX": x, "minY": y, "maxX": x + width, "maxY": y + height},
             "brush": {"color": color}}
    if cluster_id:
        value["cluster_id"] = cluster_id
    return (1, value)


def component_ids(rows):
    return {frozenset(stroke["id"] for _, stroke in members): cluster_id
            for cluster_id, _, members in _components(rows)}


def test_components_use_scale_and_color_aware_anisotropic_distance():
    rows = [ink("a", 0, 0), ink("b", 20, 0), ink("c", 0, 20),
            ink("red", 80, 40, color="#ee0000")]
    groups = component_ids(rows)
    assert frozenset({"a", "b"}) in groups
    assert frozenset({"a", "c"}) not in groups
    assert frozenset({"red"}) in groups


def test_components_keep_persisted_cluster_ids_and_members_together():
    groups = component_ids([ink("first", 0, 0, cluster_id="persisted"),
                            ink("second", 400, 400, cluster_id="persisted"), ink("other", 900, 900)])
    assert groups[frozenset({"first", "second"})] == "persisted"
    assert groups[frozenset({"other"})] == "ocr:other"


def test_components_avoid_pairwise_work_for_11500_strokes_in_one_cell():
    rows = []
    for index in range(11_500):
        width = 4 + index % 3
        rows.append(ink(f"dense-{index:05d}", -width / 2, -4, width=width))
    started = perf_counter()
    groups = component_ids(rows)
    elapsed = perf_counter() - started
    assert list(groups) == [frozenset(stroke[1]["id"] for stroke in rows)]
    assert elapsed < 3


def test_ink_color_scale_and_directional_bracket_enclosure():
    assert normalize_ink_color("#ff0000") == "red"
    assert normalize_ink_color("#25d060") == "green"
    assert estimate_scale([(0, 0, 4, 8), (0, 0, 4, 10), (0, 0, 4, 50)])[0] == 10
    left = ink("left", 0, 0, width=5, height=40)
    left[1]["points"] = [{"x": 5, "y": 0}, {"x": 0, "y": 20}, {"x": 5, "y": 40}]
    right = ink("right", 60, 0, width=5, height=40)
    right[1]["points"] = [{"x": 60, "y": 0}, {"x": 65, "y": 20}, {"x": 60, "y": 40}]
    rows = [left, right, ink("inside", 26, 16, width=5, height=8),
            ink("anchor1", 140, 0), ink("anchor2", 160, 0), ink("anchor3", 180, 0)]
    groups = component_ids(rows)
    assert frozenset({"left", "right", "inside"}) in groups


def test_cached_compact_bbox_skips_decode_except_strict_or_invalid_cache():
    value = {"compactPoints": {"encoded": True},
             "bbox": {"minX": 1, "minY": 2, "maxX": 7, "maxY": 9}}
    with patch.object(spatial_index, "compact_points_bounds", side_effect=AssertionError("decoded")):
        assert spatial_index.element_bbox(value, strict=False)["x"] == 1

    with patch.object(spatial_index, "compact_points_bounds", return_value={
        "minX": 0, "minY": 0, "maxX": 2, "maxY": 3,
    }) as decode:
        spatial_index.element_bbox(value, strict=True)
        spatial_index.element_bbox({"compactPoints": value["compactPoints"]}, strict=False)
        assert decode.call_count == 2


@pytest.mark.parametrize("count", [8, 32])
def test_find_open_spaces_places_disjoint_batch(count):
    operations = [{"action": "put", "collection": "notes", "entityId": "note-1",
                   "value": {"targetId": "board", "bbox": {"x": 0, "y": 0, "width": 30, "height": 30}}},
                  {"action": "put", "collection": "strokes", "entityId": "stroke-1",
                   "value": {"targetId": "board", "bbox": {"x": 100, "y": 0, "width": 20, "height": 20}}},
                  {"action": "put", "collection": "images", "entityId": "image-1",
                   "value": {"targetId": "board", "bbox": {"x": 0, "y": 100, "width": 25, "height": 25}}},
                  {"action": "put", "collection": "clips", "entityId": "clip-1",
                   "value": {"targetId": "board", "bbox": {"x": 100, "y": 100, "width": 25, "height": 25}}},
                  {"action": "put", "collection": "annotations", "entityId": "annotation-1",
                   "value": {"targetId": "board", "bbox": {"x": -100, "y": 0, "width": 20, "height": 20}}}]
    index = spatial_index.CanvasIndex("board", 4, operations)
    requests = [{"width": 10, "height": 8, "near": {"x": 0, "y": 0}, "margin": 2}
                for _ in range(count)]
    result = index.find_open_spaces("board", requests)
    assert result["placedCount"] == count
    assert result["status"] == "ok"
    boxes = [space["bbox"] for space in result["spaces"]]
    for i, left in enumerate(boxes):
        for obstacle in ((0, 0, 30, 30), (100, 0, 120, 20), (0, 100, 25, 125),
                         (100, 100, 125, 125), (-100, 0, -80, 20)):
            assert not (left["x"] < obstacle[2] and left["x"] + left["width"] > obstacle[0]
                        and left["y"] < obstacle[3] and left["y"] + left["height"] > obstacle[1])
        for right in boxes[i + 1:]:
            assert not (left["x"] < right["x"] + right["width"] and left["x"] + left["width"] > right["x"]
                        and left["y"] < right["y"] + right["height"]
                        and left["y"] + left["height"] > right["y"])


def test_find_open_spaces_rejects_oversized_batch():
    index = spatial_index.CanvasIndex("board", 0, [])
    with pytest.raises(ValueError, match="between 1 and 32"):
        index.find_open_spaces("board", [{"width": 1, "height": 1}] * 33)


def test_query_spatial_tool_dispatch_find_open_spaces(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from mcp.ink_mcp_server import dispatch
    from server.app.db import Database
    from server.app.main import create_app

    db_path = tmp_path / "spatial_dispatch.sqlite3"
    monkeypatch.setenv("INKOS_MCP_DB_PATH", str(db_path))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    db = Database(f"sqlite:///{db_path}")
    app = create_app(db, require_auth=False, resolve_bearer=lambda token: token, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        token = client.post("/api/mcp/tokens", headers={"Authorization": "Bearer space-owner"},
                            json={"scope": "read,write"}).json()["token"]
    monkeypatch.setenv("INKOS_MCP_TOKEN", token)
    try:
        ws = dispatch("tools/call", {"name": "manage_workspace", "arguments": {"operation": "create", "title": "SpaceTest"}})
        assert not ws.get("isError"), ws
        ws_id = ws["structuredContent"]["workspaceId"]
        board = f"board:{ws_id}"
        res = dispatch("tools/call", {"name": "query_spatial", "arguments": {
            "canvasTargetId": board,
            "operation": "find_open_spaces",
            "requests": [{"width": 80, "height": 40, "preferredSide": "right", "margin": 8} for _ in range(4)],
            "excludeLayers": ["ai-ghost"],
            "reserveRects": [{"x": 0, "y": 0, "width": 50, "height": 50}],
        }})
        assert not res.get("isError"), res
        sc = res["structuredContent"]
        assert sc["placedCount"] == 4 and sc["status"] == "ok"
        for space in sc["spaces"]:
            b = space["bbox"]
            assert not (b["x1"] < 50 and b["x2"] > 0 and b["y1"] < 50 and b["y2"] > 0)
    finally:
        db.close()
