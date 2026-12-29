"""Shared file metadata normalization for mounted cloud drives."""

import asyncio
import mimetypes
import re
import time
from collections.abc import Awaitable, Callable
from pathlib import PurePosixPath
from typing import Literal
from urllib.parse import quote, unquote


_KINDS = {
    ".pdf": "pdf", ".docx": "docx", ".pptx": "pptx", ".ppt": "pptx",
    ".mp4": "video", ".webm": "video", ".mov": "video", ".m4v": "video",
    ".mkv": "video", ".ogg": "video", ".ogv": "video",
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image",
    ".gif": "image", ".bmp": "image", ".avif": "image",
}
_MIMES = {
    ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".m4v": "video/mp4", ".mkv": "video/x-matroska", ".ogg": "video/ogg", ".ogv": "video/ogg",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".avif": "image/avif",
}


def classify_supported_kind(name: str, is_dir: bool) -> Literal["pdf", "docx", "pptx", "video", "image"] | None:
    if is_dir:
        return None
    return _KINDS.get(PurePosixPath(name).suffix.lower())


def guess_content_type(filename: str, fallback: str | None = None) -> str:
    extension = PurePosixPath(filename).suffix.lower()
    guessed, _ = mimetypes.guess_type(filename)
    if extension in _MIMES and (not guessed or guessed == "application/octet-stream"):
        return _MIMES[extension]
    if guessed and guessed != "application/octet-stream":
        return guessed
    return fallback or "application/octet-stream"


_SAFE_INLINE_MIME_TYPES = frozenset({
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/bmp",
    "image/avif",
})
_AUDIO_VIDEO_MIME = re.compile(r"(?:audio|video)/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}")
_OGG_MIME_BY_SUFFIX = {".ogg": "video/ogg", ".oga": "audio/ogg", ".ogv": "video/ogg"}


def _is_safe_inline_media_type(media_type: str) -> bool:
    return media_type in _SAFE_INLINE_MIME_TYPES or (
        "+xml" not in media_type and _AUDIO_VIDEO_MIME.fullmatch(media_type) is not None
    )


def resolve_safe_stream_headers(
    upstream_content_type: str | None,
    filename: str,
    *,
    download: bool = False,
) -> tuple[str, dict[str, str]]:
    """Resolve a safe media_type and security headers for proxied cloud drive streams."""
    upstream_type = (upstream_content_type or "").split(";", 1)[0].strip().lower()
    guessed_type = guess_content_type(filename).split(";", 1)[0].strip().lower()

    # For a generic Ogg container, use the app's media type for known Ogg suffixes.
    if "application/ogg" in (upstream_type, guessed_type):
        ogg_type = _OGG_MIME_BY_SUFFIX.get(PurePosixPath(filename).suffix.lower())
        if guessed_type == "application/ogg" and ogg_type:
            guessed_type = ogg_type
        if upstream_type == "application/ogg" and guessed_type in {"audio/ogg", "video/ogg"}:
            upstream_type = ogg_type or guessed_type

    binary_type = "application/octet-stream"
    media_type = guessed_type if upstream_type in {"", binary_type} else upstream_type
    is_safe = (
        _is_safe_inline_media_type(media_type)
        and (guessed_type == binary_type or _is_safe_inline_media_type(guessed_type))
    )

    headers = {
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
    }
    if download or not is_safe:
        safe_name = filename or "download"
        headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(safe_name, safe='')}"
    return media_type if is_safe else binary_type, headers


def normalize_tree_path(path: str) -> str:
    value = str(path or "/").replace("\\", "/")
    while True:
        decoded = unquote(value)
        if decoded == value:
            break
        value = decoded
    segments = [segment for segment in value.split("/") if segment and segment != "."]
    if any(segment == ".." for segment in segments):
        raise ValueError("Path traversal is not allowed")
    return "/" + "/".join(segments)


async def build_folder_tree(
    provider: str,
    root_path: str,
    list_directory: Callable[[str], Awaitable[list[dict]]],
    *,
    max_depth: int = 8,
    max_items: int = 500,
    time_budget: float = 25.0,
) -> dict:
    """Walk a mounted drive with bounded depth, results, time, and cycle detection."""
    root_path = normalize_tree_path(root_path)
    max_depth = max(1, min(10, int(max_depth)))
    max_items = max(1, min(500, int(max_items)))
    deadline = time.monotonic() + time_budget
    root_name = root_path.rstrip("/").split("/")[-1] if root_path != "/" else "/"
    folders = {""}
    files: list[dict] = []
    visited = {root_path.casefold()}
    pending = [(root_path, "", 0)]
    truncated = False
    discovered = 0

    while pending:
        if time.monotonic() >= deadline or discovered >= max_items:
            truncated = True
            break
        current_path, relative_dir, depth = pending.pop(0)
        try:
            entries = await asyncio.wait_for(list_directory(current_path),
                                             timeout=max(0.001, deadline - time.monotonic()))
        except asyncio.TimeoutError:
            truncated = True
            break
        for item in entries:
            if time.monotonic() >= deadline or discovered >= max_items:
                truncated = True
                break
            name = str(item.get("name") or "").strip("/")
            if not name or name in {".", ".."}:
                continue
            path = normalize_tree_path(str(item.get("path") or current_path.rstrip("/") + "/" + name))
            relative_path = "/".join(filter(None, (relative_dir, name)))
            is_dir = bool(item.get("is_dir"))
            discovered += 1
            if is_dir:
                folders.add(relative_path)
                normalized = path.casefold()
                if depth < max_depth and normalized not in visited:
                    visited.add(normalized)
                    pending.append((path, relative_path, depth + 1))
                elif depth < max_depth and normalized in visited:
                    continue
                else:
                    truncated = True
            else:
                files.append({
                    "id": str(item.get("id") or path),
                    "name": name,
                    "path": path,
                    "relative_path": relative_path,
                    "parent_relative_path": relative_dir,
                    "is_dir": False,
                    "size": item.get("size"),
                    "mtime": item.get("mtime"),
                    "supported_kind": item.get("supported_kind") or classify_supported_kind(name, False),
                    "content_type": item.get("content_type") or guess_content_type(name),
                })
        if truncated:
            break

    folders_sorted = sorted(folders, key=lambda path: (path.count("/"), path.casefold()))
    files.sort(key=lambda item: item["relative_path"].casefold())
    return {
        "provider": provider,
        "root_path": root_path,
        "root_name": root_name,
        "folders": folders_sorted,
        "files": files,
        "total_count": len(files),
        "truncated": truncated or bool(pending),
    }
