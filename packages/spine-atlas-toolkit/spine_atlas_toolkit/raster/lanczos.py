# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Separable Lanczos-3 resize for straight RGBA (lanczos_resize_rgba, port of
www/js/lanczos-resize.js's CPU path lanczosResizeRGBA) and for premultiplied
RGBA (lanczos_resize_premultiplied, spec 2026-10-26 §3.1). Used by Forced
Resizing in the View Mode preview composite.

Parity target is the CPU function, not resizeCanvasLanczos: in a browser
that one prefers a WebGL2 shader whose float/texture precision differs.
The numerics follow the JS step for step so the output is byte-identical:
weights and the horizontal-pass rows are stored as float32 (JS
Float32Array), everything else is float64, taps are summed one at a time
in kernel order, and the final rounding is Math.round (half up), not
Python's half-to-even. Like JS, work outside the box of non-zero
pixels is skipped; those pixels come out transparent either way.
"""
from __future__ import annotations

import math
from collections.abc import Iterator

import numpy as np

LANCZOS_A = 3


def _lanczos(x: float) -> float:
    x = abs(x)
    if x == 0:
        return 1.0
    if x >= LANCZOS_A:
        return 0.0
    pix = math.pi * x
    return (math.sin(pix) / pix) * (math.sin(pix / LANCZOS_A) / (pix / LANCZOS_A))


def _scalar_kernel(d: int, src_size: int, scale: float, filter_scale: float) -> tuple[list[int], list[float]]:
    """Clamped source indexes and normalized weights of one dest pixel."""
    support = LANCZOS_A / filter_scale
    center = (d + 0.5) / scale - 0.5
    acc_i: list[int] = []
    acc_w: list[float] = []
    for i in range(math.floor(center - support), math.ceil(center + support) + 1):
        w = _lanczos((i - center) * filter_scale)
        if w == 0:
            continue
        idx = 0 if i < 0 else src_size - 1 if i >= src_size else i
        if acc_i and acc_i[-1] == idx:
            acc_w[-1] += w
        else:
            acc_i.append(idx)
            acc_w.append(w)
    total = 0.0
    for w in acc_w:
        total += w
    inv = 1 / total if total != 0 else 0
    return acc_i, [w * inv for w in acc_w]


def _build_kernels(src_size: int, dst_size: int) -> tuple[np.ndarray, np.ndarray]:
    """Per dest pixel: clamped source indexes and normalized float32 weights,
    padded to a rectangle with zero weights (adding +0.0 is exact). Dest
    pixels whose taps all lie inside the source are computed together, with
    the same operations in the same order as _scalar_kernel; the few at the
    edges, where clamped taps merge, go through it."""
    scale = dst_size / src_size
    filter_scale = scale if scale < 1 else 1
    support = LANCZOS_A / filter_scale
    center = (np.arange(dst_size, dtype=np.float64) + 0.5) / scale - 0.5
    first = np.floor(center - support).astype(np.int64)
    last = np.ceil(center + support).astype(np.int64)
    taps = int((last - first).max()) + 1
    index = first[:, None] + np.arange(taps)
    x = np.abs((index - center[:, None]) * filter_scale)
    pix = np.pi * np.where(x == 0, 1.0, x)
    w = (np.sin(pix) / pix) * (np.sin(pix / LANCZOS_A) / (pix / LANCZOS_A))
    w[x == 0] = 1.0
    w[x >= LANCZOS_A] = 0.0
    total = np.zeros(dst_size, dtype=np.float64)
    for k in range(taps):
        total += w[:, k]
    weight = (w * (1 / total)[:, None]).astype(np.float32)
    for d in np.flatnonzero((first < 0) | (last >= src_size)):
        acc_i, acc_w = _scalar_kernel(int(d), src_size, scale, filter_scale)
        index[d] = 0
        weight[d] = 0
        index[d, :len(acc_i)] = acc_i
        weight[d, :len(acc_w)] = acc_w
    # Zero-weight padding may point past the edge; keep every index readable.
    return np.clip(index, 0, src_size - 1).astype(np.intp), weight


def _round_half_up_clamped(v: np.ndarray) -> np.ndarray:
    """clamp8: <=0 -> 0, >=255 -> 255, else Math.round (ties toward +inf).
    Overwrites v. The addend is the largest double below 0.5: adding 0.5
    itself would round 0.49999999999999994 up to 1."""
    np.clip(v, 0, 255, out=v)
    v += 0.49999999999999994
    return v.astype(np.uint8)


# Dest rows filtered at a time: bounds the float64 working memory, and lets
# each group of rows skip the columns that are empty around it.
_BLOCK_ROWS = 32


def _taps(src_size: int, dst_size: int) -> tuple[np.ndarray, np.ndarray]:
    """_build_kernels as (start, weight): dest pixel d sums weight[d, k] *
    source pixel start[d] + k. A kernel's taps are consecutive pixels."""
    index, weight = _build_kernels(src_size, dst_size)
    slots = np.arange(weight.shape[1])
    pixels = np.arange(dst_size)
    lo = (weight != 0).argmax(axis=1)
    slot = lo[:, None] + slots
    inside = slot < slots.size
    packed = np.where(inside, weight[pixels[:, None], np.where(inside, slot, 0)], 0)
    return index[pixels, lo], packed.astype(np.float64)


def _weighted_rows(rows: np.ndarray, start: np.ndarray, weight: np.ndarray, out: np.ndarray) -> None:
    """out[d] = sum over k of rows[start[d] + k] * weight[d, k]. einsum adds
    one whole row at a time, in kernel order; dest rows that share their
    source rows go through one call."""
    edges = np.flatnonzero(np.diff(start)) + 1
    for lo, hi in zip([0, *edges.tolist()], [*edges.tolist(), len(start)]):
        # Past the last source row there are only zero weights.
        taps = rows[start[lo]:start[lo] + weight.shape[1]]
        np.einsum("dk,kn->dn", weight[lo:hi, :len(taps)], taps, out=out[lo:hi])


def _reached(used: np.ndarray, start: np.ndarray, weight: np.ndarray) -> np.ndarray:
    """Marks the dest pixels with a tap on a source pixel marked in `used`."""
    seen = np.concatenate([[0], np.cumsum(used)])
    end = start + weight.shape[1] - (weight[:, ::-1] != 0).argmax(axis=1)
    return seen[end] > seen[start]


def _filter(
    src: np.ndarray, premultiply: bool, dst_w: int, dst_h: int,
) -> Iterator[tuple[slice, np.ndarray, np.ndarray]]:
    """Both separable passes over uint8 RGBA. Yields (dest rows, dest
    columns, block): the unrounded float64 premultiplied values as
    (rows, 4, columns). Rows stay float32 between the passes (JS
    Float32Array). Pixels in no block are exactly 0: only transparent
    source pixels reach them."""
    used = src[..., 3] != 0 if premultiply else src.any(axis=2)
    x_start, x_weight = _taps(src.shape[1], dst_w)
    y_start, y_weight = _taps(src.shape[0], dst_h)
    x_all = np.flatnonzero(_reached(used.any(axis=0), x_start, x_weight))
    if not x_all.size:
        return

    # Horizontal pass on transposed pixels, so its taps are whole rows too.
    columns = src.transpose(1, 2, 0).astype(np.float64)
    if premultiply:
        columns[:, :3] *= (columns[:, 3] / 255)[:, None]
    horizontal = np.empty((x_all.size, 4 * src.shape[0]), dtype=np.float64)
    _weighted_rows(columns.reshape(src.shape[1], -1), x_start[x_all], x_weight[x_all], horizontal)
    del columns
    rows = horizontal.astype(np.float32).reshape(x_all.size, 4, src.shape[0]).transpose(2, 1, 0)
    del horizontal

    for top in range(0, dst_h, _BLOCK_ROWS):
        span = slice(top, min(top + _BLOCK_ROWS, dst_h))
        start = y_start[span]
        first, last = int(start[0]), int(start[-1]) + y_weight.shape[1]
        near = _reached(used[first:last].any(axis=0), x_start, x_weight)[x_all]
        x = x_all[near]
        if not x.size:
            continue
        nearby = rows[first:last][:, :, near].astype(np.float64)
        block = np.empty((span.stop - top, 4 * x.size), dtype=np.float64)
        _weighted_rows(nearby.reshape(len(nearby), -1), start - first, y_weight[span], block)
        yield span, x, block.reshape(-1, 4, x.size)


def _place(out: np.ndarray, rows: slice, columns: np.ndarray, block: np.ndarray) -> None:
    """Round one (rows, 4, columns) block into the RGBA image, writing each
    pixel as one 32-bit value."""
    pixels = np.ascontiguousarray(_round_half_up_clamped(block).transpose(0, 2, 1))
    out.view(np.uint32)[rows, :, 0][:, columns] = pixels.view(np.uint32)[..., 0]


def lanczos_resize_rgba(src: np.ndarray, dst_w: int, dst_h: int) -> np.ndarray:
    """`src` is a (height, width, 4) uint8 straight-RGBA array; returns a new
    (dst_h, dst_w, 4) uint8 array."""
    src_h, src_w = src.shape[:2]
    if src_w == dst_w and src_h == dst_h:
        return src.copy()
    out = np.zeros((dst_h, dst_w, 4), dtype=np.uint8)
    if src_w == 0 or src_h == 0:
        # Nothing to sample (a zero-size region): the scaled frame is empty.
        return out
    for rows, columns, block in _filter(src, True, dst_w, dst_h):
        a = block[:, 3]
        keep = a > 0.5
        a *= keep
        block[:, :3] *= np.divide(255, a, out=np.zeros_like(a), where=keep)[:, None]
        _place(out, rows, columns, block)
    return out


def lanczos_resize_premultiplied(src: np.ndarray, dst_w: int, dst_h: int) -> np.ndarray:
    """`src` is (height, width, 4) uint8 PREMULTIPLIED RGBA (a pma page);
    returns premultiplied (dst_h, dst_w, 4) uint8. Same kernels and passes
    as lanczos_resize_rgba, but no premultiply / un-premultiply and no
    a > 0.5 keep-mask, so additive RGB on alpha-0 pixels survives. Where
    the filtered alpha overshoots 255 all four channels are scaled by
    255/a (spec 2026-10-26 §3.1, option b) -- the straight path's RGB/alpha
    ratio there, without over-bright edges. Elsewhere (a <= 255, a < 0
    included) channels clamp independently: negative-lobe ringing may leave
    small RGB on alpha-0 pixels next to edges (accepted, force_resize only)."""
    src_h, src_w = src.shape[:2]
    if src_w == dst_w and src_h == dst_h:
        return src.copy()
    out = np.zeros((dst_h, dst_w, 4), dtype=np.uint8)
    if src_w == 0 or src_h == 0:
        return out
    for rows, columns, block in _filter(src, False, dst_w, dst_h):
        a = block[:, 3]
        block *= np.divide(255, a, out=np.ones_like(a), where=a > 255)[:, None]
        _place(out, rows, columns, block)
    return out
