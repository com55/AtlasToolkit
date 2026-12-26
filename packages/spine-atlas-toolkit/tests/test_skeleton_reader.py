# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""What an atlas takes from a .skel: attachments and draw order by region."""
import pytest
from PIL import Image
from spine_skeleton_toolkit import write_skeleton

from spine_atlas_toolkit import RegionNotFound, SpineAtlas
from spine_atlas_toolkit.mesh.skeleton import parse_skeleton


def mesh(u=1.0, **extra):
    return {"type": "mesh", "hull": 3, "vertices": [0, 0, 1, 0, 0, 1],
            "uvs": [0, 0, u, 0, 0, u], "triangles": [0, 1, 2], **extra}


def region(**extra):
    return {"type": "region", "width": 4, "height": 4, **extra}


def skel(slots, *skins):
    """slots: [(name, setup attachment)]; skins: {slot: {key: attachment}}, the first is "default"."""
    return write_skeleton({
        "skeleton": {"spine": "4.2.33", "hash": ""}, "bones": [{"name": "root"}],
        "slots": [{"name": name, "bone": "root", "attachment": shown} for name, shown in slots],
        "skins": [{"name": "default" if i == 0 else f"skin{i}", "attachments": skin} for i, skin in enumerate(skins)],
        "animations": {},
    })


def places(data, *names):
    order = parse_skeleton(data)["draw_order"]
    return {name: order.get(name, -1) for name in names if order.get(name, -1) >= 0}


def test_attachments_come_from_the_default_skin_and_the_last_mesh_wins():
    data = skel(
        [("s", None), ("t", None)],
        {"s": {"a": mesh(0.25), "key": region(path="b")}, "t": {"x": mesh(0.5, path="a"), "y": region(path="a")}},
        {"s": {"c": mesh()}},
    )
    found = parse_skeleton(data)["attachments"]
    assert found["a"] == {"type": "Mesh", "uvs": [0, 0, 0.5, 0, 0, 0.5], "triangles": [0, 1, 2], "hull_length": 3}
    assert found["b"] == {"type": "region"}
    assert "c" not in found


def test_draw_order_follows_the_slots_through_every_skin():
    data = skel(
        [("low", None), ("mid", None), ("high", None)],
        {"high": {"k": region(path="top")}, "low": {"bottom": mesh()},
         "mid": {"p": {"type": "point", "x": 0, "y": 0, "rotation": 0}}},
        {"mid": {"skinned": region()}},
    )
    assert places(data, "top", "bottom", "skinned", "k", "p") == {"top": 2, "bottom": 0, "skinned": 1}


def test_a_region_in_several_slots_counts_where_the_setup_pose_shows_it():
    slots = {"s0": {"a": region(), "b": region()}, "s1": {"a": region()}, "s2": {"a": region(), "b": region()}}
    data = skel([("s0", "a"), ("s1", "a"), ("s2", None)], slots)
    assert places(data, "a", "b") == {"a": 1, "b": 2}


def test_a_sequence_draws_its_numbered_regions():
    sequence = {"count": 3, "start": 9, "digits": 2, "setup": 0}
    data = skel([("s", None), ("t", None)], {"t": {"run": region(path="run_", sequence=sequence)}})
    names = ["run_", "run_8", "run_08", "run_9", "run_09", "run_10", "run_11", "run_011", "run_12"]
    assert places(data, *names) == {"run_09": 1, "run_10": 1, "run_11": 1}


def test_an_absurd_sequence_costs_nothing_and_still_places_its_regions():
    sequence = {"count": 2**31 - 1, "start": 0, "digits": 2**31 - 1, "setup": 0}
    data = skel([("s", None), ("t", None)], {
        "s": {str(i): region(path=f"p{i}", sequence=sequence) for i in range(50)},
        "t": {"a": region(sequence={**sequence, "digits": 1})},
    })
    assert places(data, "a7", "p1", "p17") == {"a7": 1}


COLOURS = {"a": (255, 0, 0, 255), "b": (0, 255, 0, 255), "c": (0, 0, 255, 255), "d": (9, 9, 9, 255)}


def atlas(skeleton=None):
    page = Image.new("RGBA", (32, 32))
    text = "p.png\nsize: 32,32\n"
    for i, (name, colour) in enumerate(COLOURS.items()):
        page.paste(colour, (i * 8, 0, i * 8 + 4, 4))
        text += f"{name}\nbounds: {i * 8},0,4,4\n"
    return SpineAtlas.load(text, {"p.png": page}, skeleton=skeleton)


# No mesh at all: the order must not depend on usable mesh data.
REGIONS_ONLY = skel(
    [("back", None), ("face", None), ("front", None)],
    {"back": {"a": region()}, "face": {"d": region()}, "front": {"c": region()}},
)


def test_stacking_order_is_front_to_back_with_unused_regions_last():
    loaded = atlas(REGIONS_ONLY)
    assert loaded.mesh_unavailable_reason == "no-mesh-attachments"
    assert loaded.stacking_order(["a", "b", "c", "d"]) == ["c", "d", "a", "b"]
    assert loaded.stacking_order(["b", "a"]) == ["a", "b"]
    front = loaded.extract_composite(loaded.stacking_order(["a", "b", "c"]))
    assert front.getpixel((0, 0)) == COLOURS["c"]


def test_stacking_order_keeps_ties_and_lists_without_a_skeleton():
    names = ["c", "a", "d", "b"]
    assert atlas().stacking_order(names) == names
    assert atlas(b"broken").stacking_order(names) == names
    same_slot = atlas(skel([("s", None)], {"s": {name: region() for name in "abcd"}}))
    assert same_slot.stacking_order(names) == names


def test_stacking_order_follows_edits_and_checks_names():
    loaded = atlas(REGIONS_ONLY)
    loaded.rename_region("c", "renamed")
    assert loaded.stacking_order(["a", "renamed"]) == ["renamed", "a"]
    with pytest.raises(RegionNotFound):
        loaded.stacking_order(["c"])
    loaded.set_skeleton(None)
    assert loaded.stacking_order(["a", "renamed"]) == ["a", "renamed"]


def test_a_built_atlas_keeps_the_draw_order():
    loaded = atlas(REGIONS_ONLY)
    loaded.replace({"b": Image.new("RGBA", (4, 4), (1, 2, 3, 255))})
    assert loaded.build().stacking_order(["a", "c"]) == ["c", "a"]
