// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { bmpBlob } from '../www/js/raster-url.js';

test('bmpBlob is a top-down 32-bit BMP holding the RGBA bytes unchanged', async () => {
  const rgba = new Uint8Array(Array.from({length: 24}, (_, i) => i * 9));
  const blob = bmpBlob({width: 3, height: 2, rgba});
  assert.equal(blob.type, 'image/bmp');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  assert.equal(String.fromCharCode(bytes[0], bytes[1]), 'BM');
  assert.equal(view.getUint32(2, true), bytes.length);
  const pixels = view.getUint32(10, true);
  assert.equal(pixels, 14 + view.getUint32(14, true)); // right after the V4 header
  assert.deepEqual([view.getInt32(18, true), view.getInt32(22, true)], [3, -2]);
  assert.deepEqual([view.getUint16(28, true), view.getUint32(30, true)], [32, 3]);
  assert.deepEqual([54, 58, 62, 66].map(at => view.getUint32(at, true)), [0xff, 0xff00, 0xff0000, 0xff000000]);
  assert.deepEqual(bytes.slice(pixels), rgba);
});
