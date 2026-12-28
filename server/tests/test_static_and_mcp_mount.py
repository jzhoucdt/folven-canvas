import httpx
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app


def _rpc(client, token=None, extra_headers=None):
    headers = {"Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    return client.post("/mcp", headers=headers, json={
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                   "clientInfo": {"name": "test", "version": "1"}},
    })


def _access_payload(*, status="active", inkos=True):
    return {
        "role": "user",
        "status": status,
        "entitlements": {"inkos": inkos, "dailyos": True, "ocr": True},
        "storage_quota_bytes": 100000,
        "dailyos_used_bytes": 0,
        "max_file_bytes": 100000,
    }


def test_main_server_mounts_mcp_with_bearer_auth(tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    db = Database(f"sqlite:///{tmp_path / 'mcp.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        assert _rpc(client).status_code == 401
        created = client.post("/api/mcp/tokens", json={"scope": "read"})
        assert created.status_code == 200
        response = _rpc(client, created.json()["token"])
        assert response.status_code == 200, response.text
        assert response.json()["result"]["serverInfo"]["name"] == "inkos"


def test_mounted_mcp_enforces_access_guard_status_and_entitlements(tmp_path, monkeypatch):
    monkeypatch.delenv("INKOS_MCP_TOKEN", raising=False)
    state = {"response": _access_payload(status="active", inkos=True), "unavailable": False}

    def access_transport(_account):
        if state["unavailable"]:
            raise httpx.ConnectError("access service unreachable")
        return state["response"]

    db = Database(f"sqlite:///{tmp_path / 'mcp-access.db'}")
    app = create_app(
        db,
        require_auth=True,
        resolve_bearer={"alice-session": "alice"}.get,
        access_transport=access_transport,
        access_cache_ttl_seconds=0,
        blob_dir=tmp_path / "blobs",
    )
    with TestClient(app) as client:
        created = client.post(
            "/api/mcp/tokens",
            headers={"Authorization": "Bearer alice-session"},
            json={"scope": "read"},
        )
        assert created.status_code == 200, created.text
        mcp_token = created.json()["token"]

        ok = _rpc(client, mcp_token)
        assert ok.status_code == 200, ok.text
        assert ok.json()["result"]["serverInfo"]["name"] == "inkos"

        state["response"] = _access_payload(status="banned", inkos=True)
        banned = _rpc(client, mcp_token)
        assert banned.status_code == 403, banned.text
        assert banned.json()["code"] == "ACCOUNT_BANNED"

        state["response"] = _access_payload(status="pending_deletion", inkos=True)
        pending = _rpc(client, mcp_token)
        assert pending.status_code == 403, pending.text
        assert pending.json()["code"] == "ACCOUNT_PENDING_DELETION"

        state["response"] = _access_payload(status="active", inkos=False)
        unentitled = _rpc(client, mcp_token)
        assert unentitled.status_code == 403, unentitled.text
        assert unentitled.json()["code"] == "ENTITLEMENT_DISABLED"

        state["unavailable"] = True
        unavailable = _rpc(client, mcp_token)
        assert unavailable.status_code == 503, unavailable.text
        assert unavailable.json()["code"] == "ACCESS_UNAVAILABLE"

        state["unavailable"] = False
        state["response"] = _access_payload(status="active", inkos=True)
        restored = _rpc(client, mcp_token)
        assert restored.status_code == 200, restored.text


def test_mounted_mcp_enforces_access_guard_for_delegated_actor(tmp_path, monkeypatch):
    monkeypatch.setenv("INKOS_MCP_TRUST_ACTOR_HEADER", "true")
    monkeypatch.setenv("INKOS_MCP_TOKEN", "service-secret-token")
    accounts = {
        "active-user": _access_payload(status="active", inkos=True),
        "banned-user": _access_payload(status="banned", inkos=True),
    }
    checked = []

    def access_transport(account):
        checked.append(account)
        return accounts[account]

    db = Database(f"sqlite:///{tmp_path / 'mcp-delegated.db'}")
    app = create_app(
        db,
        require_auth=True,
        access_transport=access_transport,
        access_cache_ttl_seconds=0,
        blob_dir=tmp_path / "blobs",
    )
    with TestClient(app) as client:
        allowed = _rpc(
            client,
            "service-secret-token",
            extra_headers={"X-InkOS-Actor": "dailyos:active-user", "X-InkOS-Scopes": "read"},
        )
        assert allowed.status_code == 200, allowed.text

        denied = _rpc(
            client,
            "service-secret-token",
            extra_headers={"X-InkOS-Actor": "dailyos:banned-user", "X-InkOS-Scopes": "read"},
        )
        assert denied.status_code == 403, denied.text
        assert denied.json()["code"] == "ACCOUNT_BANNED"
        assert checked == ["active-user", "banned-user"]


def test_static_hosting_serves_assets_and_spa_fallback(tmp_path, monkeypatch):
    static = tmp_path / "web"
    static.mkdir()
    (static / "index.html").write_text("<main>Folven Canvas</main>", encoding="utf-8")
    (static / "app.js").write_text("window.ready = true", encoding="utf-8")
    monkeypatch.setenv("INKOS_STATIC_DIR", str(static))
    db = Database(f"sqlite:///{tmp_path / 'static.db'}")
    app = create_app(db, require_auth=False, blob_dir=tmp_path / "blobs")
    with TestClient(app) as client:
        assert "Folven Canvas" in client.get("/").text
        assert client.get("/app.js").text == "window.ready = true"
        assert "Folven Canvas" in client.get("/study/board").text
        assert client.get("/health").status_code == 200
        assert client.get("/api/does-not-exist").status_code == 404
        assert _rpc(client).status_code == 401
