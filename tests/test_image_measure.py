"""IMG-2 measure: deterministic Pillow metrics, safe decoding, dedupe and the size pre-filter (design §4.10)."""

from __future__ import annotations

import hashlib
import io

import pytest
from fixtures.images import generated as gen
from PIL import Image

from brickfill.images import measure
from brickfill.images.measure import (
    MAX_PIXELS,
    ImageRejected,
    find_duplicates,
    hamming,
    measure_image,
    size_gate,
)
from brickfill.images.models import Measured


def test_basic_metrics_on_a_clean_white_background():
    data = gen.white_background()
    m = measure_image(data)
    assert isinstance(m, Measured)
    assert (m.width, m.height, m.format) == (1200, 1200, "jpeg")
    assert m.bytes == len(data)
    assert m.sha256 == hashlib.sha256(data).hexdigest()
    assert m.background_uniform is True
    assert m.background_lightness > 97
    assert m.has_foreground is True
    assert m.fill_ratio == pytest.approx(gen.PRODUCT_LONG / 1200, abs=0.03)
    assert m.centered is True
    assert -(2**63) <= m.dhash < 2**63  # fits Postgres BIGINT


def test_formats_are_reported_by_content():
    assert measure_image(gen.white_background_png()).format == "png"
    assert measure_image(gen.webp(gen.draw_product())).format == "webp"


def test_off_white_background_is_uniform_and_light_but_not_white():
    m = measure_image(gen.off_white_background())
    assert m.background_uniform is True
    assert 90 < m.background_lightness < 97


def test_busy_background_is_not_uniform():
    m = measure_image(gen.busy_background_product())
    assert m.background_uniform is False


def test_white_product_on_white_is_found_through_its_edge():
    m = measure_image(gen.white_product_on_white())
    assert m.has_foreground is True
    assert m.fill_ratio == pytest.approx(gen.PRODUCT_LONG / 1200, abs=0.04)


def test_blank_image_has_no_foreground():
    m = measure_image(gen.blank_white())
    assert m.has_foreground is False
    assert m.fill_ratio == 0.0
    assert m.centered is False


def test_off_centre_product_is_not_centered():
    shifted = gen.draw_product(size=(1200, 1200)).transform(
        (1200, 1200), Image.Transform.AFFINE, (1, 0, -250, 0, 1, 0), fillcolor=gen.WHITE
    )
    assert measure_image(gen.jpeg(shifted)).centered is False


def test_blur_lowers_sharpness():
    sharp, soft = measure_image(gen.white_background()), measure_image(gen.blurry())
    assert soft.sharpness < sharp.sharpness * 0.5
    assert sharp.sharpness > 0


def test_exif_orientation_is_applied_to_the_size():
    m = measure_image(gen.exif_rotated())
    assert (m.width, m.height) == (600, 400)
    assert m.fill_ratio == pytest.approx(480 / 600, abs=0.04)


def test_transparent_png_is_flattened_onto_white():
    m = measure_image(gen.transparent_png())
    assert m.background_uniform is True
    assert m.background_lightness > 97


def test_measuring_twice_gives_equal_results():
    data = gen.watermarked()
    assert measure_image(data) == measure_image(data)


@pytest.mark.parametrize(
    ("builder", "code"),
    [
        (gen.animated_gif, "IMG_DECODE_FAILED"),  # not an allowed format at all
        (gen.svg, "IMG_DECODE_FAILED"),
        (gen.animated_webp, "IMG_ANIMATED"),
        (gen.animated_png, "IMG_ANIMATED"),
        (gen.truncated_jpeg, "IMG_DECODE_FAILED"),
        (lambda: b"", "IMG_DECODE_FAILED"),
        (lambda: b"not an image at all" * 50, "IMG_DECODE_FAILED"),
    ],
)
def test_unsupported_or_hostile_input_is_rejected_with_a_code(builder, code):
    with pytest.raises(ImageRejected) as exc:
        measure_image(builder())
    assert exc.value.code == code


def test_pixel_bomb_is_rejected_before_decoding(monkeypatch):
    assert MAX_PIXELS == 50_000_000
    data = gen.pixel_bomb_png()  # 80 MP, tiny on the wire
    assert len(data) < 200_000
    calls = []
    real_load = Image.Image.load
    monkeypatch.setattr(Image.Image, "load", lambda self, *a, **k: calls.append(1) or real_load(self, *a, **k))
    with pytest.raises(ImageRejected) as exc:
        measure_image(data)
    assert exc.value.code == "IMG_TOO_MANY_PIXELS"
    assert calls == []  # the header was enough to refuse it


def test_image_at_the_pixel_limit_edge_is_judged_by_pixels_not_bytes():
    ok = gen.pixel_bomb_png(width=7000, height=7000)  # 49 MP of zeros: allowed (a flat dark image)
    assert measure_image(ok).width == 7000


def test_decode_helper_returns_rgb_and_records_treatments():
    decoded = measure.decode_image(gen.exif_rotated())
    assert decoded.image.mode == "RGB"
    assert decoded.image.size == (600, 400)
    assert "exif_transpose" in decoded.treatments
    assert "alpha_flatten" in measure.decode_image(gen.transparent_png()).treatments


# --- dedupe and pre-filter ---------------------------------------------------------------------------------------


def test_duplicate_with_a_different_size_keeps_the_higher_resolution():
    big, small = measure_image(gen.white_background()), measure_image(gen.duplicate_smaller())
    assert hamming(big.dhash, small.dhash) <= 6
    assert big.sha256 != small.sha256
    dupes = find_duplicates([("small", small), ("big", big)])
    assert dupes == {"small": "big"}


def test_exact_copy_is_a_duplicate_and_distinct_pictures_are_not():
    a = measure_image(gen.white_background())
    items = [("a", a), ("a2", measure_image(gen.white_background())), ("other", measure_image(gen.different_product()))]
    assert find_duplicates(items) == {"a2": "a"}  # equal resolution: the earlier one is kept


def test_dedupe_is_order_independent_for_the_survivor():
    big, small = measure_image(gen.white_background()), measure_image(gen.duplicate_smaller())
    assert find_duplicates([("big", big), ("small", small)]) == {"small": "big"}


def test_hamming_counts_differing_bits_of_signed_hashes():
    assert hamming(0, 0) == 0
    assert hamming(-1, 0) == 64
    assert hamming(0b1011, 0b0001) == 2


def test_size_gate_follows_the_documented_thresholds():
    assert size_gate(measure_image(gen.tiny())) == "IMG_TOO_SMALL"  # short side 300 < 600
    assert size_gate(measure_image(gen.medium(800))) == "IMG_LOW_RESOLUTION"  # 600 <= 800 < 1000
    assert size_gate(measure_image(gen.white_background())) is None
    assert size_gate(measure_image(gen.medium(800)), reject_below=900) == "IMG_TOO_SMALL"
    assert size_gate(measure_image(gen.medium(800)), min_side=700) is None


def test_size_gate_uses_the_short_side():
    wide = gen.jpeg(Image.new("RGB", (3000, 500), gen.WHITE))
    assert size_gate(measure_image(wide)) == "IMG_TOO_SMALL"


def test_output_of_decode_is_independent_of_the_input_buffer():
    data = gen.white_background()
    decoded = measure.decode_image(data)
    assert Image.open(io.BytesIO(data)).size == decoded.image.size


# --- colour modes and odd-but-valid files -------------------------------------------------------------------------


def test_cmyk_jpeg_without_profile_decodes_to_rgb():
    cmyk = gen.draw_product().convert("CMYK")
    decoded = measure.decode_image(gen.jpeg_raw(cmyk))
    assert decoded.image.mode == "RGB"
    assert measure_image(gen.jpeg_raw(cmyk)).background_uniform is True


def test_sixteen_bit_gray_png_is_scaled_not_clipped():
    img = Image.new("I;16", (800, 800), 65535)
    decoded = measure.decode_image(gen.png(img))
    assert decoded.image.getpixel((5, 5)) == (255, 255, 255)


def test_palette_png_with_transparency_is_flattened_on_white():
    img = gen.draw_product(size=(700, 700)).convert("P")
    img.info["transparency"] = img.getpixel((0, 0))
    decoded = measure.decode_image(gen.png(img, transparency=img.info["transparency"]))
    assert "alpha_flatten" in decoded.treatments
    assert decoded.image.getpixel((0, 0)) == (255, 255, 255)


def test_unusable_icc_profile_is_ignored_not_fatal():
    data = gen.jpeg(gen.draw_product(), icc_profile=b"garbage-not-a-profile" * 10)
    assert measure_image(data).width == 1200


def test_multi_frame_mpo_is_rejected_like_any_multi_frame_image():
    data = gen.mpo_two_frames()
    assert Image.open(io.BytesIO(data)).format == "MPO"
    with pytest.raises(ImageRejected) as exc:
        measure_image(data)
    assert exc.value.code == "IMG_ANIMATED"
