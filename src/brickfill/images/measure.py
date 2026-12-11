"""Deterministic image measurement, safe decoding, dedupe and the size pre-filter (design §4.10, IMG-2).

Pillow only (no numpy, no network): the same bytes and the same pinned Pillow give the same numbers.

Decode safety, in order: the header is read first and the image is refused when its format is not JPEG/PNG/WebP, when it
declares more than ``MAX_PIXELS`` (50 MP, imgproxy P1; checked on the header so an 80 MP file that is 80 KB on the wire is
never decoded) or when it has more than one frame; then ``verify()`` and a fresh open; then EXIF transpose, alpha flattened
onto white and non-sRGB profiles converted to sRGB. Pillow's own bomb guard stays on as a second line, and its warning is
turned into a refusal.
"""

from __future__ import annotations

import hashlib
import io
import warnings
from collections.abc import Sequence
from dataclasses import dataclass

from PIL import Image, ImageChops, ImageCms, ImageDraw, ImageFilter, ImageOps, ImageStat

from brickfill.images.models import Measured

MAX_PIXELS = 50_000_000
WORK_SIDE = 512  # long side of the grayscale/colour working copy
RING_FRACTION = 0.04  # outer ring used to read the background
BG_STD_MAX = 8.0  # ring colour spread (per channel) up to which the background counts as uniform
BG_TOLERANCE = 12  # max per-channel distance from the background colour that still counts as background
BG_LIGHT_MIN = 80.0  # L* from which a uniform background is "light" (normalizable)
CENTER_TOLERANCE = 0.10  # foreground centre within 10 % of the image centre
DHASH_MAX_DISTANCE = 6
REJECT_BELOW = 600
MIN_SIDE = 1000
IMG_TOO_SMALL = "IMG_TOO_SMALL"
IMG_LOW_RESOLUTION = "IMG_LOW_RESOLUTION"

_FORMATS = {"JPEG": "jpeg", "MPO": "jpeg", "PNG": "png", "WEBP": "webp"}  # MPO: the JPEG many phones write
_LAPLACIAN = ImageFilter.Kernel(
    (3, 3), (0, 1, 0, 1, -4, 1, 0, 1, 0), scale=8, offset=128
)  # |response| <= 1020 / 8: nothing clips


class ImageRejected(ValueError):
    """The bytes are not a usable still image. ``code`` is an IMG_* failure code (never prose)."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code


@dataclass(frozen=True)
class Decoded:
    image: Image.Image  # RGB, upright, sRGB, flat on white, fully loaded
    source_format: str  # jpeg | png | webp
    treatments: tuple[str, ...] = ()


def decode_image(content: bytes) -> Decoded:
    """Decode safely; raises :class:`ImageRejected` for anything that is not a single-frame JPEG/PNG/WebP."""
    if not content:
        raise ImageRejected("IMG_DECODE_FAILED", "empty")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            probe = Image.open(io.BytesIO(content))
            fmt = _FORMATS.get(probe.format or "")
            if fmt is None:
                raise ImageRejected("IMG_DECODE_FAILED", "format not allowed")
            width, height = probe.size
            if width <= 0 or height <= 0:
                raise ImageRejected("IMG_DECODE_FAILED", "no pixels")
            if width * height > MAX_PIXELS:
                raise ImageRejected("IMG_TOO_MANY_PIXELS", f"{width}x{height}")
            if probe.format != "MPO" and (getattr(probe, "n_frames", 1) > 1 or getattr(probe, "is_animated", False)):
                raise ImageRejected("IMG_ANIMATED", "more than one frame")
            probe.verify()
            image = Image.open(io.BytesIO(content))  # verify() leaves the first object unusable
            image.load()
    except ImageRejected:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ImageRejected("IMG_TOO_MANY_PIXELS", type(exc).__name__) from exc
    except (OSError, ValueError, SyntaxError, EOFError, Image.UnidentifiedImageError, MemoryError) as exc:
        raise ImageRejected("IMG_DECODE_FAILED", type(exc).__name__) from exc
    try:
        return _to_srgb_rgb(image, fmt)
    except ImageRejected:
        raise
    except (OSError, ValueError, MemoryError) as exc:
        raise ImageRejected("IMG_DECODE_FAILED", type(exc).__name__) from exc


def _to_srgb_rgb(image: Image.Image, fmt: str) -> Decoded:
    treatments: list[str] = []
    icc = image.info.get("icc_profile")
    try:
        if int(image.getexif().get(0x0112, 1)) not in (0, 1):
            transposed = ImageOps.exif_transpose(image)
            if transposed is not None:
                image = transposed
                treatments.append("exif_transpose")
    except (OSError, ValueError, TypeError, SyntaxError):  # a broken EXIF block must not lose the picture
        pass
    if image.mode in ("I;16", "I;16L", "I;16B", "I", "F"):
        image = image.point(lambda v: v / 256).convert("L") if image.mode.startswith("I") else image.convert("L")
    if "A" in image.getbands() or "transparency" in image.info:
        rgba = image.convert("RGBA")
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba, mask=rgba.getchannel("A"))
        image = flat
        treatments.append("alpha_flatten")
    if image.mode == "CMYK" and not icc:
        image = image.convert("RGB")
    elif image.mode in ("RGB", "CMYK") and icc:
        converted = _icc_to_srgb(image, icc)
        if converted is not None:
            image = converted
            treatments.append("icc_to_srgb")
        elif image.mode == "CMYK":
            image = image.convert("RGB")
    if image.mode != "RGB":
        image = image.convert("RGB")
    return Decoded(image, fmt, tuple(treatments))


def _icc_to_srgb(image: Image.Image, icc: bytes) -> Image.Image | None:
    """The image in sRGB, or None when it already is sRGB or the profile cannot be used."""
    try:
        source = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        if "srgb" in ImageCms.getProfileDescription(source).casefold():
            return None
        return ImageCms.profileToProfile(image, source, ImageCms.createProfile("sRGB"), outputMode="RGB")
    except (ImageCms.PyCMSError, OSError, ValueError, TypeError):
        return None


# --- background / foreground analysis (shared with normalize) ----------------------------------------------------


@dataclass(frozen=True)
class Background:
    colour: tuple[int, int, int]  # median colour of the border ring
    spread: float  # largest per-channel std of the ring
    lightness: float  # L* of ``colour`` (0..100)
    uniform: bool
    small: Image.Image  # the working copy the masks below live in
    connected: Image.Image  # "L", 255 where background connected to the border
    box: tuple[int, int, int, int] | None  # foreground box in ``small`` coordinates; None = nothing found

    @property
    def light_uniform(self) -> bool:
        return self.uniform and self.lightness >= BG_LIGHT_MIN


def working_copy(image: Image.Image, side: int = WORK_SIDE) -> Image.Image:
    """The image shrunk (never enlarged) so its long side is at most ``side`` px."""
    width, height = image.size
    longest = max(width, height)
    if longest <= side:
        return image.copy()
    scale = side / longest
    return image.resize((max(1, round(width * scale)), max(1, round(height * scale))), Image.Resampling.LANCZOS)


def _lightness(rgb: tuple[int, int, int]) -> float:
    def lin(c: int) -> float:
        v = c / 255
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4

    y = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
    return 116 * y ** (1 / 3) - 16 if y > 216 / 24389 else y * 24389 / 27


def _ring_stats(small: Image.Image) -> tuple[tuple[int, int, int], float]:
    width, height = small.size
    t = max(1, round(RING_FRACTION * min(width, height)))
    strips = [small.crop((0, 0, width, t)), small.crop((0, height - t, width, height))]
    if height - 2 * t > 0:
        strips += [small.crop((0, t, t, height - t)), small.crop((width - t, t, width, height - t))]
    channels: list[list[int]] = [[], [], []]
    for strip in strips:
        for pixel in strip.get_flattened_data():
            for i in range(3):
                channels[i].append(pixel[i])
    median = tuple(sorted(c)[len(c) // 2] for c in channels)
    spread = 0.0
    for c in channels:
        mean = sum(c) / len(c)
        spread = max(spread, (sum((v - mean) ** 2 for v in c) / len(c)) ** 0.5)
    return (int(median[0]), int(median[1]), int(median[2])), spread


def colour_distance(image: Image.Image, colour: tuple[int, int, int]) -> Image.Image:
    """ "L" image: per pixel, the largest per-channel distance to ``colour``."""
    diff = ImageChops.difference(image, Image.new("RGB", image.size, colour))
    r, g, b = diff.split()
    return ImageChops.lighter(ImageChops.lighter(r, g), b)


def _connected_background(small: Image.Image, colour: tuple[int, int, int]) -> Image.Image:
    """Background-coloured pixels reachable from the border (4-connected): interior look-alikes stay foreground."""
    work = colour_distance(small, colour).point(lambda v: 255 if v <= BG_TOLERANCE else 0)
    width, height = work.size
    px = work.load()
    seeds = [(x, 0) for x in range(width)] + [(x, height - 1) for x in range(width)]
    seeds += [(0, y) for y in range(height)] + [(width - 1, y) for y in range(height)]
    for x, y in seeds:
        if px[x, y] == 255:
            ImageDraw.floodfill(work, (x, y), 128, thresh=0)
    return work.point(lambda v: 255 if v == 128 else 0)


def _foreground_box(connected: Image.Image) -> tuple[int, int, int, int] | None:
    foreground = ImageChops.invert(connected).filter(ImageFilter.MinFilter(3)).filter(ImageFilter.MaxFilter(3))
    return foreground.getbbox()


def analyze_background(image: Image.Image) -> Background:
    small = working_copy(image)
    colour, spread = _ring_stats(small)
    connected = _connected_background(small, colour)
    return Background(
        colour=colour,
        spread=spread,
        lightness=_lightness(colour),
        uniform=spread <= BG_STD_MAX,
        small=small,
        connected=connected,
        box=_foreground_box(connected),
    )


# --- measure -------------------------------------------------------------------------------------------------------


def _sharpness(small: Image.Image) -> float:
    gray = small.convert("L")
    if min(gray.size) < 3:
        return 0.0
    # Pillow leaves the outermost pixel ring unfiltered; leave it out of the variance
    laplacian = gray.filter(_LAPLACIAN).crop((1, 1, gray.size[0] - 1, gray.size[1] - 1))
    return float(ImageStat.Stat(laplacian).var[0]) * 64  # undo the kernel's 1/8


def _dhash(small: Image.Image) -> int:
    gray = small.convert("L").resize((9, 8), Image.Resampling.BOX)
    px = gray.load()
    value = 0
    for y in range(8):
        for x in range(8):
            value = (value << 1) | (1 if px[x, y] > px[x + 1, y] else 0)
    return value - (1 << 64) if value >= 1 << 63 else value  # signed: fits Postgres BIGINT


def hamming(a: int, b: int) -> int:
    """Differing bits between two (signed) 64-bit hashes."""
    return ((a ^ b) & ((1 << 64) - 1)).bit_count()


def measure_image(content: bytes) -> Measured:
    """All deterministic metrics of one downloaded image; raises :class:`ImageRejected` for unusable bytes."""
    decoded = decode_image(content)
    image = decoded.image
    bg = analyze_background(image)
    small = bg.small
    box = bg.box
    if box is None:
        fill, centered = 0.0, False
    else:
        longest = max(small.size)
        fill = max(box[2] - box[0], box[3] - box[1]) / longest
        cx = (box[0] + box[2]) / 2 / small.size[0]
        cy = (box[1] + box[3]) / 2 / small.size[1]
        centered = abs(cx - 0.5) <= CENTER_TOLERANCE and abs(cy - 0.5) <= CENTER_TOLERANCE
    return Measured(
        width=image.size[0],
        height=image.size[1],
        bytes=len(content),
        format=decoded.source_format,
        sharpness=_sharpness(small),
        background_uniform=bg.uniform,
        background_lightness=bg.lightness,
        fill_ratio=fill,
        centered=centered,
        dhash=_dhash(small),
        sha256=hashlib.sha256(content).hexdigest(),
        has_foreground=box is not None,
    )


# --- dedupe and pre-filter ----------------------------------------------------------------------------------------


def find_duplicates(items: Sequence[tuple[str, Measured]], max_distance: int = DHASH_MAX_DISTANCE) -> dict[str, str]:
    """``{duplicate_key: kept_key}``: same SHA-256 or dHash within ``max_distance`` bits.

    The survivor of a group is the highest resolution (then the largest file, then the earliest in ``items``), whatever
    the order the candidates arrive in.
    """
    order = sorted(range(len(items)), key=lambda i: (-(items[i][1].width * items[i][1].height), -items[i][1].bytes, i))
    kept: list[int] = []
    duplicates: dict[str, str] = {}
    for index in order:
        key, m = items[index]
        for other in kept:
            okey, om = items[other]
            if m.sha256 == om.sha256 or hamming(m.dhash, om.dhash) <= max_distance:
                duplicates[key] = okey
                break
        else:
            kept.append(index)
    return duplicates


def size_gate(m: Measured, reject_below: int = REJECT_BELOW, min_side: int = MIN_SIDE) -> str | None:
    """``IMG_TOO_SMALL`` (auto-reject, no model call), ``IMG_LOW_RESOLUTION`` (allowed but CHECK) or None."""
    short = min(m.width, m.height)
    if short < reject_below:
        return IMG_TOO_SMALL
    if short < min_side:
        return IMG_LOW_RESOLUTION
    return None
