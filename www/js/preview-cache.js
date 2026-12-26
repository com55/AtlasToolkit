// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
/**
 * LRU cache of preview blob: URLs. JobRunner must not import this module.
 */

export function viewPreviewKey(names, loadEpoch, meshMaskEnabled, skelEpoch, forceResize = false) {
  const sorted = [...(names || [])].map(String).sort();
  return `view:${sorted.join('\0')}:${loadEpoch}:${meshMaskEnabled ? 1 : 0}:${skelEpoch}:${forceResize ? 1 : 0}`;
}

export function editPreviewKey(pageIndex, modGeneration, loadEpoch, packSig = '') {
  const base = `edit:${pageIndex}:${modGeneration}:${loadEpoch}`;
  return packSig === '' || packSig == null ? base : `${base}:${packSig}`;
}

/** Pack-option fingerprint so Edit A→B→A (nest/gap/mesh-aware) can hit. */
export function packSignature(nestEnabled, gapDistance, meshAware) {
  return `${nestEnabled ? 1 : 0}:${Number(gapDistance)}:${meshAware ? 1 : 0}`;
}

export class PreviewCache {
  constructor(maxSize = 24, maxBytes = Infinity) {
    this.maxSize = maxSize;
    this.maxBytes = maxBytes;
    this._map = new Map(); // key -> blob: URL, insertion order = LRU
    this._bytes = new Map(); // blob: URL -> size given to set()
  }

  has(key) {
    return this._map.has(key);
  }

  get(key) {
    if (!this._map.has(key)) return null;
    const url = this._map.get(key);
    this._map.delete(key);
    this._map.set(key, url);
    return url;
  }

  /** Keep `url` (of `bytes` size), dropping the least recently used entries
   *  past either limit. The entry just stored always stays. */
  set(key, url, bytes = 0) {
    if (this._map.has(key)) {
      const prev = this._map.get(key);
      this._map.delete(key);
      if (prev && prev !== url) this._revoke(prev);
    }
    this._map.set(key, url);
    this._bytes.set(url, bytes);
    while (this._map.size > this.maxSize || (this._map.size > 1 && this._totalBytes() > this.maxBytes)) {
      const oldest = this._map.keys().next().value;
      const evicted = this._map.get(oldest);
      this._map.delete(oldest);
      this._revoke(evicted);
    }
  }

  owns(url) {
    if (!url) return false;
    for (const cached of this._map.values()) {
      if (cached === url) return true;
    }
    return false;
  }

  invalidateAll() {
    for (const url of this._map.values()) this._revoke(url);
    this._map.clear();
  }

  _totalBytes() {
    let total = 0;
    for (const size of this._bytes.values()) total += size;
    return total;
  }

  _revoke(url) {
    this._bytes.delete(url);
    if (url && String(url).startsWith('blob:')) {
      try { URL.revokeObjectURL(url); } catch { /* already revoked */ }
    }
  }
}

/** LRU of packed Edit-mode session snapshots. Does not revoke blob URLs. */
export class PackResultCache {
  constructor(maxSize = 12) {
    this.maxSize = maxSize;
    this._map = new Map();
  }

  get(key) {
    if (!this._map.has(key)) return null;
    const value = this._map.get(key);
    this._map.delete(key);
    this._map.set(key, value);
    return value;
  }

  set(key, value) {
    if (this._map.has(key)) this._map.delete(key);
    this._map.set(key, value);
    while (this._map.size > this.maxSize) {
      const oldest = this._map.keys().next().value;
      this._map.delete(oldest);
    }
  }

  invalidateAll() {
    this._map.clear();
  }
}
