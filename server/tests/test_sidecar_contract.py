"""Cross-language protocol schema, lazy math worker, and standalone bundle tests."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any, get_args

import pytest

from server.app.main import OcrRequest as ServerOcrRequest, OcrResponse as ServerOcrResponse
from sidecar import protocol

REPO_ROOT = Path(__file__).resolve().parents[2]
SIDECAR_DIR = REPO_ROOT / "sidecar"
SCHEMA_PATH = SIDECAR_DIR / "protocol.schema.json"
FIXTURES_PATH = SIDECAR_DIR / "protocol.fixtures.json"
TAURI_CONF_PATH = REPO_ROOT / "src-tauri" / "tauri.conf.json"


def _resolve_ref(root_schema: dict[str, Any], ref: str) -> dict[str, Any]:
    assert ref.startswith("#/"), f"Only local $ref supported, got {ref}"
    node: Any = root_schema
    for part in ref[2:].split("/"):
        node = node[part]
    return node


def _matches_type(value: Any, expected: str) -> bool:
    if expected == "null":
        return value is None
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "string":
        return isinstance(value, str)
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    raise AssertionError(f"Unsupported JSON Schema type {expected!r}")


def _validate_schema(value: Any, schema: dict[str, Any], root: dict[str, Any], path: str = "$") -> None:
    if "$ref" in schema:
        schema = _resolve_ref(root, schema["$ref"])
    if "anyOf" in schema:
        errors = []
        for branch in schema["anyOf"]:
            try:
                _validate_schema(value, branch, root, path)
                return
            except AssertionError as exc:
                errors.append(str(exc))
        raise AssertionError(f"{path}: value {value!r} matched none of anyOf branches: {errors}")
    if "type" in schema:
        allowed = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        assert any(_matches_type(value, item) for item in allowed), (
            f"{path}: expected type {allowed}, got {type(value).__name__} ({value!r})"
        )
    if "enum" in schema:
        assert value in schema["enum"], f"{path}: {value!r} not in enum {schema['enum']}"
    if isinstance(value, str):
        if "minLength" in schema:
            assert len(value) >= schema["minLength"], f"{path}: shorter than minLength"
        if "maxLength" in schema:
            assert len(value) <= schema["maxLength"], f"{path}: longer than maxLength"
    if isinstance(value, dict):
        for req_key in schema.get("required", []):
            assert req_key in value, f"{path}: missing required key {req_key!r}"
        props = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            extra = set(value) - set(props)
            assert not extra, f"{path}: unexpected extra properties {sorted(extra)}"
        for key, item in value.items():
            if key in props:
                _validate_schema(item, props[key], root, f"{path}.{key}")


def test_fixtures_validate_against_canonical_schema():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    fixtures = json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))

    for idx, req in enumerate(fixtures["requests"]):
        _validate_schema(req, {"$ref": "#/$defs/OcrRequest"}, schema, f"requests[{idx}]")
    for idx, res in enumerate(fixtures["responses"]):
        _validate_schema(res, {"$ref": "#/$defs/OcrResponse"}, schema, f"responses[{idx}]")
    for idx, eval_res in enumerate(fixtures["mathEvalResults"]):
        _validate_schema(eval_res, {"$ref": "#/$defs/MathEvalResult"}, schema, f"mathEvalResults[{idx}]")


def test_python_sidecar_and_server_models_match_schema():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    fixtures = json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))

    assert list(get_args(protocol.OcrEngine)) == schema["$defs"]["OcrEngine"]["enum"]
    assert list(get_args(protocol.OcrMode)) == schema["$defs"]["OcrMode"]["enum"]
    assert list(get_args(protocol.MathEvalStatus)) == schema["$defs"]["MathEvalStatus"]["enum"]

    req_props = set(schema["$defs"]["OcrRequest"]["properties"])
    res_props = set(schema["$defs"]["OcrResponse"]["properties"])
    assert set(ServerOcrRequest.model_fields) == req_props
    assert set(ServerOcrResponse.model_fields) == res_props

    for req in fixtures["requests"]:
        sidecar_req = protocol.OcrRequest.from_dict(req)
        dumped = sidecar_req.to_dict()
        _validate_schema(dumped, {"$ref": "#/$defs/OcrRequest"}, schema)
        assert dumped == req

        server_req = ServerOcrRequest.model_validate(req)
        server_dumped = server_req.model_dump(exclude_none=True)
        _validate_schema(server_dumped, {"$ref": "#/$defs/OcrRequest"}, schema)
        assert server_dumped == req

    for res in fixtures["responses"]:
        sidecar_res = protocol.OcrResponse.from_dict(res)
        dumped = sidecar_res.to_dict()
        _validate_schema(dumped, {"$ref": "#/$defs/OcrResponse"}, schema)
        assert dumped["clusterId"] == res["clusterId"]
        assert dumped["text"] == res["text"]
        assert dumped.get("evalStatus") == res.get("evalStatus")
        assert dumped.get("evaluated") == res.get("evaluated")
        assert dumped.get("available") == res.get("available")

        server_res = ServerOcrResponse.model_validate(res)
        server_dumped = server_res.model_dump(exclude_unset=True)
        _validate_schema(server_dumped, {"$ref": "#/$defs/OcrResponse"}, schema)


def _run_checked(
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None = None,
    timeout: int = 15,
) -> subprocess.CompletedProcess[str]:
    completed = subprocess.run(
        cmd,
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    assert completed.returncode == 0, (
        f"Command {cmd!r} failed with exit code {completed.returncode}\n"
        f"stdout:\n{completed.stdout}\n"
        f"stderr:\n{completed.stderr}"
    )
    return completed


def test_importing_ocr_worker_spawns_no_child_processes():
    probe = (
        "import subprocess\n"
        "spawned = []\n"
        "orig = subprocess.Popen\n"
        "def tracked(*args, **kwargs):\n"
        "    spawned.append(args)\n"
        "    return orig(*args, **kwargs)\n"
        "subprocess.Popen = tracked\n"
        "from sidecar import ocr_worker, math_eval\n"
        "assert spawned == [], f'Unexpected subprocess spawn on import: {spawned}'\n"
        "assert math_eval._math_worker is None\n"
        "assert ocr_worker._math_worker is None\n"
        "print('OK')\n"
    )
    completed = _run_checked([sys.executable, "-c", probe], cwd=REPO_ROOT, timeout=15)
    assert completed.stdout.strip() == "OK"


def test_tauri_conf_bundles_full_sidecar_package_and_standalone_self_test_passes(tmp_path):
    tauri_conf = json.loads(TAURI_CONF_PATH.read_text(encoding="utf-8"))
    resources = tauri_conf["bundle"]["resources"]
    assert "../sidecar/*.py" in resources
    assert resources["../sidecar/*.py"] == "sidecar/"

    isolated_sidecar = tmp_path / "resources" / "sidecar"
    isolated_sidecar.mkdir(parents=True)
    for py_file in SIDECAR_DIR.glob("*.py"):
        shutil.copy2(py_file, isolated_sidecar / py_file.name)
    shutil.copy2(SCHEMA_PATH, isolated_sidecar / SCHEMA_PATH.name)

    env = dict(os.environ)
    env.pop("PYTHONPATH", None)

    # Verify package import works from isolated resource dir even without repo root.
    _run_checked(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                f"sys.path.insert(0, {str(isolated_sidecar.parent)!r}); "
                "from sidecar import ocr_worker; "
                "assert hasattr(ocr_worker, 'recognize') and hasattr(ocr_worker, 'evaluate_latex_detailed')"
            ),
        ],
        cwd=tmp_path,
        env=env,
        timeout=15,
    )

    cli_help = _run_checked(
        [sys.executable, "-u", str(isolated_sidecar / "ocr_worker.py"), "--help"],
        cwd=tmp_path,
        env=env,
        timeout=15,
    )
    assert "--self-test" in cli_help.stdout

    pytest.importorskip("PIL")
    pytest.importorskip("numpy")
    self_test = _run_checked(
        [sys.executable, "-u", str(isolated_sidecar / "ocr_worker.py"), "--self-test"],
        cwd=tmp_path,
        env=env,
        timeout=20,
    )
    assert "InkOS OCR worker self-test passed" in self_test.stdout


def test_isolated_resource_dir_math_worker_subprocess(tmp_path):
    pytest.importorskip("sympy")
    pytest.importorskip("antlr4")

    isolated_sidecar = tmp_path / "resources" / "sidecar"
    isolated_sidecar.mkdir(parents=True)
    for py_file in SIDECAR_DIR.glob("*.py"):
        shutil.copy2(py_file, isolated_sidecar / py_file.name)

    env = dict(os.environ)
    env.pop("PYTHONPATH", None)
    probe = (
        "import sys; "
        f"sys.path.insert(0, {str(isolated_sidecar.parent)!r}); "
        "from sidecar import ocr_worker; "
        "res = ocr_worker.evaluate_latex_detailed('1 + 2'); "
        "assert res == {'exact': '3', 'numeric': '3', 'evalStatus': 'ok', 'evalError': None}, res; "
        "print('MATH_OK')"
    )
    completed = _run_checked(
        [sys.executable, "-c", probe],
        cwd=tmp_path,
        env=env,
        timeout=20,
    )
    assert completed.stdout.strip() == "MATH_OK"
