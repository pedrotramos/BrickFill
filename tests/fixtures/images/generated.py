"""Synthetic product images for the fetch/measure/normalize tests (IMG-2). Offline, deterministic, no binary files.

Every builder returns encoded bytes (what a CDN would serve) unless it says it returns a PIL image. The product is
always the same drawing so tests can reason about where things land: a dark-blue body with a red cap and a white label
in the middle of the body (the label is the "interior white" a naive white-threshold background removal would eat).
"""

from __future__ import annotations

import io
import random
import struct
import zlib

from PIL import Image, ImageCms, ImageDraw, ImageFilter, ImageFont

SIDE = 1200
WHITE = (255, 255, 255)
OFF_WHITE = (244, 241, 236)
BODY = (20, 40, 120)
CAP = (200, 30, 30)

# Product geometry on the 1200 px canvas (GROW stretches the base drawing around the centre): a realistic shot where the
# product fills most of the frame, so normalizing it to 85 % of a 2000 px canvas needs less than a 2x enlargement.
GROW = 1.3
PRODUCT_LONG = round((960 - 200) * GROW)  # 988 px
# the white label's centre relative to the product box (x fraction, y fraction)
LABEL_CENTER_FRAC = (0.5, (600 - 200) / 760)


def _jpeg(img: Image.Image, quality: int = 92, **kw) -> bytes:
    out = io.BytesIO()
    img.convert("RGB").save(out, "JPEG", quality=quality, **kw)
    return out.getvalue()


def jpeg_raw(img: Image.Image, quality: int = 92) -> bytes:
    """JPEG in the image's own mode (CMYK stays CMYK)."""
    out = io.BytesIO()
    img.save(out, "JPEG", quality=quality)
    return out.getvalue()


def png(img: Image.Image, **kw) -> bytes:
    out = io.BytesIO()
    img.save(out, "PNG", **kw)
    return out.getvalue()


def jpeg(img: Image.Image, quality: int = 92, **kw) -> bytes:
    return _jpeg(img, quality, **kw)


def webp(img: Image.Image, **kw) -> bytes:
    out = io.BytesIO()
    img.save(out, "WEBP", quality=92, **kw)
    return out.getvalue()


def busy_background(size: tuple[int, int] = (SIDE, SIDE)) -> Image.Image:
    rng = random.Random(1)
    small = Image.frombytes("RGB", (60, 60), rng.randbytes(60 * 60 * 3))
    return small.resize(size, Image.Resampling.NEAREST)


def draw_product(
    bg: tuple[int, int, int] | Image.Image = WHITE,
    size: tuple[int, int] = (SIDE, SIDE),
    body: tuple[int, int, int] = BODY,
    outline: tuple[int, int, int] | None = None,
    cap: tuple[int, int, int] = CAP,
    label: tuple[int, int, int] = WHITE,
    scale: float = 1.0,
) -> Image.Image:
    """The product on ``bg``. ``outline`` draws a closed edge (needed when body and background are both white)."""
    img = bg.copy().resize(size) if isinstance(bg, Image.Image) else Image.new("RGB", size, bg)
    d = ImageDraw.Draw(img)
    k = scale * size[0] / SIDE * GROW
    cx, cy = size[0] / 2, size[1] / 2

    def box(x0: float, y0: float, x1: float, y1: float) -> tuple[float, float, float, float]:
        return (cx + (x0 - 600) * k, cy + (y0 - 600) * k, cx + (x1 - 600) * k, cy + (y1 - 600) * k)

    width = max(1, round(6 * k)) if outline else 0
    d.rectangle(box(520, 200, 680, 245), fill=cap, outline=outline, width=width)
    d.rounded_rectangle(box(300, 240, 900, 960), radius=40 * k, fill=body, outline=outline, width=width)
    d.rectangle(box(480, 450, 720, 750), fill=label, outline=outline, width=width)
    return img


def white_background() -> bytes:
    return jpeg(draw_product())


def white_background_png() -> bytes:
    return png(draw_product())


def off_white_background() -> bytes:
    return jpeg(draw_product(OFF_WHITE))


def busy_background_product() -> bytes:
    return jpeg(draw_product(busy_background()))


def white_product_on_white() -> bytes:
    """A white product (white body, cap and label) on white, told apart only by a light-grey edge."""
    return png(draw_product(WHITE, body=WHITE, cap=WHITE, label=WHITE, outline=(205, 205, 205)))


def blank_white() -> bytes:
    """Nothing to find: a uniform white image."""
    return png(Image.new("RGB", (SIDE, SIDE), WHITE))


def watermarked() -> bytes:
    img = draw_product()
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    font = ImageFont.load_default(size=90)
    for y in range(100, SIDE, 260):
        d.text((120, y), "SAMPLE  STOCKPHOTO", fill=(120, 120, 120, 110), font=font)
    return jpeg(Image.alpha_composite(img.convert("RGBA"), layer))


def tiny() -> bytes:
    return jpeg(draw_product(size=(300, 300)))


def medium(side: int = 800) -> bytes:
    return jpeg(draw_product(size=(side, side)))


def blurry() -> bytes:
    return jpeg(draw_product().filter(ImageFilter.GaussianBlur(14)))


def duplicate_smaller() -> bytes:
    """The white-background product again, smaller and re-compressed (different bytes, same picture)."""
    return jpeg(draw_product().resize((700, 700), Image.Resampling.LANCZOS), quality=70)


def different_product() -> bytes:
    """A visibly different picture: wide, yellow, two bands."""
    img = Image.new("RGB", (SIDE, SIDE), WHITE)
    d = ImageDraw.Draw(img)
    d.rectangle((120, 420, 1080, 780), fill=(230, 190, 20))
    d.rectangle((120, 560, 1080, 640), fill=(30, 30, 30))
    return jpeg(img)


def small_product_in_big_canvas(side: int = 700, product_scale: float = 0.2) -> bytes:
    """A small product in a modest image: normalizing it to fill the canvas needs a large upscale."""
    return jpeg(draw_product(size=(side, side), scale=product_scale))


def exif_rotated() -> bytes:
    """A wide product stored sideways (400x600 pixels) with EXIF orientation 6; displayed it is 600x400."""
    upright = Image.new("RGB", (600, 400), WHITE)
    d = ImageDraw.Draw(upright)
    d.rectangle((60, 100, 540, 300), fill=BODY)
    d.rectangle((250, 150, 350, 250), fill=WHITE)
    stored = upright.rotate(90, expand=True)  # 90 degrees counter-clockwise: orientation 6 turns it back
    exif = Image.Exif()
    exif[0x0112] = 6
    return jpeg(stored, quality=95, exif=exif.tobytes())


def exif_rotated_upright_reference() -> Image.Image:
    img = Image.new("RGB", (600, 400), WHITE)
    d = ImageDraw.Draw(img)
    d.rectangle((60, 100, 540, 300), fill=BODY)
    d.rectangle((250, 150, 350, 250), fill=WHITE)
    return img


def with_metadata() -> bytes:
    """White-background product carrying EXIF (make, GPS pointer), an ICC profile and a comment."""
    exif = Image.Exif()
    exif[0x010F] = "SecretCameraMaker"
    exif[0x0132] = "2020:01:02 03:04:05"
    exif.get_ifd(0x8825)[1] = "N"
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    return jpeg(draw_product(), exif=exif.tobytes(), icc_profile=profile, comment=b"photographer: someone")


def transparent_png() -> bytes:
    """RGBA product on a fully transparent background (transparent pixels hold black, as many exports do)."""
    flat = draw_product()
    mask = Image.new("L", flat.size, 0)
    ImageDraw.Draw(mask).rectangle((200, 60, 1000, 1090), fill=255)
    rgba = Image.new("RGBA", flat.size, (0, 0, 0, 0))
    rgba.paste(flat, (0, 0), mask)
    return png(rgba)


def animated_gif() -> bytes:
    out = io.BytesIO()
    a, b = draw_product(size=(64, 64)), draw_product(BODY, size=(64, 64))
    a.save(out, "GIF", save_all=True, append_images=[b], duration=100, loop=0)
    return out.getvalue()


def animated_webp() -> bytes:
    out = io.BytesIO()
    a, b = draw_product(size=(64, 64)), draw_product(BODY, size=(64, 64))
    a.save(out, "WEBP", save_all=True, append_images=[b], duration=100, lossless=True)
    return out.getvalue()


def animated_png() -> bytes:
    out = io.BytesIO()
    a, b = draw_product(size=(64, 64)), draw_product(BODY, size=(64, 64))
    a.save(out, "PNG", save_all=True, append_images=[b], duration=100)
    return out.getvalue()


def svg() -> bytes:
    return b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900"/></svg>'


def truncated_jpeg() -> bytes:
    data = white_background()
    return data[: len(data) // 2]


def pixel_bomb_png(width: int = 10000, height: int = 8000) -> bytes:
    """A valid grayscale PNG of ``width x height`` (80 MP by default) that is only ~80 KB: nothing but zeros.

    Written row by row through zlib so building it never allocates the decoded image.
    """

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    comp = zlib.compressobj(9)
    row = b"\x00" * (width + 1)  # filter byte + gray pixels
    body = b"".join(comp.compress(row) for _ in range(height)) + comp.flush()
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", body) + chunk(b"IEND", b"")


def mpo_two_frames() -> bytes:
    """A two-frame MPO (the multi-picture JPEG some cameras write): frames > 1, so it must be refused."""
    out = io.BytesIO()
    first, second = draw_product(size=(700, 700)), draw_product(OFF_WHITE, size=(700, 700))
    first.save(out, "MPO", save_all=True, append_images=[second], quality=90)
    return out.getvalue()
