"""Versioned compact stroke point codec shared by server-side consumers."""

from __future__ import annotations

import math
from typing import Any


COMPACT_COORDINATE_SCALE = 100


def _quantize(value: Any, scale: int, default: float | int = 0) -> int:
    if value is None:
        value = default
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("Stroke sample must be a finite number")
    if type(value) is int:
        return value * scale
    return math.floor(value * scale + 0.5)


def quantize_stroke_coordinate(value: float) -> int:
    return _quantize(value, COMPACT_COORDINATE_SCALE)


def encode_compact_points(points: list[dict[str, Any]]) -> dict[str, Any]:
    """Encode point dictionaries into the v1 delta schema."""
    if not isinstance(points, list) or not points:
        raise ValueError("Stroke points must be a non-empty list")

    quantized: list[tuple[int, int, int, int, int, int]] = []
    for point in points:
        if not isinstance(point, dict):
            raise ValueError("Stroke point must be an object")
        if "x" not in point or "y" not in point:
            raise ValueError("Stroke points require x and y coordinates")
        quantized.append((
            quantize_stroke_coordinate(point.get("x")),
            quantize_stroke_coordinate(point.get("y")),
            _quantize(point.get("pressure"), 1000, 0.5),
            _quantize(point.get("timestamp"), 1),
            _quantize(point.get("tiltX"), 10),
            _quantize(point.get("tiltY"), 10),
        ))

    x0, y0, _, t0, _, _ = quantized[0]
    deltas: list[int] = []
    previous_x, previous_y, previous_t = x0, y0, t0
    for x, y, pressure, timestamp, _, _ in quantized:
        deltas.extend((x - previous_x, y - previous_y, pressure, timestamp - previous_t))
        previous_x, previous_y, previous_t = x, y, timestamp

    compact: dict[str, Any] = {"v": 1, "x0": x0, "y0": y0, "t0": t0, "d": deltas}
    if any(tilt_x or tilt_y for _, _, _, _, tilt_x, tilt_y in quantized):
        compact["tilt"] = [sample for point in quantized for sample in point[4:6]]
    return compact


def _compact_streams(compact):
    if not isinstance(compact, dict) or type(compact.get("v")) is not int or compact["v"] != 1:
        raise ValueError("Unsupported compact stroke version")
    deltas = compact.get("d")
    if not isinstance(deltas, list) or not deltas or len(deltas) % 4:
        raise ValueError("Malformed compact stroke deltas")
    tilt = compact.get("tilt")
    if "tilt" in compact and (not isinstance(tilt, list) or len(tilt) != len(deltas) // 2):
        raise ValueError("Malformed compact stroke tilt")
    for name in ("x0", "y0", "t0"):
        if type(compact.get(name)) is not int:
            raise ValueError(f"Compact stroke {name} must be an integer")
    return deltas, tilt


def translate_compact_points(compact, dx, dy):
    """Shift validated wire geometry and return the actual quantized displacement."""
    _compact_streams(compact)
    x_shift, y_shift = quantize_stroke_coordinate(dx), quantize_stroke_coordinate(dy)
    x0, y0 = compact["x0"] + x_shift, compact["y0"] + y_shift
    try:
        if not all(map(math.isfinite, (x0, y0, compact["t0"]))):
            raise ValueError("Compact stroke origins must be finite")
    except OverflowError as exc:
        raise ValueError("Compact stroke origins must be finite") from exc
    compact.update(x0=x0, y0=y0)
    return x_shift / COMPACT_COORDINATE_SCALE, y_shift / COMPACT_COORDINATE_SCALE


def _compact_samples(compact):
    deltas, tilt = _compact_streams(compact)
    x, y, timestamp = compact["x0"], compact["y0"], compact["t0"]
    try:
        for index in range(0, len(deltas), 4):
            dx, dy, pressure, dt = deltas[index:index + 4]
            tilt_x, tilt_y = tilt[index // 2:index // 2 + 2] if tilt is not None else (0, 0)
            if any(type(value) is not int for value in (dx, dy, pressure, dt, tilt_x, tilt_y)):
                raise ValueError("Compact stroke samples must be integers")
            x += dx
            y += dy
            timestamp += dt
            if not all(map(math.isfinite, (x, y, timestamp, dx, dy, pressure, dt, tilt_x, tilt_y))):
                raise ValueError("Compact stroke samples must be finite")
            yield x, y, pressure, tilt_x, tilt_y, timestamp
    except OverflowError as exc:
        raise ValueError("Compact stroke samples must be finite") from exc


def compact_points_bounds(compact):
    """Validate the stream and calculate its point extents without expanding it."""
    samples = _compact_samples(compact)
    left, top, *_ = next(samples)
    right, bottom = left, top
    for x, y, *_ in samples:
        left, top, right, bottom = min(left, x), min(top, y), max(right, x), max(bottom, y)
    return tuple(bound / COMPACT_COORDINATE_SCALE for bound in (left, top, right, bottom))


def decode_compact_points(compact: dict[str, Any]) -> list[dict[str, Any]]:
    """Decode compact v1 points into the canonical point dictionary shape."""
    return [
        {"x": x / COMPACT_COORDINATE_SCALE, "y": y / COMPACT_COORDINATE_SCALE,
         "pressure": pressure / 1000, "tiltX": tilt_x / 10, "tiltY": tilt_y / 10,
         "timestamp": timestamp}
        for x, y, pressure, tilt_x, tilt_y, timestamp in _compact_samples(compact)
    ]


def compact_stroke_value(value: dict[str, Any]) -> dict[str, Any]:
    """Return a compact copy of a stroke value when it contains raw points."""
    if not isinstance(value, dict):
        return value
    points = value.get("points")
    if not isinstance(points, list) or not points or "compactPoints" in value:
        return value
    try:
        encoded = encode_compact_points(points)
    except (TypeError, ValueError, OverflowError):
        # Older logs may contain malformed or partially migrated point arrays.
        # Keep those payloads readable and lossless instead of rejecting the op.
        return value
    compact = {key: item for key, item in value.items() if key != "points"}
    compact["compactPoints"] = encoded
    return compact


def expand_stroke_value(value: dict[str, Any]) -> dict[str, Any]:
    """Expand compact points, or legacy d1 points, while retaining input fields."""
    if not isinstance(value, dict):
        return value
    compact = value.get("compactPoints")
    if compact is not None:
        return {**value, "points": decode_compact_points(compact)}
    points = value.get("points")
    if isinstance(points, dict) and isinstance(points.get("d1"), list):
        deltas = points["d1"]
        if len(deltas) % 6:
            raise ValueError("Malformed legacy d1 stroke")
        previous = [0] * 6
        expanded = []
        fields = ("x", "y", "pressure", "tiltX", "tiltY", "timestamp")
        scales = (100, 100, 1000, 10, 10, 10)
        for offset in range(0, len(deltas), 6):
            point = {}
            for column, field in enumerate(fields):
                delta = deltas[offset + column]
                if delta is None and column >= 2:
                    continue
                if type(delta) is not int:
                    raise ValueError("Malformed legacy d1 stroke")
                previous[column] += delta
                point[field] = previous[column] / scales[column]
            expanded.append(point)
        return {**value, "points": expanded}
    return value
