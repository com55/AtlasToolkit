// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
import { desktopCall } from './desktop.js';
import { AtlasAPI } from './atlas-api.js';
import { state, getSelectedKeys, getSelectedLabels, getSelectedRegions } from './state.js';
import { loadRegions, updateButtons, updateRemoveButtonState, updateRenameButtonState } from './region-list.js';
import { setMode, onModPreviewReceived, updateMeshCroppingUI } from './modify-mode.js';
import { previewContainer, previewImg, resetPreview, clearOverlay, updatePreview } from './preview.js';
import { showToast, showConfirm, isAddRegionDialogOpen, applyMissingImageDrop, applyAddRegionImageDrop } from './dialogs.js';
import { isBusy, noteBusyConflict } from './busy-overlay.js';
import { platform, isPywebviewDesktop, fileFromUrl, isSkelFilename } from './platform.js';
import { hostContext, atlasDropRefusal } from './host-mode.js';

const dropOverlay = document.getElementById('drop-overlay');
const contextMenu = document.getElementById('context-menu');

function showDropOverlay() {
  dropOverlay.classList.remove('hidden');
  dropOverlay.style.pointerEvents = 'auto';
}
function hideDropOverlay() {
  dropOverlay.classList.add('hidden');
  dropOverlay.style.pointerEvents = 'none';
}

async function processDroppedFiles(files) {
  if (!files || files.length === 0) return;
  if (isBusy()) {
    noteBusyConflict();
    return;
  }

  const isPng = (f) => f && (f.type === 'image/png' || /\.png$/i.test(f.name || ''));
  const skelFiles = files.filter((f) => isSkelFilename(f.name));
  const atlasCandidates = files.filter((f) => !isPng(f) && !isSkelFilename(f.name));

  // Dropping a new atlas (a non-image, non-skel file is present) over an
  // in-progress edit session would discard unsaved modifications — confirm
  // first. A lone .skel drop does not replace the atlas, so skip this.
  const host = hostContext();
  if (host && atlasCandidates.length > 0) {
    showToast(atlasDropRefusal(host), 'info');
    return;
  }

  if (atlasCandidates.length > 0 && AtlasAPI.has_pending_modifications && AtlasAPI.has_pending_modifications()) {
    const ok = await showConfirm(
      // matches old Python engine's ui/js/ui.js DISCARD_MOD_MESSAGE exactly
      'You have unsaved atlas modifications.\nContinue and discard them?',
      'Discard modifications?',
    );
    if (!ok) return;
  }

  if (atlasCandidates.length > 0) {
    const loaded = await AtlasAPI.load_from_files(files, { showNoAtlasToast: false });

    if (loaded === 'cancelled') {
      showToast('Cancelled', 'info');
      return;
    }
    if (loaded) {
      if (state.currentMode === 'modify') {
        setMode('extract');
        state.modifyRegionBounds = {};
        state.hasModImage = false;
      }
      state.selectedIndices.clear();
      state.lastClickIndex = -1;
      previewImg.style.display = 'none';
      resetPreview();
      clearOverlay();
      updateButtons();
      updateRemoveButtonState();
      updateRenameButtonState();
      await loadRegions();
      updateMeshCroppingUI();
      showToast('Atlas loaded via drag & drop.', 'success');
      return;
    }

    showToast('No valid atlas-format text file found in dropped files.', 'error');
    return;
  }

  if (skelFiles.length > 0) {
    await applyDroppedSkelFile(skelFiles[0]);
    return;
  }

  const imgFile = files.find(isPng);
  if (imgFile && state.currentMode === 'modify') {
    const keys = getSelectedKeys();
    if (keys.length === 0) { showToast('Select at least one region first.', 'error'); return; }
    const result = await AtlasAPI.process_mod_image(imgFile, keys);
    if (result) {
      await onModPreviewReceived(result);
      showToast('Mod image loaded via drag & drop.', 'success');
    }
  } else {
    showToast('Enter Edit Mode first to drop images.', 'error');
  }
}

export async function applyDroppedSkelFile(file) {
  if (!AtlasAPI.get_current_atlas_filename()) {
    showToast('Load an atlas first to attach a .skel file.', 'error');
    return false;
  }
  const ok = await AtlasAPI.apply_skel_file(file);
  if (!ok) {
    showToast('Failed to read .skel file.', 'error');
    return false;
  }
  updateMeshCroppingUI();
  if (state.currentMode !== 'modify') await updatePreview(getSelectedRegions());
  showToast(`Loaded ${file.name}.`, 'success');
  return true;
}

/** Native OS drop delivers a path, not a browser File — load bytes then reuse
 *  the same apply path as the in-page drop handler. */
export async function applyNativeSkelDrop(asset) {
  if (isBusy()) {
    noteBusyConflict();
    return false;
  }
  try {
    const file = await fileFromUrl(asset, 'application/octet-stream');
    return applyDroppedSkelFile(file);
  } catch (e) {
    console.error(e);
    showToast('Failed to read .skel file.', 'error');
    return false;
  }
}

/** Route app-process drops in the same priority order as native dialogs. */
export async function handleDesktopDrop(event, actions) {
  hideDropOverlay();
  const {type, file, bundle, x, y, message} = event;
  const png = type === 'file' && /\.png$/i.test(file.name);
  if (type === 'error') { showToast(message, 'error'); return; }
  if (document.body.dataset.missingDialogOpen === 'true') {
    if (png) await applyMissingImageDrop(file, x, y);
    return;
  }
  if (document.body.dataset.addRegionDialogOpen === 'true') {
    if (png) await applyAddRegionImageDrop(file);
    return;
  }
  if (isBusy()) { noteBusyConflict(); return; }
  if (type === 'atlas') {
    const host = hostContext();
    if (host) { showToast(atlasDropRefusal(host), 'info'); return; }
    if (AtlasAPI.has_pending_modifications() && !(await actions.confirmDiscard())) return;
    return actions.openAtlasBundle(bundle, {viaDrop: true});
  }
  if (type === 'file' && /\.skel$/i.test(file.name)) return applyNativeSkelDrop(file);
  if (png) return actions.applyModImage(file);
  showToast('Unsupported file type.', 'error');
}

// The missing-images dialog runs its own per-row drag-drop handling while
// open; stand down here so we don't also try to load the dropped PNG as a
// new atlas/mod-image.
const isMissingDialogOpen = () => document.body.dataset.missingDialogOpen === 'true';

// ─── Browser / PWA drag & drop ───────────────────────────────────
['dragover', 'drop'].forEach(ev => window.addEventListener(ev, e => e.preventDefault(), false));

window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  if (isBusy()) return;
  if (isMissingDialogOpen()) return;
  if (isAddRegionDialogOpen()) return;
  if (e.dataTransfer.types.includes('Files')) showDropOverlay();
});

dropOverlay.addEventListener('dragover', e => e.preventDefault());

dropOverlay.addEventListener('dragleave', (e) => {
  e.preventDefault();
  if (e.relatedTarget === null || !dropOverlay.contains(e.relatedTarget)) hideDropOverlay();
});

dropOverlay.addEventListener('drop', async (e) => {
  e.preventDefault();
  if (isMissingDialogOpen()) return;
  if (isAddRegionDialogOpen()) return;
  hideDropOverlay();

  // Desktop native drops arrive through desktop_commands.on_drop and SSE
  // with granted asset descriptors; handleDesktopDrop owns that path.
  if (isPywebviewDesktop()) return;

  const files = Array.from(e.dataTransfer.files);
  await processDroppedFiles(files);
});

// ─── Context Menu ─────────────────────────────────────────────────────────────
previewContainer.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (state.currentMode !== 'extract') return;
  if (previewImg.style.display === 'none' || !previewImg.src) return;
  // The mask items follow the Mask button: same state, same reason when off.
  const mask = document.getElementById('btn-mask');
  for (const item of contextMenu.querySelectorAll('.mask-item')) {
    item.disabled = mask.disabled;
    if (mask.disabled) item.dataset.help = mask.dataset.help;
    else delete item.dataset.help;
  }
  contextMenu.classList.remove('hidden');
  contextMenu.style.left = Math.max(8, Math.min(e.clientX, window.innerWidth - contextMenu.offsetWidth - 8)) + 'px';
  contextMenu.style.top  = Math.max(8, Math.min(e.clientY, window.innerHeight - contextMenu.offsetHeight - 8)) + 'px';
});

window.addEventListener('click', () => contextMenu.classList.add('hidden'));
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') contextMenu.classList.add('hidden'); });

// ─── Mask Menu ────────────────────────────────────────────────────────────────
export function initMaskMenu() {
  const btn = document.getElementById('btn-mask');
  const menu = document.getElementById('mask-menu');
  const setOpen = open => {
    menu.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    const rect = btn.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${rect.bottom + 4}px`;
  };
  // One listener: a click on the button toggles, any other click closes.
  window.addEventListener('click', e => setOpen(btn.contains(e.target) && menu.classList.contains('hidden')));
  window.addEventListener('resize', () => setOpen(false));
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || menu.classList.contains('hidden')) return;
    if (menu.contains(document.activeElement)) btn.focus();
    setOpen(false);
  });
}

/**
 * Read back the PNG bytes actually behind the visible <img> instead of
 * re-encoding via canvas.toBlob() — a canvas round-trip softens edges
 * (port of old Python engine's ui/js/preview.js getPreviewPngBlob(); the old
 * app avoided this by writing the PIL-generated PNG directly). previewImg.src
 * is a blob: URL (or rarely a data: URL), so fetch() reads the PNG bytes
 * without a second canvas encode. Falls back to a canvas capture only if
 * that somehow fails.
 */
async function getPreviewPngBlob() {
  return state.currentMode === 'modify' ? AtlasAPI.save_page_image() : AtlasAPI.save_image();
}

/** Port of old Python engine's ui/js/extract.js previewSaveDefaultName(). */
function previewSaveDefaultName(names) {
  if (!names || names.length === 0) return 'image.png';
  const safe = names.map(n => String(n).replace(/[<>:"/\\|?*]/g, '_'));
  if (safe.length === 1) return `${safe[0]}.png`;
  if (safe.length <= 5) return `${safe.join('+')}.png`;
  const more = safe.length - 5;
  return `${safe.slice(0, 5).join('+')}+ ${more} more.png`;
}

export async function copyPreviewImage() {
  contextMenu.classList.add('hidden');
  // Reuse the shown preview's pixels: re-rendering and PNG round trips
  // made Copy take about a second on large selections.
  await copyPng('Image', getPreviewPngBlob,
    () => state.currentMode === 'modify' ? null : AtlasAPI.preview_raster(getSelectedKeys()));
}

export async function copyMask() {
  let mask = null;
  const copied = await copyPng('Mask', async () => {
    mask = await AtlasAPI.save_mask();
    return mask?.blob;
  });
  if (copied) noteRegionsWithoutMesh(mask.withoutMesh);
}

/** Put a PNG on the clipboard: `getRaster`'s pixels on the desktop when it has
 *  them, else `getBlob`'s file. False if it failed (already reported). */
async function copyPng(what, getBlob, getRaster = () => null) {
  const noImage = new Error(`No ${what.toLowerCase()} to copy.`);
  const requireImage = blob => { if (!blob) throw noImage; return blob; };
  try {
    let pngPromise;
    if (isPywebviewDesktop()) {
      // Let the closed menu paint before the copy work holds the page, or
      // the click looks stuck. (Web keeps its synchronous clipboard.write:
      // it must start inside the click.) The timeout covers a stalled rAF.
      await new Promise(resolve => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(resolve, 0));
        setTimeout(resolve, 100);
      });
      const raster = getRaster();
      let blob = null;
      let result;
      if (raster) {
        result = await desktopCall('copy_raster', [raster.width, raster.height, raster.rgba]);
      } else {
        blob = requireImage(await getBlob());
        result = await desktopCall('copy_image', [new Uint8Array(await blob.arrayBuffer())]);
      }
      if (result.ok) {
        showToast(`${what} copied to clipboard.`, 'success');
        return true;
      }
      if (!result.unsupported) throw new Error(result.error || `Failed to copy ${what.toLowerCase()}.`);
      pngPromise = blob ? Promise.resolve(blob) : getBlob().then(requireImage);
    } else {
      // Browsers hide the clipboard from plain-http pages other than localhost.
      if (!navigator.clipboard) throw new Error('Copying needs an https page.');
      pngPromise = getBlob().then(requireImage);
    }
    // Start the write during the click, while the document still has focus.
    // Observe rejection even if constructing ClipboardItem itself fails.
    pngPromise.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
    showToast(`${what} copied to clipboard.`, 'success');
    return true;
  } catch (e) {
    console.error(e);
    showToast(e === noImage ? noImage.message : (e.message || `Failed to copy ${what.toLowerCase()}.`), 'error');
    return false;
  }
}

export async function savePreviewImageAs() {
  contextMenu.classList.add('hidden');
  try {
    const blob = await getPreviewPngBlob();
    if (!blob) { showToast('Error: No image to save.', 'error'); return; }

    await saveImageBlob(blob, previewSaveDefaultName(getSelectedLabels()), 'Image');
  } catch (e) { reportSaveError(e, 'image'); }
}

export async function exportMask() {
  try {
    const filename = previewSaveDefaultName(getSelectedLabels()).replace(/\.png$/i, '') + '_mask.png';
    const mask = await AtlasAPI.save_mask();
    if (!mask) { showToast('Error: No mask to save.', 'error'); return; }
    if (await saveImageBlob(mask.blob, filename, 'Mask')) noteRegionsWithoutMesh(mask.withoutMesh);
  } catch (e) { reportSaveError(e, 'mask'); }
}

function noteRegionsWithoutMesh(names) {
  if (!names.length) return;
  const list = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
  showToast(`No mesh, so all white in the mask: ${list}`, 'info');
}

function reportSaveError(e, what) {
  if (e?.name === 'AbortError') { showToast('Save cancelled.', 'info'); return; }
  console.error(e);
  showToast(`Failed to save ${what}.`, 'error');
}

/** Hand `blob` to the host page, a save dialog or a download. False if cancelled. */
async function saveImageBlob(blob, filename, what) {
  const sink = platform.downloadSink();
  if (sink) { sink(filename, blob); showToast(`${what} saved.`, 'success'); return true; }

  // platform.js branches browser (File System Access API) vs pywebview
  // (native save dialog and grant write) — see D1's revised split.
  const hasNativeDialog = isPywebviewDesktop() || typeof window.showSaveFilePicker === 'function';
  if (hasNativeDialog) {
    const saved = await platform.saveFileWithDialog(filename, blob);
    if (saved) { showToast(`${what} saved.`, 'success'); return true; }
    showToast('Cancelled', 'info'); // matches old ui/js/extract.js's "Cancelled"
    return false;
  }

  const url  = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href     = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast(`${what} download started.`, 'success');
  return true;
}
