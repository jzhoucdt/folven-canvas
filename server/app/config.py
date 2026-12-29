"""Runtime capacity settings for the sync server."""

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
# A shared realtime broker is optional for deployments with multiple workers.
DEFAULT_UVICORN_WORKERS = 1
DEFAULT_ROOM_MAX_PARTICIPANTS = 32
MIN_ROOM_MAX_PARTICIPANTS = 1
MAX_ROOM_MAX_PARTICIPANTS = 1024

# WebSocket collaboration room governance defaults for a 3 Mbps (375 KB/s) origin link.
# R2/S3 offload frees origin bandwidth from blob traffic; origin-only reserves extra headroom.
DEFAULT_WS_EGRESS_BYTES_PER_SEC_R2 = 240_000
DEFAULT_WS_EGRESS_BYTES_PER_SEC_ORIGIN = 160_000
DEFAULT_WS_COALESCE_INTERVAL_MS = 50
DEFAULT_WS_PEER_EPHEMERAL_RATE_LIMIT = 45
DEFAULT_WS_MAX_FRAME_BYTES = 65_536


def positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
        if value > 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a positive integer")


def bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    value = raw.strip().lower()
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{name} must be a boolean")


def is_r2_offload_enabled() -> bool:
    """Return True when media blobs are offloaded to R2/S3/custom object storage."""
    backend = os.environ.get("INKOS_MEDIA_STORAGE_BACKEND", "local").strip().lower()
    return backend in {"s3", "dual", "custom"}


def ws_room_egress_bytes_per_sec() -> int:
    """Return the per-room WebSocket egress byte budget (bytes/sec)."""
    default = DEFAULT_WS_EGRESS_BYTES_PER_SEC_R2 if is_r2_offload_enabled() else DEFAULT_WS_EGRESS_BYTES_PER_SEC_ORIGIN
    return positive_int_env("INKOS_WS_ROOM_EGRESS_BYTES_PER_SEC", default)


def ws_coalesce_interval_ms() -> int:
    """Return the base per-room ephemeral coalescing tick interval in milliseconds."""
    return positive_int_env("INKOS_WS_COALESCE_INTERVAL_MS", DEFAULT_WS_COALESCE_INTERVAL_MS)


def ws_peer_ephemeral_rate_limit() -> int:
    """Return the maximum incoming ephemeral frames per second accepted from one peer."""
    return positive_int_env("INKOS_WS_PEER_EPHEMERAL_MAX_FPS", DEFAULT_WS_PEER_EPHEMERAL_RATE_LIMIT)


def ws_per_message_deflate_enabled() -> bool:
    """Return whether uvicorn should negotiate WebSocket permessage-deflate compression."""
    return bool_env("INKOS_WS_PER_MESSAGE_DEFLATE", True)


def ws_max_frame_bytes() -> int:
    """Return the maximum WebSocket frame payload size passed to uvicorn."""
    return positive_int_env("INKOS_WS_MAX_SIZE", DEFAULT_WS_MAX_FRAME_BYTES)


def room_max_participants() -> int:
    """Return the configured maximum number of concurrent participants per share room."""
    raw = os.environ.get("INKOS_ROOM_MAX_PARTICIPANTS", "").strip()
    try:
        value = int(raw) if raw else DEFAULT_ROOM_MAX_PARTICIPANTS
        if MIN_ROOM_MAX_PARTICIPANTS <= value <= MAX_ROOM_MAX_PARTICIPANTS:
            return value
    except ValueError:
        pass
    raise ValueError(
        f"INKOS_ROOM_MAX_PARTICIPANTS must be an integer between "
        f"{MIN_ROOM_MAX_PARTICIPANTS} and {MAX_ROOM_MAX_PARTICIPANTS}"
    )


def realtime_redis_url() -> str | None:
    return os.environ.get("INKOS_REALTIME_REDIS_URL", "").strip() or None


def resolve_uvicorn_workers() -> int:
    workers = positive_int_env("INKOS_UVICORN_WORKERS", DEFAULT_UVICORN_WORKERS)
    if workers > 1 and not realtime_redis_url():
        logger.warning(
            "INKOS_UVICORN_WORKERS=%s is configured without INKOS_REALTIME_REDIS_URL. "
            "Rooms, password unlock sessions, and P2P signaling are process-local. "
            "Use one worker or configure the shared broker. Sticky routing must otherwise "
            "keep related clients and requests on the same worker.",
            workers,
        )
    return workers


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
