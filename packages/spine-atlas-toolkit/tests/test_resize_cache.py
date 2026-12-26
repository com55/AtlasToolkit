# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Forced Resizing keeps the regions it already resized."""
import numpy as np
import pytest
from PIL import Image

from spine_atlas_toolkit import SpineAtlas
from spine_atlas_toolkit.raster import pillow_backend
from spine_atlas_toolkit.raster.pillow_backend import PillowRasterBackend

TRIANGLE = {"uvs": [0, 0, 1, 0, 0, 1], "triangles": [0, 1, 2], "hull_length": 3}


@pytest.fixture
def resizes(monkeypatch):
    """Target sizes of the resizes that really ran."""
    calls = []
    for name in ("lanczos_resize_rgba", "lanczos_resize_premultiplied"):
        real = getattr(pillow_backend, name)
        monkeypatch.setattr(pillow_backend, name, lambda src, w, h, real=real: calls.append((w, h)) or real(src, w, h))
    return calls


def noise(seed, w, h):
    return Image.fromarray(np.random.default_rng(seed).integers(0, 256, (h, w, 4), np.uint8))


def atlas(pma=False):
    text = "p.png\nsize: 64,32\n" + ("pma: true\n" if pma else "")
    text += "big\nbounds: 0,0,20,16\nsmall\nbounds: 24,0,7,5\noffsets: 2,1,12,9\nother\nbounds: 40,0,9,6\n"
    return SpineAtlas.load(text, {"p.png": noise(1, 64, 32)})


@pytest.mark.parametrize("pma", [False, True])
def test_repeats_and_mesh_toggles_resize_once(resizes, pma):
    loaded = atlas(pma)
    loaded._session.set_mesh_data({"small": TRIANGLE, "other": TRIANGLE})
    names = ["small", "other", "big"]

    def composite(source, mesh):
        source._session.set_mesh_mask_enabled(mesh)
        return source.extract_composite(names, force_resize=True).tobytes()

    first = [composite(loaded, mesh) for mesh in (True, False)]
    assert resizes == [(20, 16), (20, 16)]
    assert first[0] != first[1]
    assert [composite(loaded, mesh) for mesh in (True, False)] == first
    assert len(resizes) == 2
    for mesh, expected in zip((True, False), first):
        fresh = atlas(pma)
        fresh._session.set_mesh_data({"small": TRIANGLE, "other": TRIANGLE})
        assert composite(fresh, mesh) == expected


def test_a_result_is_independent_and_edges_and_hidden_colour_survive():
    backend = PillowRasterBackend()
    pixels = np.zeros((6, 6, 4), np.uint8)
    pixels[2:4, 2:4, :3] = 200  # additive: colour on alpha 0
    source = backend.adopt(Image.fromarray(pixels))
    resize = lambda **key: backend.resize_lanczos(source, 24, 24, premultiplied=True, **key)
    plain = backend.get_pixels(resize())
    assert any(plain)
    first = resize(cache_key=("a",))
    backend.paste(first, backend.adopt(Image.new("RGBA", (24, 24), (1, 2, 3, 255))), 0, 0)
    second = resize(cache_key=("a",))
    assert backend.get_pixels(second) == plain
    backend.paste(second, backend.adopt(Image.new("RGBA", (24, 24), (1, 2, 3, 255))), 0, 0)
    assert backend.get_pixels(resize(cache_key=("a",))) == plain


def test_the_oldest_results_leave_when_the_cache_is_full(monkeypatch, resizes):
    monkeypatch.setattr(pillow_backend, "_RESIZE_CACHE_MAX_BYTES", 2 * 10 * 10 * 4)
    backend = PillowRasterBackend()
    source = backend.adopt(Image.new("RGBA", (5, 5), (1, 2, 3, 255)))
    for key in "ab" "a" "c" "a" "b":  # c pushes b out, a was used later
        backend.resize_lanczos(source, 10, 10, cache_key=(key,))
    assert len(resizes) == 4
    assert backend._resize_cache_bytes == 2 * 10 * 10 * 4
    backend.resize_lanczos(source, 20, 20, cache_key=("too big",))
    assert len(backend._resize_cache) == 2


def test_an_empty_result_is_cached(resizes):
    backend = PillowRasterBackend()
    source = backend.create(4, 4)
    for _ in range(2):
        assert not any(backend.get_pixels(backend.resize_lanczos(source, 9, 9, cache_key=("e",))))
    assert len(resizes) == 1
