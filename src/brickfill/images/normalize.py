"""Deterministic image normalization: flat background, product cropped and centred on a square canvas (design §4.10).

No generative step: the output pixels are the source's pixels, cropped, scaled and placed on a flat background. Order:

1. decode safely, EXIF transpose, alpha onto white, ICC to sRGB, all metadata dropped (``measure.decode_image``);
2. background: only when the border ring is uniform and light, the background connected to the border (flood fill, not a
   global threshold, so a white product keeps its interior whites) is replaced by the configured colour, feathered ~1 px;
   otherwise the image is flagged ``IMG_BG_NOT_NORMALIZABLE`` (unless ``allow_non_white``);
3. crop to the foreground box, pad to the square canvas;
4. scale so the product's long side is ``fill_ratio`` of the canvas, never enlarging more than 2x (else ``IMG_LOW_RESOLUTION``);
5. LANCZOS resample, encode JPEG (or WebP) with no EXIF, ICC or XMP. Renditions: normalized, preview (<= 1200), thumb (<= 400).

Inputs larger than twice the canvas are box-reduced first so memory and time stay bounded (``pre_reduce``).
"""

from __future__ import annotations

import io
import math
import re
from dataclasses import dataclass

from PIL import Image, ImageChops, ImageFilter

from brickfill.images.measure import (
    BG_TOLERANCE,
    ImageRejected,
    analyze_background,
    colour_distance,
    decode_image,
)

IMG_BG_NOT_NORMALIZABLE = "IMG_BG_NOT_NORMALIZABLE"
IMG_LOW_RESOLUTION = "IMG_LOW_RESOLUTION"
IMG_NO_FOREGROUND = "IMG_NO_FOREGROUND"
MAX_UPSCALE = 2.0
FEATHER_RADIUS = 1.0
PREVIEW_SIDE = 1200
THUMB_SIDE = 400
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")

__all__ = ["ImageRejected", "NormalizeSettings", "Normalized", "normalize_image"]


@dataclass(frozen=True)
class NormalizeSettings:
    """The ``images.*`` rules this stage reads (defaults as in design §4.10)."""

    canvas: int = 2000
    fill_ratio: float = 0.85
    background: str = "#FFFFFF"
    allow_non_white: bool = False
    format: str = "jpeg"  # jpeg | webp
    quality: int = 90

    def __post_init__(self) -> None:
        if not 64 <= self.canvas <= 8000:
            raise ValueError("canvas must be between 64 and 8000 px")
        if not 0.1 <= self.fill_ratio <= 1.0:
            raise ValueError("fill_ratio must be between 0.1 and 1.0")
        if not _HEX.match(self.background):
            raise ValueError("background must be a #RRGGBB colour")
        if self.format not in ("jpeg", "webp"):
            raise ValueError("format must be jpeg or webp")
        if not 1 <= self.quality <= 100:
            raise ValueError("quality must be between 1 and 100")

    @property
    def rgb(self) -> tuple[int, int, int]:
        return int(self.background[1:3], 16), int(self.background[3:5], 16), int(self.background[5:7], 16)


@dataclass(frozen=True)
class Normalized:
    normalized: bytes
    preview: bytes
    thumb: bytes
    extension: str  # jpg | webp
    treatments: tuple[str, ...]  # steps applied, in order
    flags: tuple[str, ...]  # IMG_* codes the verdict stage turns into CHECK
    upscale_factor: float  # enlargement the product needed to reach ``fill_ratio`` (< 1 means it was shrunk)


def normalize_image(content: bytes, settings: NormalizeSettings | None = None) -> Normalized:
    """Normalize one downloaded image; raises :class:`ImageRejected` for bytes that are not a usable still image."""
    cfg = settings or NormalizeSettings()
    decoded = decode_image(content)
    image = decoded.image
    treatments = list(decoded.treatments)
    flags: list[str] = []

    reduction = 1
    if max(image.size) > 2 * cfg.canvas:
        reduction = math.ceil(max(image.size) / (2 * cfg.canvas))
        image = image.reduce(reduction)
        treatments.append("pre_reduce")

    bg = analyze_background(image)
    pad_colour = cfg.rgb
    if bg.box is None:
        flags.append(IMG_NO_FOREGROUND)
        crop = image
        treatments.append("bg_skipped")
    elif bg.light_uniform:
        crop = _replace_background(image, bg, cfg.rgb)
        treatments.append("bg_normalize")
    else:
        crop = _crop_to_box(image, bg.small.size, bg.box)
        treatments.append("bg_skipped")
        if cfg.allow_non_white:
            pad_colour = bg.colour
        else:
            flags.append(IMG_BG_NOT_NORMALIZABLE)

    longest = max(crop.size)
    target = cfg.fill_ratio * cfg.canvas
    needed = target / (longest * reduction)  # in the original's pixels
    if needed > MAX_UPSCALE:
        flags.append(IMG_LOW_RESOLUTION)
    scale = min(target / longest, MAX_UPSCALE * reduction)
    new_w = min(cfg.canvas, max(1, round(crop.size[0] * scale)))
    new_h = min(cfg.canvas, max(1, round(crop.size[1] * scale)))
    placed = crop.resize((new_w, new_h), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (cfg.canvas, cfg.canvas), pad_colour)
    canvas.paste(placed, ((cfg.canvas - new_w) // 2, (cfg.canvas - new_h) // 2))
    treatments += ["crop_pad", "scale", "encode"]

    return Normalized(
        normalized=_encode(canvas, cfg, cfg.quality),
        preview=_encode(_fit(canvas, PREVIEW_SIDE), cfg, 85),
        thumb=_encode(_fit(canvas, THUMB_SIDE), cfg, 80),
        extension="jpg" if cfg.format == "jpeg" else "webp",
        treatments=tuple(treatments),
        flags=tuple(flags),
        upscale_factor=needed,
    )


def _scaled_region(
    small_box: tuple[int, int, int, int], small_size: tuple[int, int], full_size: tuple[int, int], pad: int
) -> tuple[int, int, int, int]:
    """``small_box`` (+ ``pad`` small pixels) in full-size coordinates, clamped to the image."""
    fx, fy = full_size[0] / small_size[0], full_size[1] / small_size[1]
    return (
        max(0, math.floor((small_box[0] - pad) * fx)),
        max(0, math.floor((small_box[1] - pad) * fy)),
        min(full_size[0], math.ceil((small_box[2] + pad) * fx)),
        min(full_size[1], math.ceil((small_box[3] + pad) * fy)),
    )


def _crop_to_box(image: Image.Image, small_size: tuple[int, int], box: tuple[int, int, int, int]) -> Image.Image:
    return image.crop(_scaled_region(box, small_size, image.size, 0))


def _replace_background(image: Image.Image, bg, colour: tuple[int, int, int]) -> Image.Image:
    """Crop to the foreground and replace the border-connected background with ``colour`` (feathered)."""
    small_size = bg.small.size
    pad = 1
    region = _scaled_region(bg.box, small_size, image.size, pad)
    crop = image.crop(region)
    # border-connected background, grown by one working pixel so the full-resolution colour test decides the edge
    sx0, sy0 = max(0, bg.box[0] - pad), max(0, bg.box[1] - pad)
    sx1, sy1 = min(small_size[0], bg.box[2] + pad), min(small_size[1], bg.box[3] + pad)
    zone = (
        bg.connected.filter(ImageFilter.MaxFilter(3))
        .crop((sx0, sy0, sx1, sy1))
        .resize(crop.size, Image.Resampling.NEAREST)
    )
    like = colour_distance(crop, bg.colour).point(lambda v: 255 if v <= BG_TOLERANCE else 0)
    background = ImageChops.darker(zone, like)
    foreground = ImageChops.invert(background)
    # drop specks outside the (opened) foreground found on the working copy
    keep = ImageChops.invert(bg.connected).filter(ImageFilter.MinFilter(3)).filter(ImageFilter.MaxFilter(3))
    keep = keep.filter(ImageFilter.MaxFilter(3)).crop((sx0, sy0, sx1, sy1)).resize(crop.size, Image.Resampling.NEAREST)
    foreground = ImageChops.darker(foreground, keep)
    box = foreground.getbbox()
    alpha = foreground.filter(ImageFilter.GaussianBlur(FEATHER_RADIUS))
    flat = Image.composite(crop, Image.new("RGB", crop.size, colour), alpha)
    return flat.crop(box) if box else flat


def _fit(canvas: Image.Image, side: int) -> Image.Image:
    if canvas.size[0] <= side:
        return canvas
    return canvas.resize((side, side), Image.Resampling.LANCZOS)


def _encode(image: Image.Image, cfg: NormalizeSettings, quality: int) -> bytes:
    out = io.BytesIO()
    if cfg.format == "jpeg":
        image.save(out, "JPEG", quality=quality, subsampling=0, optimize=False, progressive=False)
    else:
        image.save(out, "WEBP", quality=quality, method=4)
    return out.getvalue()
