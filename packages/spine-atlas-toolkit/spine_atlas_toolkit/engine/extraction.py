# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Pristine extraction and processor options; page images are borrowed."""
from __future__ import annotations

from copy import deepcopy
from math import isfinite

import numpy as np

from spine_atlas_toolkit.document import AtlasDocument
from spine_atlas_toolkit.domain.region_ops import extracted_canvas_size, scaled_region_geometry
from spine_atlas_toolkit.engine.modifier import js_object_key_order
from spine_atlas_toolkit.raster.base import ImageHandle, RasterBackend
from spine_atlas_toolkit.raster.premultiplied import premultiplied_over


class AtlasProcessor:
    def __init__(
        self, document: AtlasDocument, page_images: dict[str, ImageHandle], raster: RasterBackend,
    ) -> None:
        self.document = document
        self.pages = document.pages
        regions = document.regions_by_key()
        self.regions = {key: regions[key] for key in js_object_key_order(list(regions))}
        self._page_images = dict(page_images)
        self._page_map = {page.filename: page for page in self.pages}
        self._raster = raster
        self._mesh_lookup = None
        self._mask_enabled = False
        self._repack_mask_enabled = False
        self._nest_enabled = False
        self._nest_gap_distance = 4

    def get_page_image(self, page_name: str | None = None) -> ImageHandle | None:
        if page_name is None:
            return next(iter(self._page_images.values()), None)
        return self._page_images.get(page_name)

    def set_mesh_mask_data(
        self, lookup: dict | None, enabled: bool, repack_enabled: bool,
    ) -> None:
        self._mesh_lookup = deepcopy(lookup)
        self._mask_enabled = bool(enabled)
        self._repack_mask_enabled = bool(repack_enabled)

    def _mesh_available_for(self, name: str) -> dict | None:
        region = self.regions.get(name)
        if region is None or self._mesh_lookup is None:
            return None
        if region.page_filename not in self._page_map:
            return None
        # pma pages too (spec 2026-10-26 §3.2): every masking call passes
        # premultiplied=page.pma, so colour is cleared with alpha.
        return self._mesh_lookup.get(name)

    def _is_pma(self, name: str) -> bool:
        return self._page_map[self.regions[name].page_filename].pma

    def get_mesh_geometry(self, name: str) -> dict | None:
        return self._mesh_available_for(name) if self._mask_enabled else None

    def get_repack_mesh_geometry(self, name: str) -> dict | None:
        return self._mesh_available_for(name) if self._repack_mask_enabled else None

    def set_nest_options(self, enabled: bool, gap_distance: object) -> None:
        self._nest_enabled = bool(enabled)
        self._nest_gap_distance = gap_distance

    def get_nest_options(self) -> dict:
        gap = self._nest_gap_distance
        valid_gap = (
            not isinstance(gap, bool)
            and (
                isinstance(gap, int)
                or isinstance(gap, float) and isfinite(gap)
            )
        )
        return {
            "enabled": self._nest_enabled,
            "gap_distance": gap if valid_gap else 4,
        }

    def extract_region(self, name: str, mask: bool = True) -> ImageHandle | None:
        """Return a fresh caller-owned image, or None for an unresolved key/page.
        mask=False skips the mesh crop (get_preview_image applies it itself
        after a forced resize)."""
        region = self.regions.get(name)
        if region is None:
            return None
        source = self.get_page_image(region.page_filename)
        if source is None:
            return None
        raster = self._raster
        x, y, w, h, offsets = scaled_region_geometry(region, *self._page_scale(region, source))
        output = raster.crop_rotate(source, x, y, w, h, region.rotate)
        try:
            if offsets:
                left, bottom, original_w, original_h = offsets
                sprite = output
                # Keep ownership of the crop if allocation fails.
                output = raster.create(original_w, original_h)
                try:
                    raster.paste(output, sprite, left, original_h - bottom - h, premultiplied=self._is_pma(name))
                finally:
                    raster.dispose(sprite)
            if mask:
                self._mask_to_mesh(name, output)
            return output
        except BaseException:
            raster.dispose(output)
            raise

    def _mask_to_mesh(self, name: str, image: ImageHandle) -> None:
        """Crop `image` in place to the region's mesh, rasterized at the
        image's own size (no-op when Mesh Cropping gives no geometry)."""
        geometry = self.get_mesh_geometry(name)
        if geometry is None:
            return
        raster = self._raster
        mask = raster.rasterize_mesh_mask(geometry["uvs"], geometry["triangles"], *raster.size(image))
        try:
            raster.composite_destination_in(image, mask, premultiplied=self._is_pma(name))
        finally:
            raster.dispose(mask)

    def _page_scale(self, region, source: ImageHandle) -> tuple[float, float]:
        """Loaded image size / declared page size (1.0 when undeclared)."""
        page = self._page_map[region.page_filename]
        if not (page.size[0] and page.size[1]):
            return 1.0, 1.0
        width, height = self._raster.size(source)
        return width / page.size[0], height / page.size[1]

    def preview_hull_layout(self, names: list[str], force_resize: bool) -> dict:
        """Hull polylines for the View Mode overlay -- port of
        AtlasProcessor.previewHullLayout. Ignores the Mesh Cropping toggle;
        skips a region whose page image is not loaded."""
        entries = []
        for name in names:
            region = self.regions.get(name)
            if region is None:
                continue
            source = self.get_page_image(region.page_filename)
            if source is None:
                continue
            width, height = extracted_canvas_size(region, *self._page_scale(region, source))
            mesh = self._mesh_available_for(name)
            entries.append({
                "width": width,
                "height": height,
                # Copy: the result leaves the session; the lookup must not.
                "uvs": list(mesh["uvs"]) if mesh else None,
                "hull_length": mesh.get("hull_length") if mesh else 0,
            })
        return layout_preview_hulls(entries, bool(force_resize))

    def get_preview_image(
        self, names: list[str], force_resize: bool = False,
    ) -> ImageHandle | None:
        """Stack the extracted regions, earlier names on top. One image is
        returned as-is. Forced resizing Lanczos-resizes every image to the
        largest-area one (renderPreviewCanvases).

        DELIBERATE DIVERGENCE from JS (user ruling 2026-10-13): with Mesh
        Cropping, a region that forced resizing stretches is resized
        UNMASKED and then masked with its mesh at the target size. Masking
        first let the Lanczos kernel smear the edge past the hull; this way
        the composite stops exactly at every hull, so replace_composite with
        split_composite round-trips it without loss. Unstretched regions and
        force_resize=False are unchanged."""
        images: list[ImageHandle] = []
        image_names: list[str] = []
        composite: ImageHandle | None = None
        try:
            for name in names:
                if name in self.regions:
                    image = self.extract_region(name, mask=False)
                    if image is not None:
                        images.append(image)
                        image_names.append(name)
            if not images:
                return None
            if len(images) == 1:
                image = images.pop()
                self._mask_to_mesh(image_names[0], image)
                return image

            frame = preview_composite_frame(
                [self._raster.size(image) for image in images], force_resize,
            )
            if all(self._is_pma(name) for name in image_names):
                return self._premultiplied_stack(images, image_names, frame)
            # straight composite by definition (spec 2026-10-26 §3.1 exception)
            composite = self._raster.create(frame["width"], frame["height"])
            for image, name in zip(reversed(images), reversed(image_names)):
                if not frame["scale"] or self._raster.size(image) == (frame["width"], frame["height"]):
                    self._mask_to_mesh(name, image)
                    self._raster.paste(composite, image, 0, 0, premultiplied=False)
                    continue
                resized = self._resized(name, image, frame, premultiplied=False)
                try:
                    self._mask_to_mesh(name, resized)
                    self._raster.paste(composite, resized, 0, 0, premultiplied=False)
                finally:
                    self._raster.dispose(resized)
            result = composite
            composite = None
            return result
        finally:
            for image in images:
                self._raster.dispose(image)
            if composite is not None:
                self._raster.dispose(composite)

    def has_mesh(self, name: str) -> bool:
        return self._mesh_available_for(name) is not None

    def get_mask_image(self, names: list[str], force_resize: bool = False) -> ImageHandle | None:
        """White where get_preview_image() with Mesh Cropping can keep pixels,
        transparent elsewhere, at that image's size: the union of the regions'
        meshes. Ignores the Mesh Cropping toggle. A region without a mesh is
        never cropped, so its whole canvas is white."""
        sized = []
        for name in names:
            region = self.regions.get(name)
            source = None if region is None else self.get_page_image(region.page_filename)
            if source is not None:
                sized.append((name, extracted_canvas_size(region, *self._page_scale(region, source))))
        if not sized:
            return None
        frame = preview_composite_frame([size for _, size in sized], force_resize)
        inside = np.zeros((frame["height"], frame["width"]), bool)
        for name, (w, h) in sized:
            if frame["scale"]:
                w, h = frame["width"], frame["height"]
            if not (w and h):
                continue
            geometry = self._mesh_available_for(name)
            if geometry is None:
                inside[:h, :w] = True
                continue
            mask = self._raster.rasterize_mesh_mask(geometry["uvs"], geometry["triangles"], w, h)
            try:
                inside[:h, :w] |= np.asarray(self._raster.read_alpha_mask(mask), dtype=bool).reshape(h, w)
            finally:
                self._raster.dispose(mask)
        pixels = np.full((*inside.shape, 4), 255, np.uint8)
        pixels[..., 3] = inside * np.uint8(255)
        return self._raster.from_pixels(frame["width"], frame["height"], pixels.tobytes())

    def _resized(self, name: str, image: ImageHandle, frame: dict, premultiplied: bool) -> ImageHandle:
        """The region's unmasked `image` at the frame's size. Page images are
        never written to, so page handle + region name identify its pixels."""
        page = self.get_page_image(self.regions[name].page_filename)
        return self._raster.resize_lanczos(
            image, frame["width"], frame["height"], premultiplied=premultiplied, cache_key=(page, name),
        )

    def _premultiplied_stack(self, images: list[ImageHandle], names: list[str], frame: dict) -> ImageHandle:
        """Premultiplied over, bottom first, for regions that all live on pma
        pages (spec 2026-10-21 §3.7, 2026-10-26 §3.3). Every image is masked
        to its mesh (premultiplied); a scaled one is resized with the
        premultiplied Lanczos first and masked after, like the straight
        branch. Accumulates in float64 and rounds half-even once."""
        width, height = frame["width"], frame["height"]
        out = np.zeros((height, width, 4), np.float64)
        for image, name in zip(reversed(images), reversed(names)):
            w, h = self._raster.size(image)
            if frame["scale"] and (w, h) != (width, height):
                resized = self._resized(name, image, frame, premultiplied=True)
                try:
                    self._mask_to_mesh(name, resized)
                    w, h = width, height
                    pixels = np.frombuffer(self._raster.get_pixels(resized), dtype=np.uint8).reshape(h, w, 4)
                finally:
                    self._raster.dispose(resized)
            else:
                self._mask_to_mesh(name, image)
                pixels = np.frombuffer(self._raster.get_pixels(image), dtype=np.uint8).reshape(h, w, 4)
            out[:h, :w] = premultiplied_over(pixels, out[:h, :w])
        # RGB above alpha (additive colour) can push over past 255; clip.
        data = np.clip(np.rint(out), 0, 255).astype(np.uint8).tobytes()
        return self._raster.from_pixels(width, height, data)


def pick_force_resize_target(sizes: list[tuple[int, int]]) -> tuple[int, int]:
    """Greatest area, in list order; an equal area keeps the earlier entry."""
    best = sizes[0]
    for size in sizes[1:]:
        if size[0] * size[1] > best[0] * best[1]:
            best = size
    return best


def preview_composite_frame(sizes: list[tuple[int, int]], force_resize: bool) -> dict:
    """Frame for the multi-image preview composite. Forced resizing scales
    every image to the single largest area; otherwise max(w) x max(h),
    images unscaled. Port of atlas-extracter.js's previewCompositeFrame."""
    width = max(size[0] for size in sizes)
    height = max(size[1] for size in sizes)
    if not force_resize or len(sizes) < 2:
        return {"width": width, "height": height, "scale": False}
    width, height = pick_force_resize_target(sizes)
    return {"width": width, "height": height, "scale": True}


def layout_preview_hulls(entries: list[dict], force_resize: bool) -> dict:
    """Place each hull in the composite space of the preview image. Port of
    atlas-extracter.js's layoutPreviewHulls."""
    if not entries:
        return {"frame": {"width": 0, "height": 0, "scale": False}, "items": []}
    frame = preview_composite_frame([(e["width"], e["height"]) for e in entries], force_resize)
    items = []
    for e in entries:
        stretch = frame["scale"] and (e["width"] != frame["width"] or e["height"] != frame["height"])
        items.append({
            "width": e["width"],
            "height": e["height"],
            "scale_x": frame["width"] / e["width"] if stretch else 1,
            "scale_y": frame["height"] / e["height"] if stretch else 1,
            "uvs": e.get("uvs"),
            "hull_length": e.get("hull_length") or 0,
        })
    return {"frame": frame, "items": items}


def hull_polyline(item: dict) -> list[tuple[float, float]] | None:
    """Closed hull in composite pixels: the first hull_length UV pairs are
    Spine's outline, later pairs are interior. Port of hullPolyline."""
    n = int(item["hull_length"] or 0)
    uvs = item["uvs"]
    if uvs is None or n < 3 or len(uvs) < n * 2:
        return None
    return [
        (
            uvs[i * 2] * item["width"] * item["scale_x"],
            uvs[i * 2 + 1] * item["height"] * item["scale_y"],
        )
        for i in range(n)
    ]
