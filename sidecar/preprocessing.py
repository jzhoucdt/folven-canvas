"""PNG decoding, ink cropping, and image scaling for local OCR."""

from __future__ import annotations

import base64
import io
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from PIL import Image


MAX_IMAGE_EDGE = 2048
MAX_IMAGE_BASE64 = 8 * 1024 * 1024
PNG_DATA_URL = "data:image/png;base64,"
FORMULA_PADDING = 16


def decode_png(encoded):
    if not isinstance(encoded, str) or not encoded or len(encoded) > MAX_IMAGE_BASE64:
        raise ValueError("Expected a nonempty PNG image within the OCR size limit")

    data = base64.b64decode(encoded.removeprefix(PNG_DATA_URL), validate=True)
    # Check the PNG header before Pillow decompresses it.
    if len(data) < 24 or data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        raise ValueError("Expected a PNG image")
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if not (0 < width <= MAX_IMAGE_EDGE and 0 < height <= MAX_IMAGE_EDGE):
        raise ValueError("OCR image exceeds the permitted pixel dimensions")

    from PIL import Image

    with Image.open(io.BytesIO(data), formats=("PNG",)) as image:
        return image.copy()


def _ink_crop(image: Image.Image) -> Image.Image | None:
    import numpy as np
    from PIL import Image

    if "A" in image.getbands() or "transparency" in image.info:
        foreground = image.convert("RGBA")
        image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), foreground)

    luminance = np.asarray(image.convert("L"))
    # Sample the bright paper and estimate its level per row. A faint rule
    # spanning the crop lowers that row's baseline, while dark glyphs survive.
    sample_stride = max(1, image.width // 256)
    sampled_rows = luminance[:, ::sample_stride]
    paper = np.percentile(sampled_rows[::4], 90)
    row_levels = np.clip(np.percentile(sampled_rows, 65, axis=1), paper - 45, paper)
    darkness = row_levels.astype(np.int16)[:, None] - luminance

    # Discard low-contrast paper texture, preserving antialiasing around the ink.
    ink = darkness > 14
    rows = np.flatnonzero(ink.any(axis=1))
    if not rows.size:
        return None
    columns = np.flatnonzero(ink.any(axis=0))
    darkness = darkness[rows[0]:rows[-1] + 1, columns[0]:columns[-1] + 1]
    black_level = max(48, np.percentile(darkness[darkness > 14], 85))
    normalized = np.clip((darkness.astype(np.float32) - 14) / (black_level - 14), 0, 1)
    return Image.fromarray(np.rint(255 * (1 - normalized)).astype(np.uint8))


def _prepare(
    image: Image.Image, target_height: int, max_edge: int, padding: int, shrink: bool,
) -> Image.Image:
    import numpy as np
    from PIL import Image, ImageFilter, ImageOps

    ink = _ink_crop(image)
    if ink is None:
        return Image.new("RGB", (padding * 2, padding * 2), "white")

    if shrink and ink.height > target_height:
        ink_ratio = float((np.asarray(ink) < 180).mean())
        if ink_ratio < 0.018:
            ink = ImageOps.expand(ink, border=1, fill=255).filter(ImageFilter.MinFilter(3))

    height_scale = target_height / ink.height
    if not shrink:
        height_scale = max(1, height_scale)
    scale = min(height_scale, (max_edge - padding * 2) / max(ink.size))
    size = (max(1, round(ink.width * scale)), max(1, round(ink.height * scale)))
    if size != ink.size:
        ink = ink.resize(size, Image.Resampling.LANCZOS)
    return ImageOps.expand(ink, border=padding, fill=255).convert("RGB")


def preprocess_for_formula(image: Image.Image) -> Image.Image:
    """Crop and scale a single expression with room around its outer strokes."""
    return _prepare(image, target_height=128, max_edge=1024, padding=FORMULA_PADDING, shrink=True)


def preprocess_for_text(image: Image.Image) -> Image.Image:
    """Normalize contrast while preserving the scale of larger text blocks."""
    return _prepare(image, target_height=72, max_edge=2048, padding=16, shrink=False)
