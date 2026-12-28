"""AST-based drift check between Python imports, requirements manifests, package.json overrides, and notices."""

from __future__ import annotations

import ast
import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
NOTICES_PATH = REPO_ROOT / "THIRD_PARTY_NOTICES.md"
ACKNOWLEDGEMENTS_PATH = REPO_ROOT / "ACKNOWLEDGEMENTS.md"
PACKAGE_JSON_PATH = REPO_ROOT / "package.json"

REQUIREMENT_FILES: dict[str, Path] = {
    "server": REPO_ROOT / "server" / "requirements.txt",
    "postgres": REPO_ROOT / "server" / "requirements-postgres.txt",
    "ocr": REPO_ROOT / "server" / "requirements-ocr.txt",
    "mcp": REPO_ROOT / "mcp" / "requirements.txt",
    "mcp-http": REPO_ROOT / "mcp" / "requirements-http.txt",
}

# Map Python import top-level module names to canonical PEP 503 distribution names.
IMPORT_TO_DIST: dict[str, str] = {
    "antlr4": "antlr4-python3-runtime",
    "cv2": "opencv-python",
    "huggingface_hub": "huggingface-hub",
    "jwt": "pyjwt",
    "pil": "pillow",
    "psycopg_pool": "psycopg-pool",
    "rapid_latex_ocr": "rapid-latex-ocr",
    "rapidocr_onnxruntime": "rapidocr-onnxruntime",
}

# Internal repository top-level packages / modules.
INTERNAL_MODULES: set[str] = {
    "app",
    "ink_glyphs",
    "ink_mcp_http",
    "ink_mcp_server",
    "ink_render",
    "ink_store",
    "server",
    "sidecar",
    "tools",
}

# Transitive dependencies explicitly documented in THIRD_PARTY_NOTICES.md Section 7.
DOCUMENTED_TRANSITIVE_IMPORTS: dict[str, set[str]] = {
    "sidecar": {"mpmath"},
}

STDLIB_MODULES: set[str] = set(sys.stdlib_module_names) | set(sys.builtin_module_names)


def _normalize_dist_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name.strip().lower())


def _parse_requirements(path: Path) -> list[str]:
    """Return canonical distribution names declared directly in a requirements file (excluding -r)."""
    packages: list[str] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line or line.startswith("-"):
            continue
        # Strip environment markers, version specifiers, and extras.
        line = line.split(";", 1)[0].strip()
        match = re.match(r"^([A-Za-z0-9_.-]+)", line)
        if match:
            packages.append(_normalize_dist_name(match.group(1)))
    return packages


def _handler_catches_import_error(handler: ast.ExceptHandler) -> bool:
    if handler.type is None:
        return True
    names: list[str] = []
    if isinstance(handler.type, ast.Name):
        names.append(handler.type.id)
    elif isinstance(handler.type, ast.Tuple):
        for elt in handler.type.elts:
            if isinstance(elt, ast.Name):
                names.append(elt.id)
    return any(n in {"ImportError", "ModuleNotFoundError", "Exception"} for n in names)


def _is_internal_mcp_import(module: str | None) -> bool:
    """Distinguish local repo `mcp.<module>` imports from the third-party `mcp` SDK."""
    if not module or not module.startswith("mcp."):
        return False
    sub = module.split(".", 2)[1]
    mcp_dir = REPO_ROOT / "mcp"
    return (mcp_dir / f"{sub}.py").is_file() or (mcp_dir / sub).is_dir()


def _collect_ast_imports(root: Path) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    """Scan Python files under `root` (skipping `tests/`).

    Returns (unguarded_imports, guarded_imports) mapping canonical dist name -> set of `file:line`.
    """
    unguarded: dict[str, set[str]] = {}
    guarded: dict[str, set[str]] = {}

    class _ImportVisitor(ast.NodeVisitor):
        def __init__(self, rel_path: str) -> None:
            self.rel_path = rel_path
            self.guard_depth = 0

        def _record(self, top_module: str, lineno: int, full_module: str | None = None) -> None:
            if top_module in STDLIB_MODULES or top_module in INTERNAL_MODULES:
                return
            if top_module == "mcp" and _is_internal_mcp_import(full_module):
                return
            dist = IMPORT_TO_DIST.get(top_module.lower(), _normalize_dist_name(top_module))
            target = guarded if self.guard_depth > 0 else unguarded
            target.setdefault(dist, set()).add(f"{self.rel_path}:{lineno}")

        def visit_Try(self, node: ast.Try) -> None:
            is_import_guard = any(_handler_catches_import_error(h) for h in node.handlers)
            if is_import_guard:
                self.guard_depth += 1
                for stmt in node.body:
                    self.visit(stmt)
                self.guard_depth -= 1
                for handler in node.handlers:
                    self.visit(handler)
                for stmt in node.orelse:
                    self.visit(stmt)
                for stmt in node.finalbody:
                    self.visit(stmt)
            else:
                self.generic_visit(node)

        def visit_Import(self, node: ast.Import) -> None:
            for alias in node.names:
                top = alias.name.split(".", 1)[0]
                self._record(top, node.lineno, alias.name)

        def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
            if node.level == 0 and node.module:
                top = node.module.split(".", 1)[0]
                self._record(top, node.lineno, node.module)

    for py_file in sorted(root.rglob("*.py")):
        if "tests" in py_file.parts:
            continue
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        _ImportVisitor(py_file.relative_to(REPO_ROOT).as_posix()).visit(tree)

    return unguarded, guarded


def _extract_section(markdown: str, heading_prefix: str) -> str:
    """Return the content of a markdown section starting at `heading_prefix` until the next heading of same/higher level."""
    level = len(heading_prefix) - len(heading_prefix.lstrip("#"))
    lines = markdown.splitlines()
    start_idx = None
    for idx, line in enumerate(lines):
        if line.startswith(heading_prefix):
            start_idx = idx
            break
    assert start_idx is not None, f"Section not found: {heading_prefix}"

    end_idx = len(lines)
    heading_re = re.compile(rf"^#{{1,{level}}}\s")
    for idx in range(start_idx + 1, len(lines)):
        if heading_re.match(lines[idx]):
            end_idx = idx
            break
    return "\n".join(lines[start_idx:end_idx])


def _extract_python_notice_rows(section_24: str) -> dict[str, str]:
    """Return mapping of canonical package name -> scope column text from Section 2.4 table."""
    packages: dict[str, str] = {}
    for line in section_24.splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) < 5 or cells[0] in {"范围", "---"} or set(cells[0]) == {"-"}:
            continue
        scope_cell, pkg_cell = cells[0], cells[1]
        for token in re.findall(r"`([^`]+)`", pkg_cell):
            base = token.split("[", 1)[0].strip()
            packages[_normalize_dist_name(base)] = scope_cell
    return packages


def _collect_package_json_overrides(overrides: object) -> dict[str, str]:
    """Recursively collect leaf `{pkg: version}` pins from package.json `overrides`."""
    pinned: dict[str, str] = {}
    if isinstance(overrides, dict):
        for key, value in overrides.items():
            if isinstance(value, str):
                pinned[key] = value
            elif isinstance(value, dict):
                pinned.update(_collect_package_json_overrides(value))
    return pinned


def test_python_ast_imports_match_requirements_manifests() -> None:
    declared_by_file = {name: set(_parse_requirements(path)) for name, path in REQUIREMENT_FILES.items()}
    all_declared = set().union(*declared_by_file.values())

    scope_expectations: list[tuple[str, Path, set[str]]] = [
        ("server/app", REPO_ROOT / "server" / "app", declared_by_file["server"]),
        ("mcp", REPO_ROOT / "mcp", declared_by_file["mcp"] | declared_by_file["mcp-http"]),
        ("sidecar", REPO_ROOT / "sidecar", declared_by_file["ocr"]),
    ]

    for scope_name, root_dir, allowed_dists in scope_expectations:
        unguarded, guarded = _collect_ast_imports(root_dir)
        allowed_transitive = DOCUMENTED_TRANSITIVE_IMPORTS.get(scope_name, set())

        missing_unguarded = {
            dist: sorted(locs)
            for dist, locs in unguarded.items()
            if dist not in allowed_dists and dist not in allowed_transitive
        }
        assert not missing_unguarded, (
            f"Undeclared Python imports in {scope_name}: {missing_unguarded}"
        )

        missing_guarded = {
            dist: sorted(locs)
            for dist, locs in guarded.items()
            if dist not in all_declared and dist not in allowed_transitive
        }
        assert not missing_guarded, (
            f"Guarded Python imports in {scope_name} missing from all requirements*.txt: {missing_guarded}"
        )


def test_third_party_notices_python_section_aligned() -> None:
    notices = NOTICES_PATH.read_text(encoding="utf-8")
    section_24 = _extract_section(notices, "### 2.4 Python")

    declared_lists = {name: _parse_requirements(path) for name, path in REQUIREMENT_FILES.items()}
    all_declared = set().union(*declared_lists.values())
    noticed_python = _extract_python_notice_rows(section_24)

    missing_from_notices = sorted(all_declared - set(noticed_python))
    extra_in_notices = sorted(set(noticed_python) - all_declared)
    assert not missing_from_notices, f"Declared Python packages missing from THIRD_PARTY_NOTICES.md §2.4: {missing_from_notices}"
    assert not extra_in_notices, f"Stale Python packages in THIRD_PARTY_NOTICES.md §2.4: {extra_in_notices}"

    # Verify starlette scope covers both 服务端 and HTTP.
    starlette_scope = noticed_python.get("starlette", "")
    assert "服务端" in starlette_scope and "HTTP" in starlette_scope, (
        f"Expected starlette scope to include 服务端 and HTTP, got: {starlette_scope!r}"
    )

    # Verify heading counts match actual subsection totals.
    m_total = re.search(r"^## 2\. 直接依赖（(\d+) 项）", notices, re.MULTILINE)
    m_21 = re.search(r"^### 2\.1 前端运行时（(\d+)）", notices, re.MULTILINE)
    m_22 = re.search(r"^### 2\.2 前端开发、构建与测试（(\d+)）", notices, re.MULTILINE)
    m_23 = re.search(r"^### 2\.3 原生端 Rust（(\d+)）", notices, re.MULTILINE)
    m_24 = re.search(r"^### 2\.4 Python（(\d+)）", notices, re.MULTILINE)
    assert all([m_total, m_21, m_22, m_23, m_24]), "Missing Section 2 dependency count headings"
    assert int(m_24.group(1)) == len(all_declared), (
        f"Section 2.4 count {m_24.group(1)} != unique declared Python packages {len(all_declared)}"
    )
    expected_total = sum(int(m.group(1)) for m in (m_21, m_22, m_23, m_24))
    assert int(m_total.group(1)) == expected_total, (
        f"Section 2 total count {m_total.group(1)} != sum of subsections {expected_total}"
    )

    # Verify per-file declaration counts in Section 2.4 intro match actual files.
    expected_counts = "、".join(
        str(len(declared_lists[key]))
        for key in ("server", "postgres", "ocr", "mcp", "mcp-http")
    )
    assert f"各有 {expected_counts} 条直接声明" in section_24, (
        f"Section 2.4 per-file counts do not match expected '{expected_counts}'"
    )


def test_package_json_overrides_and_runtime_components_documented() -> None:
    notices = NOTICES_PATH.read_text(encoding="utf-8")
    section_7 = _extract_section(notices, "## 7. ")
    acknowledgements = ACKNOWLEDGEMENTS_PATH.read_text(encoding="utf-8")
    section_6_ack = _extract_section(acknowledgements, "## 六、")

    pkg_data = json.loads(PACKAGE_JSON_PATH.read_text(encoding="utf-8"))
    overrides = _collect_package_json_overrides(pkg_data.get("overrides", {}))
    assert overrides, "Expected package.json overrides to be non-empty"
    for pkg_name, pinned_version in overrides.items():
        assert pkg_name in notices and pinned_version in notices, (
            f"package.json override {pkg_name}@{pinned_version} must be documented in THIRD_PARTY_NOTICES.md"
        )

    # Verify Section 7 documents transitive/statically-linked/external runtime components.
    for required_token in (
        "mpmath",
        "tslib",
        "1.11.1",
        "Apache-2.0",
        "ring",
        "0.17.14",
        "webpki-roots",
        "1.0.12",
        "CDLA-Permissive-2.0",
        "AliyunCaptcha.js",
        "o.alicdn.com",
    ):
        assert required_token in section_7, (
            f"Expected {required_token!r} in THIRD_PARTY_NOTICES.md Section 7"
        )

    # Verify ACKNOWLEDGEMENTS.md Section 6 discloses optional AliyunCaptcha.js and offline independence.
    for required_token in ("AliyunCaptcha.js", "o.alicdn.com", "captcha_enabled"):
        assert required_token in section_6_ack, (
            f"Expected {required_token!r} in ACKNOWLEDGEMENTS.md Section 6"
        )
