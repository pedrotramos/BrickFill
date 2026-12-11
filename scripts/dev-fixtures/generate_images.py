"""Draw the fixture product images: five candidates of one synthetic pair of headphones.

Every pixel comes from Pillow drawing calls, so there is no third-party photo, no customer image and no network.
The output is deterministic (same bytes on every run) and the five files are what the image gallery needs to show
its cases: a clean cover, the back of the product, a watermark, an image below 800 px and a busy background.

Usage: uv run python scripts/dev-fixtures/generate_images.py [OUT_DIR]   (default: <system temp dir>/brickfill-fixture-images)
What to draw comes from images.json next to this file, which the fixture seed reads too.
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SPEC = Path(__file__).with_name("images.json")
WHITE = (255, 255, 255)
BODY = (38, 50, 72)
CUSHION = (24, 30, 44)
ACCENT = (70, 130, 220)


def _headphones(canvas: Image.Image, *, back: bool) -> None:
    """A pair of over-ear headphones, centred and filling about 70% of the frame."""
    size = canvas.width
    draw = ImageDraw.Draw(canvas)
    unit = size / 100
    # headband: a thick arc over the top
    band = (18 * unit, 12 * unit, 82 * unit, 80 * unit)
    draw.arc(band, start=180, end=360, fill=BODY, width=round(5 * unit))
    # ear cups
    for left in (14, 70):
        box = (left * unit, 44 * unit, (left + 16) * unit, 76 * unit)
        draw.rounded_rectangle(box, radius=round(6 * unit), fill=CUSHION)
        inner = ((left + 3) * unit, 49 * unit, (left + 13) * unit, 71 * unit)
        draw.rounded_rectangle(inner, radius=round(4 * unit), fill=BODY if back else ACCENT)
    if back:
        # the back of the band carries the adjusting sliders and the cable port
        draw.rectangle((47 * unit, 10 * unit, 53 * unit, 20 * unit), fill=CUSHION)
        draw.ellipse((46 * unit, 86 * unit, 54 * unit, 94 * unit), fill=CUSHION)


def _busy_background(canvas: Image.Image) -> None:
    """A loud, patterned scene: nothing like the white studio backdrop of the other images."""
    draw = ImageDraw.Draw(canvas)
    size = canvas.width
    step = size // 12
    for row in range(0, size, step):
        for column in range(0, size, step):
            shade = (row // step + column // step) % 3
            colour = [(214, 120, 70), (90, 150, 110), (190, 170, 60)][shade]
            draw.rectangle((column, row, column + step, row + step), fill=colour)


def _watermark(canvas: Image.Image) -> None:
    draw = ImageDraw.Draw(canvas, "RGBA")
    font = ImageFont.load_default(size=canvas.width // 12)
    for offset in range(-canvas.width, canvas.width, canvas.width // 4):
        draw.text(
            (offset + canvas.width // 8, offset // 2 + canvas.width // 2),
            "SAMPLE STORE",
            font=font,
            fill=(200, 30, 30, 140),
        )


def draw_candidate(kind: str, width: int, height: int) -> Image.Image:
    canvas = Image.new("RGB", (width, height), WHITE)
    if kind == "outlier":
        _busy_background(canvas)
    _headphones(canvas, back=kind == "back")
    if kind == "watermark":
        _watermark(canvas)
    return canvas


def generate(out_dir: Path) -> dict[str, dict[str, object]]:
    """Write every candidate of images.json into ``out_dir``; returns what was written, by file name."""
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, dict[str, object]] = {}
    for product in json.loads(SPEC.read_text(encoding="utf-8"))["products"]:
        for candidate in product["candidates"]:
            image = draw_candidate(candidate["kind"], candidate["width"], candidate["height"])
            image.save(out_dir / candidate["file"], format="JPEG", quality=90, optimize=False)
            manifest[candidate["file"]] = {
                "product": product["key"],
                "kind": candidate["kind"],
                "width": candidate["width"],
                "height": candidate["height"],
                "origin": "synthetic",
            }
    return manifest


def main(argv: list[str]) -> int:
    out_dir = Path(argv[1]) if len(argv) > 1 else Path(tempfile.gettempdir()) / "brickfill-fixture-images"
    written = generate(out_dir)
    print(f"Wrote {len(written)} synthetic images to {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
