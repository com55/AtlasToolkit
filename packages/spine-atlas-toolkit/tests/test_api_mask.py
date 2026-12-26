# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""extract_mask(): the area mesh cropping keeps, checked against the crop itself."""
import numpy as np
import pytest
from PIL import Image

from spine_atlas_toolkit import api
from spine_atlas_toolkit.api import SkeletonUnavailable, SpineAtlas

# Different hulls, so a union, a swap of names and a wrong size all show up.
LEFT = {"type": "Mesh", "uvs": [0, 0, 0.5, 0, 0.5, 1, 0, 1], "triangles": [0, 1, 2, 0, 2, 3], "hull_length": 4}
SLOPE = {"type": "Mesh", "uvs": [0, 0, 1, 0, 1, 1], "triangles": [0, 1, 2], "hull_length": 3}

# "a" has offsets and is rotated; "plain" has no mesh. The page is declared at
# half its real size, so regions are scaled by 2.
TEXT = (
    "p.png\nsize: 40,20\n"
    "a\n bounds: 0,0,8,5\n offsets: 2,1,12,9\n rotate: 90\n"
    "b\n bounds: 10,0,16,6\n"
    "plain\n bounds: 28,0,4,10\n"
)


@pytest.fixture
def atlas(monkeypatch):
    monkeypatch.setattr(api, "_parse_skeleton", lambda data: {"attachments": {"a": LEFT, "b": SLOPE}, "draw_order": {}})
    page = Image.new("RGBA", (80, 40), (10, 20, 30, 255))
    return SpineAtlas.load(TEXT, {"p.png": page}, skeleton=b"mesh")


def alpha(image):
    return np.asarray(image)[..., 3]


@pytest.mark.parametrize("force_resize", [False, True])
@pytest.mark.parametrize("names", [["b"], ["b", "plain"], ["plain"], ["plain", "b"]])
def test_mask_is_what_the_crop_keeps_of_opaque_regions(atlas, names, force_resize):
    mask = atlas.extract_mask(names, force_resize=force_resize)
    crop = atlas.extract_composite(names, force_resize=force_resize, mesh_crop=True)
    assert mask.mode == "RGBA" and mask.size == crop.size
    assert (alpha(mask) == alpha(crop)).all()
    assert (np.asarray(mask)[..., :3] == 255).all()


def test_mask_covers_the_untrimmed_canvas(atlas):
    """The trimmed margin inside the mesh can be painted, so it is white."""
    mask = alpha(atlas.extract_mask("a"))
    assert mask.shape == (18, 24)
    assert (mask[:, :12] == 255).all() and not mask[:, 12:].any()


def test_several_regions_give_the_union_at_their_own_places(atlas):
    a, b = alpha(atlas.extract_mask("a")), alpha(atlas.extract_mask("b"))
    want = np.zeros((18, 32), np.uint8)
    want[:, :24] |= a
    want[:12, :32] |= b
    got = alpha(atlas.extract_mask(["a", "b"]))
    assert (got == want).all() and not (got == 255).all()
    assert (got == alpha(atlas.extract_mask(["b", "a"]))).all()


def test_forced_resizing_stretches_each_mesh_to_the_frame(atlas):
    got = alpha(atlas.extract_mask(["a", "b"], force_resize=True))
    crop = alpha(atlas.extract_composite("a"))
    assert got.shape == crop.shape == (18, 24)
    assert (got[:, :12] == 255).all()  # all of a
    assert got[0, 23] == 255 and got[17, 13] == 0  # b's slope over the full frame


def test_mask_follows_a_rename_and_leaves_mesh_cropping_off(atlas):
    want = atlas.extract_mask("b").tobytes()
    atlas.rename_region("b", "new")
    assert atlas.extract_mask("new").tobytes() == want
    assert (alpha(atlas.extract_composite("new")) == 255).all()
    assert atlas._app_names_without_mesh(["new", "plain", "a"]) == ["plain"]


def test_mask_needs_mesh_data_and_a_name(atlas):
    with pytest.raises(TypeError):
        atlas.extract_mask([])
    atlas.set_skeleton(None)
    with pytest.raises(SkeletonUnavailable):
        atlas.extract_mask("a")
