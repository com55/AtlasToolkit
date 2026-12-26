// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0

const BMP_HEADER_BYTES = 122;

/** Uncompressed 32-bit BMP (BITMAPV4HEADER, top-down, alpha mask) around
 *  straight RGBA bytes. The bytes are used as they are, so building it costs
 *  a copy instead of a PNG encode. */
export function bmpBlob({width, height, rgba}) {
  const header = new DataView(new ArrayBuffer(BMP_HEADER_BYTES));
  const u32 = (offset, value) => header.setUint32(offset, value, true);
  header.setUint16(0, 0x424d); // "BM"
  u32(2, BMP_HEADER_BYTES + rgba.byteLength);
  u32(10, BMP_HEADER_BYTES);
  u32(14, 108); // BITMAPV4HEADER
  header.setInt32(18, width, true);
  header.setInt32(22, -height, true); // negative: rows run top to bottom
  header.setUint16(26, 1, true);
  header.setUint16(28, 32, true);
  u32(30, 3); // BI_BITFIELDS
  u32(34, rgba.byteLength);
  u32(54, 0x000000ff); u32(58, 0x0000ff00); u32(62, 0x00ff0000); u32(66, 0xff000000); // R G B A
  u32(70, 0x73524742); // sRGB
  return new Blob([header, rgba], {type: 'image/bmp'});
}

async function pngBlob({width, height, rgba}) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(
    value => value ? resolve(value) : reject(new Error('PNG encoding failed')), 'image/png'));
}

let _bmpAlpha = null;

/** Whether this browser draws a BMP's alpha channel: asked once, by drawing
 *  one half-transparent and one clear pixel. */
function bmpAlphaWorks() {
  return _bmpAlpha ??= (async () => {
    const url = URL.createObjectURL(bmpBlob({width: 2, height: 1, rgba: new Uint8Array([255, 0, 0, 128, 0, 255, 0, 0])}));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 2; canvas.height = 1;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const [r, g, b, a, , , , clear] = context.getImageData(0, 0, 2, 1).data;
      return r > 250 && g === 0 && b === 0 && a === 128 && clear === 0;
    } catch {
      return false;
    } finally {
      URL.revokeObjectURL(url);
    }
  })();
}

/** A browser-owned URL showing a host RGBA raster. For display only: Save and
 *  Copy get their PNG from the host. */
export async function rasterToUrl(raster) {
  return URL.createObjectURL(await bmpAlphaWorks() ? bmpBlob(raster) : await pngBlob(raster));
}
