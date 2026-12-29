"""Runtime capacity settings for the sync server."""

from dataclasses import dataclass
from functools import lru_cache
from ipaddress import IPv4Network, IPv6Network, ip_network
import logging
import os
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)


# Keep these values available to health probes and desktop compatibility gates.
SERVER_VERSION = os.environ.get("INKOS_SERVER_VERSION", "0.9.0").strip() or "0.9.0"
API_VERSION = "1"


# Reuse connections across blocking I/O in the app's thread pool.
DEFAULT_DB_POOL_SIZE = 8
# Rooms, session signing, and P2P signaling are local to each process.
DEFAULT_UVICORN_WORKERS = 1

# Default origin link budget: 3 Mbps = 375 KB/s.
DEFAULT_ORIGIN_LINK_BYTES_PER_SEC = 375_000
DEFAULT_ORIGIN_ONLY_BULK_BYTES_PER_SEC = 280_000
DEFAULT_R2_BULK_BYTES_PER_SEC = 240_000
DEFAULT_ORIGIN_ONLY_STREAM_BYTES_PER_SEC = 140_000
DEFAULT_R2_STREAM_BYTES_PER_SEC = 160_000
DEFAULT_EGRESS_BURST_BYTES = 64 * 1024
DEFAULT_EGRESS_STREAM_BURST_BYTES = 32 * 1024
DEFAULT_EGRESS_CHUNK_BYTES = 16 * 1024


def positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
        if value > 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a positive integer")


def _non_negative_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw.strip())
        if value >= 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a non-negative integer")


def _bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    value = raw.strip().lower()
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    return default


@dataclass(frozen=True, slots=True)
class EgressConfig:
    """In-process egress governance budgets and rate limits."""

    enabled: bool
    profile: str
    link_bytes_per_sec: int
    bulk_bytes_per_sec: int
    stream_bytes_per_sec: int
    burst_bytes: int
    stream_burst_bytes: int
    chunk_bytes: int
    shape_local_blobs: bool
    proxy_max_concurrent: int
    blob_max_concurrent: int
    pptx_max_concurrent: int
    proxy_rate_limit_per_min: int
    pptx_rate_limit_per_min: int
    blob_rate_limit_per_min: int
    share_rate_limit_per_min: int
    sync_rate_limit_per_min: int


def _detect_egress_profile(media_backend: str | None = None) -> str:
    configured = os.environ.get("INKOS_EGRESS_PROFILE", "auto").strip().lower()
    if configured in {"r2", "origin_only"}:
        return configured
    if media_backend is not None:
        return "r2" if media_backend != "local" else "origin_only"
    env_backend = os.environ.get("INKOS_MEDIA_STORAGE_BACKEND", "local").strip().lower()
    factory = os.environ.get("INKOS_MEDIA_STORAGE_FACTORY", "").strip()
    if env_backend != "local" or factory:
        return "r2"
    return "origin_only"


def egress_config(media_backend: str | None = None) -> EgressConfig:
    """Resolve egress governance limits for the active deployment profile."""
    enabled = _bool_env("INKOS_EGRESS_ENABLED", True)
    profile = _detect_egress_profile(media_backend)
    is_r2 = profile == "r2"

    link_bps = positive_int_env("INKOS_EGRESS_LINK_BYTES_PER_SEC", DEFAULT_ORIGIN_LINK_BYTES_PER_SEC)
    default_bulk = DEFAULT_R2_BULK_BYTES_PER_SEC if is_r2 else DEFAULT_ORIGIN_ONLY_BULK_BYTES_PER_SEC
    default_stream = DEFAULT_R2_STREAM_BYTES_PER_SEC if is_r2 else DEFAULT_ORIGIN_ONLY_STREAM_BYTES_PER_SEC

    bulk_bps = _non_negative_int_env("INKOS_EGRESS_BULK_BYTES_PER_SEC", min(default_bulk, link_bps))
    stream_bps = _non_negative_int_env("INKOS_EGRESS_STREAM_BYTES_PER_SEC", min(default_stream, bulk_bps or default_stream))
    burst_bytes = positive_int_env(
        "INKOS_EGRESS_BURST_BYTES",
        min(DEFAULT_EGRESS_BURST_BYTES, bulk_bps) if bulk_bps > 0 else DEFAULT_EGRESS_BURST_BYTES,
    )
    stream_burst_bytes = positive_int_env(
        "INKOS_EGRESS_STREAM_BURST_BYTES",
        min(DEFAULT_EGRESS_STREAM_BURST_BYTES, stream_bps) if stream_bps > 0 else DEFAULT_EGRESS_STREAM_BURST_BYTES,
    )
    chunk_bytes = positive_int_env("INKOS_EGRESS_CHUNK_BYTES", DEFAULT_EGRESS_CHUNK_BYTES)
    shape_local_blobs = _bool_env("INKOS_EGRESS_SHAPE_LOCAL_BLOBS", not is_r2)

    return EgressConfig(
        enabled=enabled,
        profile=profile,
        link_bytes_per_sec=link_bps,
        bulk_bytes_per_sec=bulk_bps,
        stream_bytes_per_sec=stream_bps,
        burst_bytes=burst_bytes,
        stream_burst_bytes=stream_burst_bytes,
        chunk_bytes=chunk_bytes,
        shape_local_blobs=shape_local_blobs,
        proxy_max_concurrent=positive_int_env("INKOS_EGRESS_PROXY_MAX_CONCURRENT", 2),
        blob_max_concurrent=positive_int_env("INKOS_EGRESS_BLOB_MAX_CONCURRENT", 4),
        pptx_max_concurrent=positive_int_env("INKOS_EGRESS_PPTX_MAX_CONCURRENT", 2),
        proxy_rate_limit_per_min=positive_int_env("INKOS_EGRESS_PROXY_RATE_LIMIT_PER_MIN", 60),
        pptx_rate_limit_per_min=positive_int_env("INKOS_EGRESS_PPTX_RATE_LIMIT_PER_MIN", 15),
        blob_rate_limit_per_min=positive_int_env("INKOS_EGRESS_BLOB_RATE_LIMIT_PER_MIN", 240),
        share_rate_limit_per_min=positive_int_env("INKOS_EGRESS_SHARE_RATE_LIMIT_PER_MIN", 180),
        sync_rate_limit_per_min=positive_int_env("INKOS_EGRESS_SYNC_RATE_LIMIT_PER_MIN", 240),
    )


def baidu_web_stream_proxy_mode() -> str:
    """Return the configured policy for proxying Baidu web video streams."""
    value = os.environ.get("BAIDU_WEB_STREAM_PROXY_MODE", "owner_only").strip().lower()
    return value if value in {"owner_only", "disabled", "all"} else "owner_only"


def web_video_proxy_allowed(mode: str, allowed_for_user: bool, role: str | None) -> bool:
    if not allowed_for_user or mode == "disabled":
        return False
    return mode == "all" or (mode == "owner_only" and role == "owner")


def normalize_static_cdn_base_url(value: str | None) -> str | None:
    """Validate and normalize an optional CDN/OSS base URL for immutable static assets."""
    raw = (value or "").strip()
    if not raw:
        return None
    try:
        parsed = urlsplit(raw)
        hostname = parsed.hostname
        _ = parsed.port
    except ValueError:
        logger.warning("Ignoring invalid INKOS_STATIC_CDN_BASE_URL")
        return None
    if (parsed.scheme.lower() not in {"http", "https"}
            or not hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment):
        logger.warning("Ignoring invalid INKOS_STATIC_CDN_BASE_URL: must be an http(s) URL without credentials, query, or fragment")
        return None
    scheme = parsed.scheme.lower()
    netloc = parsed.netloc.lower()
    path = parsed.path.rstrip("/")
    return f"{scheme}://{netloc}{path}"


def static_cdn_base_url() -> str | None:
    """Return the configured CDN/OSS base URL for immutable static assets, or None if unset/invalid."""
    return normalize_static_cdn_base_url(os.environ.get("INKOS_STATIC_CDN_BASE_URL"))


@lru_cache(maxsize=16)
def _parse_trusted_proxy_networks(raw: str) -> tuple[IPv4Network | IPv6Network, ...]:
    networks: list[IPv4Network | IPv6Network] = []
    for item in raw.split(","):
        entry = item.strip()
        if not entry:
            continue
        try:
            networks.append(ip_network(entry, strict=False))
        except ValueError:
            continue
    return tuple(networks)


def trusted_proxy_networks() -> tuple[IPv4Network | IPv6Network, ...]:
    """Return configured trusted reverse-proxy networks from INKOS_TRUSTED_PROXY_CIDRS."""
    return _parse_trusted_proxy_networks(os.environ.get("INKOS_TRUSTED_PROXY_CIDRS", ""))
