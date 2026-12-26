# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Reads a .skel with spine-skeleton-toolkit and keeps what an atlas needs,
keyed by atlas region name: the attachments and the draw order."""
from __future__ import annotations

from collections.abc import Iterator
from typing import Any

from spine_skeleton_toolkit import read_skeleton


def _region_names(key: str, attachment: dict[str, Any]) -> list[str]:
    """Atlas regions an attachment draws: its path, else its name, else its
    key; one numbered region per frame when it is a sequence."""
    path = attachment.get("path") or attachment.get("name") or key
    sequence = attachment.get("sequence")
    if sequence is None:
        return [path]
    return [
        f"{path}{sequence['start'] + frame:0{sequence['digits']}d}"
        for frame in range(sequence["count"])
    ]


def _skin_attachments(skin: dict[str, Any]) -> Iterator[tuple[str, str, dict[str, Any]]]:
    for slot, attachments in skin["attachments"].items():
        for key, attachment in attachments.items():
            yield slot, key, attachment


def region_attachments(skeleton: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """{region: {"type", and for a mesh "uvs", "triangles", "hull_length"}}
    of the default skin. Several attachments of one region: the last mesh
    wins, else the last attachment."""
    found: dict[str, dict[str, Any]] = {}
    for skin in skeleton["skins"]:
        if skin["name"] != "default":
            continue
        for _slot, key, attachment in _skin_attachments(skin):
            name = attachment.get("path") or attachment.get("name") or key
            if attachment["type"] == "mesh":
                found[name] = {
                    "type": "Mesh", "uvs": attachment["uvs"], "triangles": attachment["triangles"],
                    "hull_length": attachment["hull"],
                }
            elif name not in found or found[name]["type"] != "Mesh":
                found[name] = {"type": attachment["type"]}
    return found


def region_draw_order(skeleton: dict[str, Any]) -> dict[str, int]:
    """{region: index of the slot that draws it}, a higher index in front:
    Spine draws the slots in this order in the setup pose (animations may
    change it while they play). A region in several slots counts as the
    frontmost one that shows it in the setup pose, else the frontmost one."""
    slots = {slot["name"]: (index, slot.get("attachment")) for index, slot in enumerate(skeleton["slots"])}
    best: dict[str, tuple[bool, int]] = {}
    for skin in skeleton["skins"]:
        for slot, key, attachment in _skin_attachments(skin):
            if attachment["type"] not in ("region", "mesh", "linkedmesh"):
                continue
            index, shown = slots[slot]
            for name in _region_names(key, attachment):
                best[name] = max(best.get(name, (False, -1)), (key == shown, index))
    return {name: index for name, (_shown, index) in best.items()}


def parse_skeleton(data: bytes) -> dict[str, Any]:
    skeleton = read_skeleton(data)
    return {"attachments": region_attachments(skeleton), "draw_order": region_draw_order(skeleton)}
