import base64
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from sidecar import ocr_worker


PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
REQUEST = {"clusterId": "cluster-1", "engine": "rapidocr", "imageBase64": PNG}


def configure(monkeypatch, url="http://ocr.internal:8787", *, secret="s3cret", alias=False):
    for key in ("INKOS_OCR_UPSTREAM_URL", "INKOS_OCR_UPSTREAM_SECRET", "INKOS_OCR_UPSTREAM_TIMEOUT_SECONDS",
                "INKOS_UPSTREAM_OCR_URL", "INKOS_UPSTREAM_OCR_SECRET", "INKOS_UPSTREAM_OCR_TIMEOUT"):
        monkeypatch.delenv(key, raising=False)
    prefix = "INKOS_UPSTREAM_OCR_" if alias else "INKOS_OCR_UPSTREAM_"
    monkeypatch.setenv(prefix + "URL", url)
    monkeypatch.setenv(prefix + ("SECRET" if alias else "SECRET"), secret)


class StubClient:
    handler = None
    requests = []

    def __init__(self, **kwargs):
        self.options = kwargs

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    async def post(self, url, **kwargs):
        self.requests.append(("POST", url, kwargs, self.options))
        return await self.handler("POST", url, kwargs)

    async def get(self, url, **kwargs):
        self.requests.append(("GET", url, kwargs, self.options))
        return await self.handler("GET", url, kwargs)


def response(status=200, data=None):
    return httpx.Response(status, json=data)


def install(monkeypatch, handler):
    StubClient.handler = staticmethod(handler)
    StubClient.requests = []
    monkeypatch.setattr("server.app.main.httpx.AsyncClient", StubClient)


@pytest.fixture
def client(monkeypatch):
    configure(monkeypatch)
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as test_client:
        yield test_client


def test_forward_success_and_secret_headers(client, monkeypatch):
    async def handler(method, url, kwargs):
        assert method == "POST" and url == "http://ocr.internal:8787/api/ocr"
        assert kwargs["json"] == REQUEST
        assert kwargs["headers"] == {"Authorization": "Bearer s3cret", "X-Folven-OCR-Secret": "s3cret"}
        return response(data={"available": True, "text": "x+1", "latex": "x + 1"})

    install(monkeypatch, handler)
    assert client.post("/api/ocr", json=REQUEST).json() == {
        "clusterId": "cluster-1", "engine": "rapidocr", "text": "x+1", "latex": "x + 1", "available": True}
    assert StubClient.requests[0][3]["follow_redirects"] is False


def test_evaluate_uses_local_fallback(client, monkeypatch):
    async def handler(*_args):
        return response(data={"available": True, "text": "2+2"})

    local = {"evalStatus": "ok", "evalError": "", "evaluated": {"exact": "4"}}
    monkeypatch.setattr(ocr_worker, "evaluate_latex_detailed", lambda value: (assert_value(value), local)[1])
    install(monkeypatch, handler)
    result = client.post("/api/ocr", json={**REQUEST, "evaluate": True}).json()
    assert result["evalStatus"] == "ok" and result["evaluated"] == {"exact": "4"}


def test_forwarded_math_fields_are_validated_and_preserved(client, monkeypatch):
    async def handler(*_args):
        return response(data={
            "available": True,
            "text": "2+2",
            "latex": "2 + 2",
            "detail": "recognized by upstream",
            "evalStatus": "ok",
            "evalError": None,
            "evaluated": {"exact": "4", "numeric": "4", "source": "upstream"},
            "upstreamExtra": "ignored",
        })

    install(monkeypatch, handler)
    result = client.post("/api/ocr", json={**REQUEST, "evaluate": True}).json()
    assert result == {
        "clusterId": "cluster-1",
        "engine": "rapidocr",
        "text": "2+2",
        "latex": "2 + 2",
        "available": True,
        "detail": "recognized by upstream",
        "evalStatus": "ok",
        "evalError": None,
        "evaluated": {"exact": "4", "numeric": "4"},
    }


def test_upstream_prewarm_skips_local_ocr_engine(monkeypatch):
    configure(monkeypatch)
    monkeypatch.setenv("INKOS_OCR_PREWARM", "1")
    calls = []
    monkeypatch.setattr(ocr_worker, "load_engine", lambda engine: calls.append(("engine", engine)))
    monkeypatch.setattr(ocr_worker, "warm_math_worker", lambda: calls.append(("math", None)))
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)):
        pass
    assert calls == [("math", None)]


def assert_value(value):
    assert value == "2+2"


@pytest.mark.parametrize("failure", ["timeout", "connect", "500", "401", "unavailable", "bad-json"])
def test_upstream_failures_return_graceful_unavailable(client, monkeypatch, failure):
    async def handler(*_args):
        if failure == "timeout":
            raise httpx.ReadTimeout("slow")
        if failure == "connect":
            raise httpx.ConnectError("offline")
        if failure in {"500", "401"}:
            return response(int(failure), {"available": True})
        if failure == "unavailable":
            return response(data={"available": False})
        return httpx.Response(200, content=b"not-json")

    install(monkeypatch, handler)
    result = client.post("/api/ocr", json={**REQUEST, "evaluate": True})
    assert result.status_code == 200
    assert result.json() == {"clusterId": "cluster-1", "engine": "rapidocr", "text": "", "latex": None,
                             "available": False, "detail": "Upstream OCR service unavailable",
                             "evalStatus": "syntax_error", "evalError": "未识别到可求值的公式"}


@pytest.mark.parametrize("image", ["bad base64!", base64.b64encode(b"not png").decode()])
def test_invalid_images_are_rejected_before_forwarding(client, monkeypatch, image):
    async def handler(*_args):
        raise AssertionError("upstream must not be called")

    install(monkeypatch, handler)
    result = client.post("/api/ocr", json={**REQUEST, "imageBase64": image})
    assert result.status_code == 422
    assert not StubClient.requests


def test_status_probe_and_no_secret_leak(client, monkeypatch):
    async def handler(method, url, kwargs):
        assert method == "GET" and url == "http://ocr.internal:8787/api/ocr/status"
        assert kwargs["headers"]["Authorization"] == "Bearer s3cret"
        return response(data={"available": True, "secret": "should-not-echo"})

    install(monkeypatch, handler)
    result = client.get("/api/ocr/status").json()
    assert result["upstream"] == {"configured": True, "reachable": True, "available": True}
    assert "s3cret" not in json.dumps(result)


def test_status_unreachable_and_unconfigured(monkeypatch):
    configure(monkeypatch)
    async def fail(*_args):
        raise httpx.ConnectError("offline")
    install(monkeypatch, fail)
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        assert client.get("/api/ocr/status").json()["upstream"]["available"] is False

    monkeypatch.delenv("INKOS_OCR_UPSTREAM_URL", raising=False)
    monkeypatch.delenv("INKOS_UPSTREAM_OCR_URL", raising=False)
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        assert "upstream" not in client.get("/api/ocr/status").json()


def test_auth_still_required_for_post_and_status(monkeypatch):
    configure(monkeypatch)
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=True)) as client:
        assert client.post("/api/ocr", json=REQUEST).status_code == 401
        assert client.get("/api/ocr/status").status_code == 401


@pytest.mark.parametrize("url,expected", [
    ("http://host:8787", "http://host:8787"),
    ("http://host:8787/", "http://host:8787"),
    ("http://host:8787/api/ocr", "http://host:8787"),
])
@pytest.mark.parametrize("alias", [False, True])
def test_env_aliases_and_endpoint_normalization(monkeypatch, url, expected, alias):
    configure(monkeypatch, url=url, alias=alias)
    install(monkeypatch, lambda *_args: None)
    async def handler(*_args):
        return response(data={"available": True, "text": "ok"})
    StubClient.handler = staticmethod(handler)
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        assert client.post("/api/ocr", json=REQUEST).status_code == 200
    assert StubClient.requests[0][1] == expected + "/api/ocr"


def test_non_http_url_is_ignored(monkeypatch, caplog):
    configure(monkeypatch, url="file:///tmp/ocr")
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        assert "upstream" not in client.get("/api/ocr/status").json()
    assert "Ignoring invalid OCR upstream URL" in caplog.text
