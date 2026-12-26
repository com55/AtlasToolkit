# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Narrows a parsed skeleton's full attachment map down to just the
Mesh-type entries this feature can mask with -- port of
www/js/region-mesh-lookup.js's buildMeshLookup. Region/BoundingBox/
LinkedMesh/Path/Point/Clipping are dropped here -- callers treat a missing
lookup entry as "no mask data for this region," same as any other
unavailable case.

`parsed_skeleton` is mesh/skeleton.py's parse_skeleton() output:
{"attachments": {name: {"type": str, ...}}, ...}, where only Mesh entries
have "uvs", "triangles" and "hull_length"."""
from __future__ import annotations

from typing import Any


def build_mesh_lookup(parsed_skeleton: dict[str, Any]) -> dict[str, dict[str, Any]]:
    lookup: dict[str, dict[str, Any]] = {}
    for name, info in parsed_skeleton["attachments"].items():
        if info["type"] == "Mesh":
            # hull_length: the first N UV pairs are the outline (hull layout).
            # Missing on older parser output -> None, same as JS undefined.
            lookup[name] = {
                "uvs": info["uvs"],
                "triangles": info["triangles"],
                "hull_length": info.get("hull_length"),
            }
    return lookup
