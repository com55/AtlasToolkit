# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""paste() composites only the box of visible source pixels; the result must
be the same as compositing everything."""
import numpy as np
import pytest
from PIL import Image

from spine_atlas_toolkit.raster.pillow_backend import PillowRasterBackend


@pytest.mark.parametrize("at", [(0, 0), (5, 3), (-4, -6), (20, 18), (100, 0)])
@pytest.mark.parametrize("visible", [(slice(7, 9), slice(4, 11)), (slice(0, 16), slice(0, 16)), None])
def test_paste_equals_a_full_composite(at, visible):
    rng = np.random.default_rng(5)
    dest = rng.integers(0, 256, (30, 28, 4), dtype=np.uint8)
    src = rng.integers(0, 256, (16, 16, 4), dtype=np.uint8)
    alpha = src[..., 3].copy()
    src[..., 3] = 0
    if visible:
        src[visible][..., 3] = alpha[visible]
    raster = PillowRasterBackend()
    target = raster.adopt(Image.fromarray(dest))
    source = raster.adopt(Image.fromarray(src))
    raster.paste(target, source, *at)

    layer = Image.new("RGBA", (28, 30))
    layer.paste(Image.fromarray(src), at)
    want = Image.alpha_composite(Image.fromarray(dest), layer)
    assert raster.get_pixels(target) == want.tobytes()
    assert raster.get_pixels(source) == src.tobytes()
