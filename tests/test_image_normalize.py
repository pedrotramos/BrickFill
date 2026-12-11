"""IMG-2 normalize: canvas x canvas, flat #FFFFFF, JPEG sRGB, no metadata, interior whites kept, deterministic."""

from __future__ import annotations

import ast
import io
from pathlib import Path

import pytest
from fixtures.images import generated as gen
from PIL import Image, ImageChops

from brickfill.images.measure import ImageRejected
from brickfill.images.normalize import NormalizeSettings, normalize_image
from brickfill.net_guard import sniff

CANVAS = 2000
SRC = Path(__file__).parents[1] / "src" / "brickfill" / "images"


def run(data: bytes, **kw):
    return normalize_image(data, NormalizeSettings(**kw))


def decode(data: bytes) -> Image.Image:
    img = Image.open(io.BytesIO(data))
    img.load()
    return img


def product_box(img: Image.Image, background=(255, 255, 255), tol: int = 40):
    """Bounding box of everything that is not (near) the background."""
    diff = ImageChops.difference(img.convert("RGB"), Image.new("RGB", img.size, background)).convert("L")
    return diff.point(lambda v: 255 if v > tol else 0).getbbox()


def test_output_is_a_square_white_jpeg_canvas():
    out = run(gen.white_background())
    img = decode(out.normalized)
    assert img.format == "JPEG" and img.mode == "RGB"
    assert img.size == (CANVAS, CANVAS)
    for corner in ((0, 0), (CANVAS - 1, 0), (0, CANVAS - 1), (CANVAS - 1, CANVAS - 1), (1000, 5)):
        assert all(c >= 254 for c in img.getpixel(corner)), corner
    assert out.flags == ()
    assert out.upscale_factor == pytest.approx(0.85 * CANVAS / gen.PRODUCT_LONG, rel=0.03)


def test_product_is_scaled_to_the_fill_ratio_and_centered():
    img = decode(run(gen.white_background()).normalized)
    box = product_box(img)
    long_side = max(box[2] - box[0], box[3] - box[1])
    assert long_side == pytest.approx(0.85 * CANVAS, abs=12)
    assert (box[0] + box[2]) / 2 == pytest.approx(CANVAS / 2, abs=12)
    assert (box[1] + box[3]) / 2 == pytest.approx(CANVAS / 2, abs=12)


def test_off_white_background_becomes_pure_white():
    out = run(gen.off_white_background())
    img = decode(out.normalized)
    assert all(c >= 254 for c in img.getpixel((10, 10)))
    assert all(c >= 254 for c in img.getpixel((CANVAS // 2, 12)))
    assert "bg_normalize" in out.treatments
    assert out.flags == ()


def test_interior_whites_survive_background_removal():
    for data, name in ((gen.white_background(), "colour body"), (gen.off_white_background(), "off-white")):
        img = decode(run(data).normalized)
        box = product_box(img)
        cx = box[0] + (box[2] - box[0]) * gen.LABEL_CENTER_FRAC[0]
        cy = box[1] + (box[3] - box[1]) * gen.LABEL_CENTER_FRAC[1]
        assert all(c >= 250 for c in img.getpixel((int(cx), int(cy)))), name  # label stays white
        assert img.getpixel((int(cx), int(box[1] + (box[3] - box[1]) * 0.9))) != (255, 255, 255)  # body is not eaten
    # and the label did not turn the product into a hole: dark body pixels remain around it
    dark = sum(1 for p in img.resize((200, 200)).get_flattened_data() if p[2] > p[0] + 40)
    assert dark > 1000


def test_white_product_on_white_keeps_its_white_interior():
    out = run(gen.white_product_on_white())
    img = decode(out.normalized)
    box = product_box(img, tol=15)
    assert box is not None
    assert max(box[2] - box[0], box[3] - box[1]) == pytest.approx(0.85 * CANVAS, abs=16)
    cx, cy = (box[0] + box[2]) // 2, (box[1] + box[3]) // 2
    assert all(c >= 253 for c in img.getpixel((cx, cy)))
    assert out.flags == ()


def test_blank_image_is_flagged_not_crashed():
    out = run(gen.blank_white())
    assert "IMG_NO_FOREGROUND" in out.flags
    assert decode(out.normalized).size == (CANVAS, CANVAS)


def test_busy_background_is_flagged_not_normalizable():
    out = run(gen.busy_background_product())
    assert "IMG_BG_NOT_NORMALIZABLE" in out.flags
    assert "bg_normalize" not in out.treatments
    assert decode(out.normalized).size == (CANVAS, CANVAS)


def test_busy_background_is_accepted_when_the_rule_allows_it():
    out = run(gen.busy_background_product(), allow_non_white=True)
    assert "IMG_BG_NOT_NORMALIZABLE" not in out.flags


def test_large_upscale_is_capped_and_flagged_low_resolution():
    out = run(gen.small_product_in_big_canvas())  # product box ~150 px: needs > 10x
    assert "IMG_LOW_RESOLUTION" in out.flags
    assert out.upscale_factor > 2
    box = product_box(decode(out.normalized))
    assert max(box[2] - box[0], box[3] - box[1]) <= 2.05 * 0.2 * gen.PRODUCT_LONG * 700 / 1200  # never beyond 2x


def test_modest_upscale_is_not_flagged():
    out = run(gen.white_background())
    assert out.upscale_factor < 2
    assert "IMG_LOW_RESOLUTION" not in out.flags


def test_no_metadata_in_any_rendition():
    out = run(gen.with_metadata())
    for blob in (out.normalized, out.preview, out.thumb):
        img = decode(blob)
        assert "icc_profile" not in img.info and "exif" not in img.info and "comment" not in img.info
        assert len(img.getexif()) == 0
        for marker in (b"Exif", b"ICC_PROFILE", b"http://ns.adobe.com", b"SecretCameraMaker", b"photographer"):
            assert marker not in blob


def test_exif_rotation_is_applied_before_everything_else():
    out = run(gen.exif_rotated())
    assert "exif_transpose" in out.treatments
    box = product_box(decode(out.normalized))
    assert (box[2] - box[0]) > (box[3] - box[1])  # the wide product is wide again


def test_transparent_png_is_flattened_on_white():
    out = run(gen.transparent_png())
    assert "alpha_flatten" in out.treatments
    assert all(c >= 254 for c in decode(out.normalized).getpixel((5, 5)))


def test_renditions_are_square_and_sized():
    out = run(gen.white_background())
    assert decode(out.preview).size == (1200, 1200)
    assert decode(out.thumb).size == (400, 400)


def test_deterministic_decoded_pixels_across_runs():
    data = gen.watermarked()
    a, b = run(data), run(data)
    for left, right in ((a.normalized, b.normalized), (a.preview, b.preview), (a.thumb, b.thumb)):
        assert ImageChops.difference(decode(left), decode(right)).getbbox() is None
    assert (a.treatments, a.flags, a.upscale_factor) == (b.treatments, b.flags, b.upscale_factor)


def test_treatments_are_recorded_in_order():
    t = run(gen.off_white_background()).treatments
    assert t.index("bg_normalize") < t.index("crop_pad") < t.index("scale")


def test_watermark_is_left_alone_it_is_a_vision_concern():
    out = run(gen.watermarked())
    assert decode(out.normalized).size == (CANVAS, CANVAS)


def test_custom_canvas_background_and_webp_output():
    out = run(gen.white_background(), canvas=1000, background="#F0F0F0", format="webp")
    assert sniff(out.normalized) == "webp"
    img = decode(out.normalized)
    assert img.size == (1000, 1000)
    assert all(abs(c - 240) <= 2 for c in img.getpixel((3, 3)))
    assert out.extension == "webp"
    assert run(gen.white_background()).extension == "jpg"


@pytest.mark.parametrize(
    "bad",
    [
        {"canvas": 10},
        {"fill_ratio": 0},
        {"fill_ratio": 1.2},
        {"background": "white"},
        {"format": "gif"},
        {"canvas": 9000},
    ],
)
def test_settings_are_validated(bad):
    with pytest.raises(ValueError):
        NormalizeSettings(**bad)


@pytest.mark.parametrize(
    "builder", [gen.animated_gif, gen.animated_webp, gen.animated_png, gen.svg, gen.truncated_jpeg, gen.pixel_bomb_png]
)
def test_hostile_input_never_reaches_the_renditions(builder):
    with pytest.raises(ImageRejected):
        run(builder())


def test_pre_reduction_keeps_huge_inputs_bounded():
    big = gen.jpeg(Image.new("RGB", (6000, 4000), gen.WHITE))  # blank: also exercises the reduction path
    out = run(big)
    assert "pre_reduce" in out.treatments
    assert decode(out.normalized).size == (CANVAS, CANVAS)


# --- R7: nothing here may reach the network or Firecrawl except through net_guard (fetch only) -----------------------


@pytest.mark.parametrize("name", ["measure.py", "normalize.py", "fetch.py"])
def test_modules_have_no_network_or_firecrawl_imports(name):
    tree = ast.parse((SRC / name).read_text(encoding="utf-8"))
    imported = {
        n.module.split(".")[0] if isinstance(n, ast.ImportFrom) and n.module else a.name.split(".")[0]
        for n in ast.walk(tree)
        if isinstance(n, ast.Import | ast.ImportFrom)
        for a in (n.names if isinstance(n, ast.Import) else [n])
    }
    assert not imported & {"socket", "requests", "urllib3", "firecrawl", "subprocess"}
    if name != "fetch.py":
        assert not imported & {"httpx", "urllib", "http", "aiohttp"}
    assert "firecrawl" not in (SRC / name).read_text(encoding="utf-8").lower().replace("no firecrawl", "")
