// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
import { AtlasAPI } from './atlas-api.js';
import { state, getSelectedRegions } from './state.js';
import { isPortrait, previewImageTopLeft, previewTopAnchoredY, previewZoomOriginY, pinchView } from './platform.js';

export const previewContainer = document.getElementById('preview-container');
export const previewImg       = document.getElementById('preview-img');

let _previewObjectUrl = null;

/** Assign preview <img>.src, revoking the previous blob: URL so replace
 *  / page-switch / region-select don't leak encoded PNG blobs. */
export function setPreviewSrc(url) {
  const prev = _previewObjectUrl;
  previewImg.src = url || '';
  _previewObjectUrl = (url && String(url).startsWith('blob:')) ? url : null;
  if (prev && prev !== url) {
    // PreviewCache holds live blob: URLs. Revoking one it still owns
    // would break View A→B→A (and Edit page 0→1→0) reuse.
    if (AtlasAPI.preview_url_is_cached && AtlasAPI.preview_url_is_cached(prev)) return;
    URL.revokeObjectURL(prev);
  }
}

export function resetPreview() {
  state.viewState = { scale: 1, x: 0, y: 0, isDragging: false, startX: 0, startY: 0 };
  applyTransform();
}

/**
 * Scale to shrink an oversized image into a container, or null if it already
 * fits. In the stacked portrait/mobile layout the preview panel's height is
 * user-draggable (see panel-resizer.js) and can range from near-0 to nearly
 * full-screen, so fitting against height there would make the same image
 * jump to a wildly different size depending only on where the splitter
 * happens to sit -- width is the stable axis there, so fit against width alone.
 */
export function fitScaleIfOversized(containerW, containerH, imgW, imgH) {
  if (isPortrait()) {
    return imgW > containerW ? containerW / imgW : null;
  }
  return (imgW > containerW || imgH > containerH) ? Math.min(containerW / imgW, containerH / imgH) : null;
}

/** Reset pan/zoom, shrink if oversized, and on portrait place the image. */
export function applyAutoFit() {
  resetPreview();
  const containerW = previewContainer.clientWidth - 40;
  const containerH = previewContainer.clientHeight - 40;
  const imgW = previewImg.naturalWidth;
  const imgH = previewImg.naturalHeight;
  if (!imgW || !imgH) {
    applyTransform();
    return;
  }
  const fitScale = fitScaleIfOversized(containerW, containerH, imgW, imgH);
  if (fitScale !== null) state.viewState.scale = fitScale;
  applyPortraitVerticalAlign();
  applyTransform();
}

/** Portrait: center if the scaled image fits, otherwise pin 10px from the top. */
export function applyPortraitVerticalAlign() {
  if (!isPortrait()) return;
  const imgH = previewImg.naturalHeight;
  if (!imgH) return;
  void previewContainer.offsetHeight;
  state.viewState.y = previewTopAnchoredY(
    previewContainer.clientHeight,
    imgH * state.viewState.scale,
  );
}

export function applyTransform() {
  const { x, y, scale } = state.viewState;
  const topAnchored = isPortrait();
  previewImg.style.top = topAnchored ? '0' : '50%';
  previewImg.style.transformOrigin = topAnchored ? 'top center' : 'center center';
  previewImg.style.transform = topAnchored
    ? `translate(calc(-50% + ${x}px), ${y}px) scale(${scale})`
    : `translate(calc(-50% + ${x}px), calc(-50% + ${y}px)) scale(${scale})`;
  if (state.currentMode === 'modify') drawRegionOverlay();
  else drawMeshHullOverlay();
}

const MESH_HULL_STROKE = 'rgba(80, 140, 255, 0.95)';
let _meshHullPaths = [];

function setMeshHullLayout(layout) {
  _meshHullPaths = [];
  if (!layout) return;
  for (const item of layout.items) {
    const pts = item.points;
    if (!pts?.length) continue;
    const path = new Path2D();
    path.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].x, pts[i].y);
    path.closePath();
    _meshHullPaths.push(path);
  }
}

function applyMeshHullFor(names) {
  setMeshHullLayout(AtlasAPI.get_mesh_hull_layout ? AtlasAPI.get_mesh_hull_layout(names) : null);
}

/** Rebuild the blue hull from the current selection and paint it. View mode
 *  only. The preview bitmap is left alone. */
export function refreshMeshHullOverlay() {
  if (state.currentMode === 'modify') return;
  applyMeshHullFor(getSelectedRegions().map((r) => r.key));
  drawMeshHullOverlay();
}

export function drawMeshHullOverlay() {
  const canvas = document.getElementById('region-overlay');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const containerW = previewContainer.clientWidth;
  const containerH = previewContainer.clientHeight;
  canvas.width = containerW * dpr;
  canvas.height = containerH * dpr;
  canvas.style.width = containerW + 'px';
  canvas.style.height = containerH + 'px';
  canvas.style.pointerEvents = 'none';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, containerW, containerH);
  if (state.currentMode === 'modify' || _meshHullPaths.length === 0) return;

  const imgW = previewImg.naturalWidth, imgH = previewImg.naturalHeight;
  if (!imgW || !imgH) return;

  const { scale, x, y } = state.viewState;
  const { x: topLeftX, y: topLeftY } = previewImageTopLeft(
    containerW, containerH, imgW, imgH, scale, x, y, isPortrait(),
  );
  ctx.save();
  ctx.translate(topLeftX, topLeftY);
  ctx.scale(scale, scale);
  ctx.lineWidth = 1.5 / scale;
  ctx.strokeStyle = MESH_HULL_STROKE;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const path of _meshHullPaths) ctx.stroke(path);
  ctx.restore();
}

export function drawRegionOverlay() {
  const canvas = document.getElementById('region-overlay');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const containerW = previewContainer.clientWidth;
  const containerH = previewContainer.clientHeight;
  canvas.width = containerW * dpr;
  canvas.height = containerH * dpr;
  canvas.style.width  = containerW + 'px';
  canvas.style.height = containerH + 'px';
  canvas.style.pointerEvents = 'none';
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, containerW, containerH);
  if (state.currentMode !== 'modify' || state.selectedIndices.size === 0) return;

  const imgW = previewImg.naturalWidth, imgH = previewImg.naturalHeight;
  if (!imgW || !imgH) return;

  const { scale, x, y } = state.viewState;
  const { x: topLeftX, y: topLeftY } = previewImageTopLeft(
    containerW, containerH, imgW, imgH, scale, x, y, isPortrait(),
  );
  const lineWidth = 3;

  const multiPage = state.modifyPages.length > 1;
  for (const { key, label } of getSelectedRegions()) {
    // Bounds/page lookups below are keyed by the engine's internal key
    // (state.modifyRegionBounds/modifyRegionPages, from the host's Edit-mode
    // result) -- .label is only ever used for the drawn
    // text at the bottom of this loop.
    const bounds = state.modifyRegionBounds[key];
    if (!bounds) continue;
    // Multi-page: a region's bounds are page-relative, so only draw regions
    // that belong to the page currently shown in the preview.
    if (multiPage && state.modifyRegionPages[key]
        && state.modifyRegionPages[key] !== state.modifyActivePage) continue;
    const [bx, by, bw, bh, rotate] = bounds;
    const isRotated = rotate === 90 || rotate === 270;
    const drawW = isRotated ? bh : bw;
    const drawH = isRotated ? bw : bh;
    const rx = topLeftX + bx * scale;
    const ry = topLeftY + by * scale;
    const rw = drawW * scale;
    const rh = drawH * scale;

    ctx.strokeStyle = 'rgba(255, 60, 60, 0.85)';
    ctx.lineWidth = lineWidth;
    ctx.strokeRect(rx - lineWidth / 2, ry - lineWidth / 2, rw + lineWidth, rh + lineWidth);

    const fontSize = 13;
    ctx.font = `bold ${fontSize}px "Segoe UI", sans-serif`;
    const textW = ctx.measureText(label).width;
    const labelX = rx;
    const labelY = ry - lineWidth - 2;
    ctx.fillStyle = 'rgba(255, 60, 60, 0.85)';
    ctx.fillRect(labelX - 1, labelY - fontSize, textW + 8, fontSize + 4);
    ctx.fillStyle = 'white';
    ctx.fillText(label, labelX + 3, labelY - 1);
  }
}

export function clearOverlay() {
  // Drop cached hulls and retire any in-flight View preview. resetPreview()
  // redraws through applyTransform, and a preview job that started against
  // the previous atlas would otherwise stroke those paths onto the new file.
  previewGeneration++;
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  if (settlePreview) {
    const finish = settlePreview;
    settlePreview = null;
    finish();
  }
  pendingRegions = null;
  hidePreviewBusy();
  _meshHullPaths = [];
  const canvas = document.getElementById('region-overlay');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

// View Mode preview only. A selection change after a quiet spell shows at
// once; further ones (dragging, held keys) wait 100ms from the last change.
// Releasing the pointer restarts that wait.
const VIEW_PREVIEW_DEBOUNCE_MS = 100;
const VIEW_PREVIEW_HELD_DEBOUNCE_MS = 100;

let viewPointerHeld = false;
let previewTimer = null;
let previewGeneration = 0;
let pendingRegions = null;
let settlePreview = null;
let lastPreviewRequest = -Infinity;

export function setViewPreviewPointerHeld(held) {
  const was = viewPointerHeld;
  viewPointerHeld = !!held;
  if (was && !viewPointerHeld && previewTimer) {
    armViewPreview(pendingRegions, VIEW_PREVIEW_DEBOUNCE_MS);
  }
}

function armViewPreview(regions, delay) {
  pendingRegions = regions;
  const gen = ++previewGeneration;
  if (previewTimer) clearTimeout(previewTimer);
  if (settlePreview) {
    const finish = settlePreview;
    settlePreview = null;
    finish();
  }
  return new Promise((resolve) => {
    settlePreview = resolve;
    previewTimer = setTimeout(() => {
      previewTimer = null;
      const finish = settlePreview;
      settlePreview = null;
      void runViewPreview(regions, gen).finally(() => { if (finish) finish(); });
    }, delay);
  });
}

function showPreviewBusy() {
  document.getElementById('preview-busy')?.classList.remove('hidden');
}

function hidePreviewBusy() {
  document.getElementById('preview-busy')?.classList.add('hidden');
}

/** Two frames so the spinner paints before synchronous resize work. */
function yieldForPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
}

/** Let input queued during the preview call bump previewGeneration first. */
function yieldToInput() {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

async function runViewPreview(regions, gen) {
  const status = document.getElementById('status-text');
  if (!regions || regions.length === 0) {
    if (gen !== previewGeneration) return;
    hidePreviewBusy();
    previewImg.style.display = 'none';
    applyMeshHullFor([]);
    drawMeshHullOverlay();
    status.innerText = 'No selection';
    updateSaveMergedButton();
    return;
  }
  const keys = regions.map(r => r.key);
  const labels = regions.map(r => r.label);
  const cached = !!(AtlasAPI.preview_is_cached && AtlasAPI.preview_is_cached(keys));
  if (!cached && gen === previewGeneration) {
    showPreviewBusy();
    await yieldForPaint();
  }
  let base64Img = null;
  try {
    base64Img = AtlasAPI.get_preview ? await AtlasAPI.get_preview(keys) : null;
  } catch (e) {
    console.error(e);
  }
  await yieldToInput();
  if (gen !== previewGeneration) return;
  hidePreviewBusy();
  applyMeshHullFor(keys);
  if (base64Img) {
    const previousSrc = previewImg.src;
    setPreviewSrc(base64Img);
    if (previousSrc === base64Img && previewImg.complete && previewImg.naturalWidth) {
      drawMeshHullOverlay();
    }
    previewImg.style.display = 'block';
    status.innerText = labels.length === 1 ? `Previewing: ${labels[0]}` : `Previewing: ${labels.length} regions`;
    previewImg.onload = function () {
      if (gen !== previewGeneration) return;
      applyAutoFit();
      const imgW = previewImg.naturalWidth, imgH = previewImg.naturalHeight;
      status.innerText = labels.length === 1
        ? `Previewing: ${labels[0]} (${imgW}x${imgH})`
        : `Previewing: ${labels.length} regions (${imgW}x${imgH})`;
      updateSaveMergedButton();
      previewImg.onload = null;
    };
  } else {
    applyMeshHullFor([]);
    drawMeshHullOverlay();
    previewImg.style.display = 'none';
    status.innerText = 'Preview failed';
    updateSaveMergedButton();
  }
}

export function updatePreview(regions) {
  const now = performance.now();
  const quiet = now - lastPreviewRequest > VIEW_PREVIEW_DEBOUNCE_MS;
  lastPreviewRequest = now;
  if (quiet && !previewTimer) return armViewPreview(regions, 0);
  return armViewPreview(
    regions,
    viewPointerHeld ? VIEW_PREVIEW_HELD_DEBOUNCE_MS : VIEW_PREVIEW_DEBOUNCE_MS,
  );
}

export function updateModifyPreview(names) {
  drawRegionOverlay();
  const status = document.getElementById('status-text');
  if (!names || names.length === 0) {
    status.innerText = state.hasModImage
      ? 'Mod image merged. Ready to save.'
      : 'Select regions and click Modify Selected.';
  } else {
    status.innerText = state.hasModImage
      ? `Merged preview. ${names.length} region(s) selected.`
      : `${names.length} region(s) selected`;
  }
}

/**
 * "Save Image" is enabled whenever the preview actually shows an image,
 * "Mask" when there is mesh data too
 * (mirrors the Python app's updateButtons logic in ui/js/preview.js).
 */
export function updateSaveMergedButton() {
  const btn = document.getElementById('btn-save-merged');
  if (!btn) return;
  const hasPreview =
    previewImg.style.display !== 'none' &&
    previewImg.naturalWidth > 0 &&
    previewImg.naturalHeight > 0;
  btn.disabled = !hasPreview;

  const mask = document.getElementById('btn-mask');
  const {available} = AtlasAPI.get_mesh_mask_state();
  mask.disabled = !hasPreview || !available;
  mask.dataset.help = available
    ? "Save or copy the area you can edit as a PNG: white inside the selected regions' meshes, transparent outside. Same size as Save Image."
    : 'Requires a usable .skel file with mesh attachments.';
}

// ─── Pan & Zoom ───────────────────────────────────────────────────────────────
function onPreviewWheel(e) {
  e.preventDefault();
  const direction = -Math.sign(e.deltaY);
  const newScale = state.viewState.scale + direction * 0.1 * state.viewState.scale;
  if (newScale > 0.1 && newScale < 50) {
    const rect = previewContainer.getBoundingClientRect();
    const cx = rect.width / 2, cy = previewZoomOriginY(rect.height, isPortrait());
    const mx = e.clientX - rect.left - cx, my = e.clientY - rect.top - cy;
    state.viewState.x     = mx - (mx - state.viewState.x) * (newScale / state.viewState.scale);
    state.viewState.y     = my - (my - state.viewState.y) * (newScale / state.viewState.scale);
    state.viewState.scale = newScale;
    applyTransform();
  }
}
// {passive:false} so preventDefault actually stops WebView2/page scroll.
// Also listen on the img — a full-page merge (no-repack) leaves a huge
// intrinsic box and some engines deliver wheel there, not the container.
previewContainer.addEventListener('wheel', onPreviewWheel, { passive: false });
previewImg.addEventListener('wheel', onPreviewWheel, { passive: false });

previewContainer.addEventListener('mousedown', (e) => {
  if (e.button !== 0 && e.button !== 1) return;
  e.preventDefault();
  state.viewState.isDragging = true;
  state.viewState.startX = e.clientX - state.viewState.x;
  state.viewState.startY = e.clientY - state.viewState.y;
});

window.addEventListener('mousemove', (e) => {
  if (state.viewState.isDragging) {
    state.viewState.x = e.clientX - state.viewState.startX;
    state.viewState.y = e.clientY - state.viewState.startY;
    applyTransform();
  }
});

// ─── Touch pan & pinch-to-zoom ────────────────────────────────────────────────
let _lastTouchDist = null;
let _lastTouchMid  = null;

function touchPair(touches) {
  return {
    dist: Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY),
    mid: {x: (touches[0].clientX + touches[1].clientX) / 2, y: (touches[0].clientY + touches[1].clientY) / 2},
  };
}
function startOneFingerDrag(touch) {
  state.viewState.isDragging = true;
  state.viewState.startX = touch.clientX - state.viewState.x;
  state.viewState.startY = touch.clientY - state.viewState.y;
}

previewContainer.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) {
    state.viewState.isDragging = false;
    const pair = touchPair(e.touches);
    _lastTouchDist = pair.dist;
    _lastTouchMid = pair.mid;
  } else if (e.touches.length === 1) {
    startOneFingerDrag(e.touches[0]);
  }
}, { passive: true });

previewContainer.addEventListener('touchmove', (e) => {
  if (e.touches.length === 2) {
    const pair = touchPair(e.touches);
    if (_lastTouchDist && _lastTouchMid) {
      // Pinch zooms around the fingers and moving both fingers pans.
      const rect = previewContainer.getBoundingClientRect();
      const cx = rect.left + rect.width / 2, cy = rect.top + previewZoomOriginY(rect.height, isPortrait());
      const rel = p => ({x: p.x - cx, y: p.y - cy});
      Object.assign(state.viewState, pinchView(state.viewState,
        {dist: _lastTouchDist, mid: rel(_lastTouchMid)}, {dist: pair.dist, mid: rel(pair.mid)}));
      applyTransform();
    }
    _lastTouchDist = pair.dist;
    _lastTouchMid = pair.mid;
  } else if (e.touches.length === 1 && state.viewState.isDragging) {
    state.viewState.x = e.touches[0].clientX - state.viewState.startX;
    state.viewState.y = e.touches[0].clientY - state.viewState.startY;
    applyTransform();
  }
}, { passive: true });

previewContainer.addEventListener('touchend', (e) => {
  _lastTouchDist = null;
  _lastTouchMid  = null;
  // One finger left after a pinch: keep panning with it from where it is.
  if (e.touches.length === 1) startOneFingerDrag(e.touches[0]);
  else state.viewState.isDragging = false;
}, { passive: true });
