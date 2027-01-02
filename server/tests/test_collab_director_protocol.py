import pytest
from pydantic import ValidationError

from server.app.share_rooms import FollowState, Viewport
from server.tests.test_share_rooms import WORKSPACE, create_share, room_client, welcome


def test_director_viewport_relays_extensions_and_keeps_legacy_shape(room_client):
    client, _ = room_client
    url = f"/api/share/{create_share(client)['token']}/ws"
    legacy = {"x": 7, "y": 11, "zoom": 1, "centerX": 793, "centerY": 439,
              "visibleWidth": 1600, "visibleHeight": 900}
    canvas = {"paneId": "canvas-pane", "tabId": "canvas-tab", "docId": WORKSPACE,
              "kind": "canvas", "title": "Notes"}
    pdf = {"paneId": "reference-pane", "kind": "pdf", "title": "Reference"}
    director = {
        **legacy,
        "paneId": canvas["paneId"],
        "visibleWorldRect": {"minX": 12, "minY": -4, "maxX": 400, "maxY": 200},
        "focusPoint": {"x": 100, "y": 60},
        "activePane": canvas,
        "openPanes": [canvas, pdf],
        "stagePinnedPaneId": canvas["paneId"],
        "signalTier": "strong",
    }
    with client.websocket_connect(f"{url}?clientId=host") as host:
        identity = welcome(host)
        with client.websocket_connect(f"{url}?clientId=viewer") as viewer:
            welcome(viewer)
            assert host.receive_json()["type"] == "presence"

            for ts, viewport in enumerate((legacy, director, {**director, "stagePinnedPaneId": None}), start=10):
                message = {"type": "viewport", "activeTargetId": f"board:{WORKSPACE}", "ts": ts, "viewport": viewport}
                host.send_json(message)
                assert viewer.receive_json() == {
                    **message, "clientId": "host", "nickname": identity["nickname"], "color": identity["color"],
                }


def test_follow_state_relays_optional_metrics_and_keeps_legacy_shape(room_client):
    client, _ = room_client
    url = f"/api/share/{create_share(client)['token']}/ws"
    with client.websocket_connect(f"{url}?clientId=host") as host:
        welcome(host)
        with client.websocket_connect(f"{url}?clientId=viewer") as viewer:
            welcome(viewer)
            assert host.receive_json()["type"] == "presence"

            legacy = {"type": "follow_state", "followingClientId": "host"}
            cases = [
                (legacy, legacy),
                ({**legacy, "effectiveScale": 0.38, "viewportAspect": 0.46},
                 {**legacy, "effectiveScale": 0.38, "viewportAspect": 0.46}),
                ({**legacy, "effectiveScale": 0.4, "viewportAspect": None},
                 {**legacy, "effectiveScale": 0.4}),
                ({**legacy, "followingClientId": None}, {**legacy, "followingClientId": None}),
            ]
            for message, expected in cases:
                viewer.send_json(message)
                assert host.receive_json() == viewer.receive_json() == {**expected, "clientId": "viewer"}


@pytest.mark.parametrize("bounds", [
    {"minX": 1, "minY": 0, "maxX": 1, "maxY": 1},
    {"minX": 0, "minY": 1, "maxX": 1, "maxY": 0},
    {"minX": 0, "minY": 0, "maxX": float("inf"), "maxY": 1},
])
def test_viewport_rejects_invalid_world_bounds(bounds):
    with pytest.raises(ValidationError):
        Viewport(x=0, y=0, zoom=1, visibleWorldRect=bounds)


@pytest.mark.parametrize("metrics", [
    {"effectiveScale": 0}, {"effectiveScale": 11}, {"effectiveScale": float("nan")},
    {"viewportAspect": 0.1}, {"viewportAspect": 11}, {"viewportAspect": float("inf")},
])
def test_follow_state_rejects_invalid_viewer_metrics(metrics):
    with pytest.raises(ValidationError):
        FollowState(type="follow_state", followingClientId="host", **metrics)
