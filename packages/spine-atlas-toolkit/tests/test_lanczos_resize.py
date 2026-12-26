# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Lanczos-3 resize (the CPU path ported from the JS app)."""

import math

import numpy as np
import pytest

from spine_atlas_toolkit.raster.lanczos import (
    _round_half_up_clamped, lanczos_resize_premultiplied, lanczos_resize_rgba,
)


def test_transparent_neighbours_stay_transparent_and_do_not_darken():
    src = np.zeros((4, 8, 4), dtype=np.uint8)
    src[:, :2] = (200, 100, 50, 255)
    out = lanczos_resize_rgba(src, 16, 8)
    assert (out[:, -4:, 3] == 0).all()
    opaque = out[..., 3] == 255
    assert opaque.any()
    assert (out[opaque][:, 0] >= 190).all()


def test_same_size_is_a_copy():
    src = np.arange(2 * 3 * 4, dtype=np.uint8).reshape(2, 3, 4)
    out = lanczos_resize_rgba(src, 3, 2)
    assert out is not src and (out == src).all()


@pytest.mark.parametrize("shape", [(0, 0), (0, 3), (3, 0)])
def test_empty_source_resizes_to_transparent(shape):
    """A zero-size region has no pixels to scale: the result is a fully
    transparent frame, not a ZeroDivisionError."""
    out = lanczos_resize_rgba(np.zeros((*shape, 4), dtype=np.uint8), 5, 4)
    assert out.shape == (4, 5, 4) and out.dtype == np.uint8
    assert (out == 0).all()


def _plain_resize(src, dst_w, dst_h, premultiplied):
    """The documented numerics without any shortcut: every pixel, one tap at
    a time in kernel order, float32 weights and rows, float64 sums."""
    def kernels(src_size, dst_size):
        scale = dst_size / src_size
        shrink = min(scale, 1)
        result = []
        for d in range(dst_size):
            center = (d + 0.5) / scale - 0.5
            taps = {}
            for i in range(math.floor(center - 3 / shrink), math.ceil(center + 3 / shrink) + 1):
                x = abs((i - center) * shrink)
                w = 1.0 if x == 0 else 0.0 if x >= 3 else (
                    math.sin(math.pi * x) / (math.pi * x)) * (math.sin(math.pi * x / 3) / (math.pi * x / 3))
                if w:
                    at = min(max(i, 0), src_size - 1)
                    taps[at] = taps[at] + w if at in taps else w
            total = 0.0
            for w in taps.values():
                total += w
            result.append([(at, float(np.float32(w * (1 / total)))) for at, w in taps.items()])
        return result

    src_h, src_w = src.shape[:2]
    pixels = src.astype(np.float64)
    if not premultiplied:
        pixels[..., :3] *= (pixels[..., 3] / 255)[..., None]
    rows = np.zeros((src_h, dst_w, 4))
    for d, taps in enumerate(kernels(src_w, dst_w)):
        for at, w in taps:
            rows[:, d] += pixels[:, at] * w
    rows = rows.astype(np.float32).astype(np.float64)
    out = np.zeros((dst_h, dst_w, 4))
    for d, taps in enumerate(kernels(src_h, dst_h)):
        for at, w in taps:
            out[d] += rows[at] * w
    for y in range(dst_h):
        for x in range(dst_w):
            a = out[y, x, 3]
            if premultiplied:
                if a > 255:
                    out[y, x] *= 255 / a
            elif a > 0.5:
                out[y, x, :3] *= 255 / a
            else:
                out[y, x] = 0
    floor = np.floor(out)
    return np.clip(np.where(out - floor >= 0.5, floor + 1, floor), 0, 255).astype(np.uint8)


@pytest.mark.parametrize("resize, premultiplied", [
    (lanczos_resize_rgba, False), (lanczos_resize_premultiplied, True),
])
@pytest.mark.parametrize("src_size, dst_size", [
    ((9, 14), (90, 41)), ((40, 25), (13, 70)), ((37, 50), (11, 12)), ((1, 1), (5, 40)), ((2, 60), (40, 61)),
])
def test_output_is_byte_identical_to_the_plain_formula(resize, premultiplied, src_size, dst_size):
    """Skipping empty rows and columns, batching and working in blocks are
    speed only: sparse, holed and dense images give the plain formula's bytes."""
    w, h = src_size
    rng = np.random.default_rng(w * h)
    dense = rng.integers(0, 256, (h, w, 4), dtype=np.uint8)
    holes = dense.copy()
    holes[rng.random((h, w)) < 0.7] = 0
    islands = np.zeros_like(dense)
    islands[: h // 4 + 1, : w // 4 + 1] = dense[: h // 4 + 1, : w // 4 + 1]
    islands[-1, -1] = (9, 200, 30, 255)
    for src in (dense, holes, islands):
        assert np.array_equal(resize(src, *dst_size), _plain_resize(src, *dst_size, premultiplied))


def test_a_transparent_image_stays_empty():
    src = np.zeros((6, 6, 4), dtype=np.uint8)
    src[..., :3] = 77  # colour under alpha 0 is dropped for straight alpha
    assert not lanczos_resize_rgba(src, 9, 70).any()


def test_round_half_up_boundaries():
    values = np.array([-3.0, -0.2, 0.49999999999999994, 0.5, 1.4999999999999998, 1.5, 2.5, 254.5, 300.0])
    assert _round_half_up_clamped(values).tolist() == [0, 0, 0, 1, 1, 2, 3, 255, 255]
