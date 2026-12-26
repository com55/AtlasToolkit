# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Reads a .skel with spine-skeleton-toolkit and keeps what an atlas needs,
keyed by atlas region name: the attachments and the draw order."""
from __future__ import annotations

from collections.abc import Iterator
from typing import Any

from spine_skeleton_toolkit import read_skeleton


def _region_path(key: str, attachment: dict[str, Any]) -> str:
    """The atlas region an attachment draws (a sequence: without the number)."""
    return attachment.get("path") or attachment.get("name") or key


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
            name = _region_path(key, attachment)
            if attachment["type"] == "mesh":
                found[name] = {
                    "type": "Mesh", "uvs": attachment["uvs"], "triangles": attachment["triangles"],
                    "hull_length": attachment["hull"],
                }
            elif name not in found or found[name]["type"] != "Mesh":
                found[name] = {"type": attachment["type"]}
    return found


class DrawOrder:
    """Which slot draws an atlas region: a higher index is in front, as Spine
    draws the slots in the setup pose (animations may change it while they
    play). A region in several slots counts as the frontmost one that shows
    it in the setup pose, else the frontmost one.

    Asked by region name, so a sequence's frames are never listed: their
    count comes from the file and can be absurd in a damaged one."""

    def __init__(self, skeleton: dict[str, Any]) -> None:
        slots = {slot["name"]: (index, slot.get("attachment")) for index, slot in enumerate(skeleton["slots"])}
        self._regions: dict[str, tuple[bool, int]] = {}
        self._sequences: dict[str, list[tuple[dict[str, int], tuple[bool, int]]]] = {}
        for skin in skeleton["skins"]:
            for slot, key, attachment in _skin_attachments(skin):
                if attachment["type"] not in ("region", "mesh", "linkedmesh"):
                    continue
                index, shown = slots[slot]
                place = (key == shown, index)
                path = _region_path(key, attachment)
                sequence = attachment.get("sequence")
                if sequence is None:
                    self._regions[path] = max(self._regions.get(path, place), place)
                else:
                    self._sequences.setdefault(path, []).append((sequence, place))

    def get(self, name: str, default: int) -> int:
        places = [self._regions[name]] if name in self._regions else []
        # "run_09" is frame 9 of "run_" (2 digits) or of "run_0" (1 digit).
        for split in range(len(name) - 1, max(-1, len(name) - 20), -1) if self._sequences else ():
            if name[split] not in "0123456789":
                break
            number = name[split:]
            for sequence, place in self._sequences.get(name[:split], ()):
                padded = len(number) == sequence["digits"] or (len(number) > sequence["digits"] and (
                    number[0] != "0" or number == "0"))
                if padded and 0 <= int(number) - sequence["start"] < sequence["count"]:
                    places.append(place)
        return max(places)[1] if places else default


def parse_skeleton(data: bytes) -> dict[str, Any]:
    skeleton = read_skeleton(data)
    return {"attachments": region_attachments(skeleton), "draw_order": DrawOrder(skeleton)}
