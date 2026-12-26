// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
/** Real-browser verification of the locally built Python engine. */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, '../../dist/web');

async function waitInPage(page, asyncPredicate, timeout = 60000, arg = null) {
  await page.evaluate(async ({source, timeout, arg}) => {
    const predicate = (0, eval)('(' + source + ')');
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await predicate(arg)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Page condition did not become true within ' + timeout + ' ms');
  }, {source: asyncPredicate.toString(), timeout, arg});
}

async function waitForEdit(page) {
  await waitInPage(page, async () => document.body.classList.contains('mode-modify') && !(await window.__appModule('busy-overlay')).isBusy());
}

async function loadChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    'playwright-core',
    'playwright',
    path.join(os.homedir(), '.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright-core/index.js'),
    path.join(os.homedir(), '.npm-global/lib/node_modules/playwright-core/index.js'),
    '/usr/lib/node_modules/playwright-core/index.js',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate);
      const pw = mod.chromium ? mod : mod.default;
      if (pw && pw.chromium) return pw.chromium;
    } catch { /* try next */ }
  }
  return null;
}

if (!fs.existsSync(path.join(SITE, 'pyodide/pyodide.asm.wasm'))) {
  console.log('SKIP: dist/web/pyodide/pyodide.asm.wasm is missing; build the web site first.');
  process.exit(0);
}
const chromium = await loadChromium();
if (!chromium) {
  console.log('SKIP: playwright-core not found (set $PLAYWRIGHT_CORE to its index.js to run).');
  process.exit(0);
}

const HARNESS = `<!doctype html><meta charset="utf-8"><script type="module">
import { startEngine, callHost, stopEngine, HostError } from '/js/engine-client.js';
window.engine = { startEngine, callHost, stopEngine, HostError };
</script>`;
const mime = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.png': 'image/png',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.json': 'application/json',
  '.zip': 'application/zip', '.whl': 'application/octet-stream',
};
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/__test.html') {
    res.setHeader('content-type', 'text/html');
    res.end(HARNESS);
    return;
  }
  let filename;
  try {
    filename = path.resolve(SITE, '.' + decodeURIComponent(pathname === '/' ? '/index.html' : pathname));
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!filename.startsWith(SITE + path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader('content-type', mime[path.extname(filename)] || 'application/octet-stream');
  fs.createReadStream(filename).pipe(res);
});

let browser;
const external = [];
async function checkWithin(label, check) {
  let timer;
  try {
    return await Promise.race([
      check(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after 30 s`)), 30000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const installAppModuleHelper = () => {
    window.__appModule = name => window.__atlasModules
      ? Promise.resolve(window.__atlasModules[name])
      : import('/js/' + name + '.js');
  };
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(installAppModuleHelper);
  const page = await context.newPage();
  const localOnly = (route) => {
    if (new URL(route.request().url()).host !== new URL(origin).host) {
      external.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  };
  // Context routing also covers fetches initiated inside the engine Worker.
  await context.route('**/*', localOnly);
  await page.route('**/*', localOnly);
  await page.goto(`${origin}/__test.html`);
  await page.waitForFunction(() => !!window.engine, null, {polling: 500});
  page.setDefaultTimeout(120000);
  await page.evaluate(async () => {
    await Promise.race([
      window.engine.startEngine(() => {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Engine start timed out')), 120000)),
    ]);
  });
  console.log('PASS startEngine resolves');

  await checkWithin('required_pages', () => page.evaluate(async () => {
    window.atlasText = 'p.png\nsize: 9,7\npma: false\na\n bounds: 1,2,3,2\n';
    const pages = await window.engine.callHost('required_pages', [window.atlasText]);
    if (JSON.stringify(pages) !== '["p.png"]') throw new Error('Unexpected required_pages result');
  }));
  console.log('PASS required_pages returns the page list');

  await checkWithin('load and preview raster', () => page.evaluate(async () => {
    const canvas = new OffscreenCanvas(9, 7);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgb(10,20,30)';
    ctx.fillRect(0, 0, 9, 7);
    ctx.fillStyle = 'rgb(61,123,207)';
    ctx.fillRect(3, 3, 1, 1);
    const png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    await window.engine.callHost('load', ['synthetic.atlas', window.atlasText, { 'p.png': png }, null, null]);
    const preview = await window.engine.callHost('preview', [['a'], false, false, false, 'straight']);
    if (!(preview.rgba instanceof Uint8Array) || preview.width !== 3 || preview.height !== 2
      || preview.rgba.length !== preview.width * preview.height * 4) {
      throw new Error('Invalid preview raster');
    }
    // Page (3,3) is preview (2,1), with a 3-pixel row stride.
    const pixel = [...preview.rgba.slice(20, 24)];
    if (JSON.stringify(pixel) !== '[61,123,207,255]') throw new Error('Known pixel mismatch: ' + pixel);
  }));
  console.log('PASS preview decodes RGBA bytes with the known pixel at its expected offset');

  await checkWithin('HostError', () => page.evaluate(async () => {
    try {
      await window.engine.callHost('preview', [['missing'], false, false, false, 'straight']);
    } catch (error) {
      if (error instanceof window.engine.HostError && error.type === 'RegionNotFound') return;
      throw error;
    }
    throw new Error('Unknown region preview should reject');
  }));
  console.log('PASS Python RegionNotFound becomes a HostError');
  await checkWithin('stopEngine', () => page.evaluate(() => window.engine.stopEngine()));

  // Wait for startup so absence cannot pass merely because the script is still loading.
  const noHooks = await context.newPage();
  await noHooks.goto(origin + '/index.html', {waitUntil: 'domcontentloaded'});
  await noHooks.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000, polling:500});
  if (!await noHooks.evaluate(() => window.__atlasModules === undefined)) throw new Error('App modules exposed without test-hooks');
  await noHooks.close();
  console.log('PASS app modules are private without test-hooks');

  // Exercise the shipped page as well as the transport harness above.
  const app = await context.newPage();
  const pageErrors = [];
  app.on('pageerror', error => pageErrors.push(error.message));
  let releaseWorker;
  const workerGate = new Promise(resolve => { releaseWorker = resolve; });
  await app.route('**/workers/engine-host-worker.js', async route => {
    await workerGate;
    await route.continue();
  });
  await app.goto(origin + '/index.html?test-hooks', {waitUntil: 'domcontentloaded'});
  await app.waitForFunction(() => document.body.classList.contains('mode-extract'), null, {polling: 500});
  if (!await app.locator('.btn-open').isEnabled()) throw new Error('Open disabled before engine ready');
  if (await app.locator('#region-list').count() !== 1) throw new Error('Region list missing before engine ready');
  if (await app.locator('#status-text').textContent() !== 'Preparing AtlasToolkit engine...') throw new Error('Preparing status missing before ready');
  if (!await app.locator('#engine-ring').isVisible()) throw new Error('Engine ring hidden while preparing');
  if (!await app.locator('#start-card').isVisible()) throw new Error('Start card hidden before an atlas is open');
  await app.evaluate(async () => {
    const {AtlasAPI} = await window.__appModule('atlas-api');
    await AtlasAPI.set_forced_resizing(false);
    window.testAPI = AtlasAPI;
    window.testAtlas = 'p.png\nsize: 12,12\npma: false\na\n bounds: 0,0,10,2\n\nq.png\nsize: 12,12\npma: false\nb\n bounds: 0,0,4,6\n';
    const makePage = async (name, color) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 12;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = color; ctx.fillRect(0,0,12,12);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      return new File([blob], name, {type:'image/png'});
    };
    window.testPages = [await makePage('p.png', '#d02030'), await makePage('q.png', '#2060d0')];
    window.pendingStartupLoad = (async () => {
      const ok = await AtlasAPI.load_from_files([new File([window.testAtlas], 'synthetic.atlas'), ...window.testPages]);
      if (!ok || AtlasAPI.get_region_names().length !== 2 || !AtlasAPI.is_multi_page()) throw new Error('Two-page app load failed');
      const {loadRegions} = await window.__appModule('region-list');
      const {updateMeshCroppingUI} = await window.__appModule('modify-mode');
      await loadRegions(); updateMeshCroppingUI();
    })();
    window.startupLoadDone = false;
    window.pendingStartupLoad.then(() => { window.startupLoadDone = true; });
  });
  if (await app.evaluate(() => window.startupLoadDone)) throw new Error('Atlas loaded while Worker held');
  releaseWorker();
  await app.waitForFunction(() => document.getElementById('status-text').textContent !== 'Preparing AtlasToolkit engine...', null, {timeout: 120000, polling: 500});
  await app.evaluate(() => window.pendingStartupLoad);
  if (await app.locator('#status-text').textContent() === 'Preparing AtlasToolkit engine...') throw new Error('Preparing status remains after load');
  if (await app.locator('#engine-ring').isVisible()) throw new Error('Engine ring still shown after start');
  if (await app.locator('#start-card').isVisible()) throw new Error('Start card still shown with an atlas open');
  if (await app.locator('.region-item').count() !== 2) throw new Error('Region list count mismatch');
  await app.locator('.region-item').nth(0).click();
  await app.waitForFunction(() => {
    const img = document.getElementById('preview-img');
    return img.complete && img.naturalWidth === 10 && img.naturalHeight === 2;
  }, null, {polling: 500});
  const nonBlank = await app.evaluate(() => {
    const img = document.getElementById('preview-img');
    const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d'); ctx.drawImage(img,0,0);
    return [...ctx.getImageData(0,0,10,2).data].some((v,i) => i % 4 === 3 && v > 0);
  });
  if (!nonBlank) throw new Error('App preview is blank');
  // Drive the same selection state used by pointer selection, then render.
  await app.evaluate(async () => {
    const {state, getSelectedRegions} = await window.__appModule('state');
    state.selectedIndices = new Set([0,1]);
    const {updatePreview} = await window.__appModule('preview');
    await updatePreview(getSelectedRegions());
  });
  await app.waitForFunction(() => {
    const img = document.getElementById('preview-img');
    return img.complete && img.naturalWidth === 10 && img.naturalHeight === 6;
  }, null, {polling: 500});
  await app.evaluate(async () => {
    await window.testAPI.set_forced_resizing(true);
    const {getSelectedRegions} = await window.__appModule('state');
    const {updatePreview} = await window.__appModule('preview');
    await updatePreview(getSelectedRegions());
  });
  await app.waitForFunction(() => {
    const img = document.getElementById('preview-img');
    return img.complete && img.naturalWidth === 4 && img.naturalHeight === 6;
  }, null, {polling: 500});
  for (const id of ['chk-mesh-hull']) {
    if (!await app.locator('#' + id).isDisabled()) throw new Error(id + ' should be disabled without skeleton');
  }
  console.log('PASS real app background startup, queued load, two-page region list, nonblank preview, composite, Forced Resizing, and mesh toggles');

  // A tab uses download routing. Disable optional native save pickers so the
  // automation never opens an OS dialog on browsers that expose these APIs.
  await app.evaluate(() => { window.showSaveFilePicker = undefined; window.showDirectoryPicker = undefined; });
  const downloaded = app.waitForEvent('download');
  await app.locator('#btn-extract-all').click();
  await app.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
  await app.locator('#btn-modal-confirm').click();
  const download = await downloaded;
  if (!download.suggestedFilename().endsWith('.zip')) throw new Error('Extract All did not download a zip');
  const zip = fs.readFileSync(await download.path());
  const entries = [];
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    if (!zip.subarray(start, start + 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('ZIP entry is not PNG');
    entries.push(name);
    offset = start + size;
  }
  if (JSON.stringify(entries.sort()) !== '["a.png","b.png"]') throw new Error('Unexpected extracted entries: ' + entries);
  console.log('PASS real app Extract All downloads one PNG per region in a zip');

  await app.evaluate(() => {
    window.pendingMissing = window.testAPI.load_from_files([
      new File([window.testAtlas], 'missing.atlas'), window.testPages[0],
    ]);
  });
  await app.locator('.missing-images-overlay').waitFor({state:'visible'});
  if (!(await app.locator('.missing-images-overlay').innerText()).includes('q.png')) throw new Error('Missing-page dialog omits page');
  await app.locator('.missing-images-overlay').getByRole('button', {name:'Cancel', exact:true}).click();
  if (await app.evaluate(() => window.pendingMissing) !== 'cancelled') throw new Error('Missing-page cancellation failed');
  console.log('PASS real app missing-page dialog');

  await app.evaluate(() => {
    const duplicate = window.testAtlas.replace('\nb\n', '\na\n');
    window.pendingDuplicate = window.testAPI.load_from_files([
      new File([duplicate], 'duplicate.atlas'), ...window.testPages,
    ]);
  });
  await app.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
  const message = await app.locator('#modal-message').innerText();
  if (!message.includes('atlas has duplicate region names: a')) throw new Error('DuplicateRegionName message missing: ' + message);
  if (await app.locator('#modal-title').innerText() !== 'Cannot open atlas') throw new Error('Wrong error title');
  await app.locator('#btn-modal-confirm').click();
  if (await app.evaluate(() => window.pendingDuplicate) !== false) throw new Error('Duplicate load should return false');
  await app.locator('#mode-modify').click();
  await waitForEdit(app);
  if (!await app.locator('#advance-toolbar').isVisible()) throw new Error('Edit toolbar hidden');
  if (await app.locator('#options-group-advance').count()) throw new Error('Advance toggle remains');
  await app.locator('#page-next').click();
  await app.waitForFunction(() => document.getElementById('page-indicator').textContent.includes('2 / 2'), null, {polling:500});
  await app.evaluate(async () => {
    const {state} = await window.__appModule('state');
    const {onModPreviewReceived, refreshStructuralUi} = await window.__appModule('modify-mode');
    const api = window.testAPI;
    const png = async (w,h) => {
      const c = new OffscreenCanvas(w,h); const ctx = c.getContext('2d');
      ctx.fillStyle = '#40a060'; ctx.fillRect(0,0,w,h);
      return new File([await c.convertToBlob({type:'image/png'})], 'mod.png', {type:'image/png'});
    };
    window.makeMod = png;
    const {isBusy} = await window.__appModule('busy-overlay');
    const modifying = api.process_mod_image(await png(4,6), ['b']);
    if (!isBusy()) throw new Error('Modify is running without a busy lock');
    const modified = await modifying;
    if (isBusy()) throw new Error('Modify did not release its busy lock');
    await onModPreviewReceived(modified);
    await onModPreviewReceived(await api.process_mod_image(await png(10,6), ['a','b']));
    if (!api.has_pending_modifications()) throw new Error('Modify did not mark pending');
    await onModPreviewReceived(await api.rename_region('a','renamed'));
    await refreshStructuralUi(['a']);
    if (api.get_region_names().find(r => r.key === 'a')?.label !== 'renamed') throw new Error('Rename lost key');
    if (!api.get_modified_region_names().includes('a')) throw new Error('Rename not highlighted');
    if ((await api.validate_region_name('renamed', null)).ok) throw new Error('Duplicate validation accepted');
    if (!(await api.validate_region_name('renamed', 'a')).ok) throw new Error('Rename exclusion failed');
    await onModPreviewReceived(await api.add_region(await png(3,3), 'added'));
    const added = api.get_region_names().find(r => r.label === 'added');
    await onModPreviewReceived(await api.remove_regions([added.key, 'b']));
    await refreshStructuralUi(['a']);
    if (api.get_region_names().length !== 1) throw new Error('Multi-page remove failed');
    const blob = await api.save_page_image();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.slice(0,8).join() !== '137,80,78,71,13,10,26,10') throw new Error('Edit image is not PNG');
    const bitmap = await createImageBitmap(blob);
    const img = document.getElementById('preview-img');
    await img.decode();
    if (bitmap.width !== img.naturalWidth || bitmap.height !== img.naturalHeight) throw new Error('Active page PNG dimensions mismatch');
    bitmap.close();
  });
  await app.evaluate(async () => {
    const {copyPreviewImage} = await window.__appModule('drop');
    const original = navigator.clipboard.write;
    let copied;
    navigator.clipboard.write = async items => { copied = await items[0].getType('image/png'); };
    try {
      await copyPreviewImage();
      const expected = new Uint8Array(await (await window.testAPI.save_page_image()).arrayBuffer());
      const actual = new Uint8Array(await copied.arrayBuffer());
      if (actual.join() !== expected.join()) throw new Error('Copy Image differs from active page PNG');
    } finally { navigator.clipboard.write = original; }
  });
  await app.evaluate(async () => {
    window.showToast('probe', 'success');
    const toast = [...document.querySelectorAll('.toast')].pop();
    // slideIn's first frame must be hidden, or the toast pops in with no entry animation.
    const opacity = Number(getComputedStyle(toast).opacity);
    if (opacity > 0.5) throw new Error('Toast has no entry animation, opacity ' + opacity);
  });
  const imageDownload = app.waitForEvent('download');
  await app.evaluate(async () => (await window.__appModule('drop')).savePreviewImageAs());
  const imageSaved = await imageDownload;
  const imageBytes = fs.readFileSync(await imageSaved.path());
  const expectedImage = await app.evaluate(async () => [...new Uint8Array(await (await window.testAPI.save_page_image()).arrayBuffer())]);
  if (!imageBytes.equals(Buffer.from(expectedImage))) throw new Error('Save Image differs from active page PNG');
  const beforeError = await app.locator('#preview-img').getAttribute('src');
  await app.evaluate(() => { window.tooLarge = window.makeMod(10001,4).then(file => window.testAPI.process_mod_image(file, ['a'])); });
  await app.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
  await app.locator('#btn-modal-confirm').click();
  await app.evaluate(() => window.tooLarge);
  if (await app.locator('#preview-img').getAttribute('src') !== beforeError) throw new Error('Failed edit changed preview');
  await app.locator('#mode-extract').click();
  await app.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
  if (!(await app.locator('#modal-message').innerText()).includes('unsaved')) throw new Error('Unsaved prompt missing');
  await app.locator('#btn-modal-cancel').click();
  await app.locator('#btn-reset-mod').click();
  await app.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
  await app.locator('#btn-modal-confirm').click();
  await app.waitForFunction(() => !window.testAPI.has_pending_modifications(), null, {polling:500});
  await app.waitForFunction(() => document.querySelectorAll('.region-item').length === 2, null, {polling:500});
  await app.evaluate(async () => {
    const {onModPreviewReceived} = await window.__appModule('modify-mode');
    await onModPreviewReceived(await window.testAPI.rename_region('a','saved'));
  });
  await app.evaluate(async () => {
    const original = window.showSaveFilePicker;
    const originalDirectoryPicker = window.showDirectoryPicker;
    window.showDirectoryPicker = async () => { throw new Error('Unexpected directory picker call'); };
    window.showSaveFilePicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    try {
      if (await window.testAPI.save_modified() !== 'Cancelled') throw new Error('Save cancellation did not propagate');
      if (!window.testAPI.has_pending_modifications()) throw new Error('Cancelled Save cleared pending edits');
    } finally {
      window.showSaveFilePicker = original;
      window.showDirectoryPicker = originalDirectoryPicker;
    }
  });
  const savedDownload = app.waitForEvent('download');
  await app.evaluate(() => window.testAPI.save_modified());
  const saved = await savedDownload;
  const savedZip = fs.readFileSync(await saved.path());
  if (!savedZip.includes(Buffer.from('synthetic.atlas')) || !savedZip.includes(Buffer.from('.png'))) throw new Error('Save ZIP missing atlas or PNG');
  await app.evaluate(async () => {
    const {onModPreviewReceived} = await window.__appModule('modify-mode');
    const result = await window.testAPI.set_settings({alpha:'premultiplied'});
    await onModPreviewReceived(result);
    if (result.state.hasPending) throw new Error('Cache-hit setting marked saved output pending');
    if (document.getElementById('btn-save-mod').disabled || document.getElementById('btn-reset-mod').disabled) throw new Error('Cache-hit setting disabled Save As or Reset after Save');
  });
  await waitForEdit(app);
  const beforeOversizedAdd = await app.locator('.region-item').allTextContents();
  const oversizedPNG = Buffer.from(await app.evaluate(async () => {
    const file = await window.makeMod(10001, 4);
    return Array.from(new Uint8Array(await file.arrayBuffer()));
  }));
  await app.locator('#btn-add-region').click();
  await app.locator('#add-file-input').setInputFiles({name:'oversized.png', mimeType:'image/png', buffer:oversizedPNG});
  await app.locator('#add-name-input').fill('oversized');
  await app.locator('#add-confirm-btn').click();
  await app.waitForFunction(() => document.getElementById('modal-title').innerText === 'Cannot add region', null, {polling:500});
  const oversizedMessage = await app.locator('#modal-message').innerText();
  if (!/the packed layout would be about .*over the 10000 px per side limit/.test(oversizedMessage)) throw new Error('Oversized Add dialog discarded engine message: ' + oversizedMessage);
  await app.locator('#btn-modal-confirm').click();
  await waitForEdit(app);
  if (JSON.stringify(await app.locator('.region-item').allTextContents()) !== JSON.stringify(beforeOversizedAdd)) throw new Error('Failed Add changed region list');
  await app.locator('#mode-extract').click();
  await app.waitForFunction(() => document.body.classList.contains('mode-extract'), null, {polling:500});
  if (await app.locator('#advance-toolbar').isVisible()) throw new Error('Toolbar visible in View');
  console.log('PASS real app Edit modify, composite, pages, structural edits, validation, PNG, failed edit rollback, unsaved prompt, Reset, Save ZIP');

  if (pageErrors.length) throw new Error('App page errors: ' + pageErrors.join('; '));
  console.log('PASS real app DuplicateRegionName alert');
  await app.evaluate(async () => (await window.__appModule('engine-client')).stopEngine());

  const recovery = await context.newPage();
  await recovery.goto(origin + '/index.html?test-hooks', {waitUntil:'domcontentloaded'});
  await recovery.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000,polling:500});
  await recovery.evaluate(async () => {
    const {AtlasAPI} = await window.__appModule('atlas-api');
    const c = new OffscreenCanvas(4,4);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#40a060';
    ctx.fillRect(0,0,4,4);
    const png = new File([await c.convertToBlob({type:'image/png'})], 'p.png');
    await AtlasAPI.load_from_files([new File(['p.png\nsize: 4,4\na\n bounds: 0,0,4,4\n'], 'recovery.atlas'), png]);
    await (await window.__appModule('region-list')).loadRegions();
    await (await window.__appModule('modify-mode')).enterEditMode();
    await AtlasAPI.rename_region('a','lost');
    window.recoveryAPI = AtlasAPI;
    window.__atlasToolkitTestHooks.killEngine();
  });
  await recovery.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
  if (!(await recovery.locator('#modal-message').innerText()).includes('edits were lost')) throw new Error('Engine death alert missing');
  await recovery.locator('#btn-modal-confirm').click();
  await recovery.waitForFunction(() => document.body.classList.contains('mode-extract') && document.querySelector('.region-item')?.textContent === 'a', null, {timeout:120000,polling:500});
  if (await recovery.evaluate(() => window.recoveryAPI.has_pending_modifications())) throw new Error('Recovery retained edits');
  await recovery.close();
  console.log('PASS engine death alert and pristine reload');

  const idleApp = await context.newPage();
  await idleApp.goto(origin + '/index.html?test-hooks', {waitUntil: 'domcontentloaded'});
  await idleApp.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout: 120000, polling: 500});
  if (await idleApp.locator('#status-text').textContent() !== 'Ready') throw new Error('Idle app status is not Ready');
  if (await idleApp.locator('#engine-ring').isVisible()) throw new Error('Idle app still shows the engine ring');
  if (!await idleApp.locator('#start-card').isVisible()) throw new Error('Idle app has no start card');
  if (await idleApp.locator('#btn-install-update-file').count()) throw new Error('Desktop-only install button is in the web page');
  await idleApp.locator('#btn-about').click();
  await idleApp.locator('#about-overlay:not(.hidden)').waitFor();
  const appVersion = await idleApp.locator('meta[name="app-version"]').getAttribute('content');
  if (!(await idleApp.locator('.about-head').textContent()).includes(`v${appVersion}`)) throw new Error('About shows no app version');
  await idleApp.waitForFunction(() => /spine-atlas-toolkit \d/.test(document.querySelector('.about-body').textContent), null, {polling: 500});
  if (!/Pyodide \d/.test(await idleApp.locator('.about-body').textContent())) throw new Error('About shows no Pyodide runtime');
  await idleApp.locator('.about-tab[data-tab="credits"]').click();
  const credits = await idleApp.locator('.about-body').textContent();
  if (!credits.includes('Pyodide') || !credits.includes('NumPy') || credits.includes('pywebview')) throw new Error('Web credits list the wrong packages: ' + credits);
  await idleApp.locator('.about-tab[data-tab="licenses"]').click();
  await idleApp.locator('.about-body .about-table td', {hasText: 'Pyodide'}).first().waitFor();
  if (await idleApp.locator('.about-file-btn').count() !== 3) throw new Error('Licenses tab does not offer all three files');
  await idleApp.locator('.about-file-btn[data-file="LICENSE"]').click();
  await idleApp.waitForFunction(() => document.querySelector('.about-body').textContent.includes('Apache License'), null, {polling: 500});
  if (await idleApp.locator('.about-license').evaluate(el => getComputedStyle(el).whiteSpace) !== 'pre') throw new Error('License text wraps');
  await idleApp.locator('#about-close').click();
  await idleApp.locator('#about-overlay.hidden').waitFor({state: 'attached'});
  await idleApp.evaluate(async () => (await window.__appModule('engine-client')).stopEngine());
  await idleApp.close();
  console.log('PASS fresh app startup status becomes Ready without loading; About shows versions, web-only credits and licenses');

  // A file opened while the engine is still starting waits under the busy
  // overlay; the .skel button is always shown; tooltips use the help popover.
  const earlyApp = await context.newPage();
  await earlyApp.goto(origin + '/index.html?test-hooks', {waitUntil: 'domcontentloaded'});
  await earlyApp.waitForFunction(() => !!document.getElementById('btn-pick-skel')?.textContent, null, {polling: 100});
  if (!await earlyApp.locator('#btn-pick-skel').isDisabled() || !(await earlyApp.locator('#btn-pick-skel').innerText()).includes('Open an atlas first')) throw new Error('Skeleton button before an atlas');
  const early = await earlyApp.evaluate(async () => {
    const preparing = document.getElementById('status-text').textContent.startsWith('Preparing');
    const {AtlasAPI} = await window.__appModule('atlas-api');
    const c = new OffscreenCanvas(4, 4); c.getContext('2d').fillRect(0, 0, 4, 4);
    const png = new File([await c.convertToBlob({type: 'image/png'})], 'p.png');
    const loading = AtlasAPI.load_from_files([new File(['p.png\nsize: 4,4\na\n bounds: 0,0,4,4\n'], 'early.atlas'), png]);
    await new Promise(resolve => setTimeout(resolve, 50));
    const overlay = document.getElementById('busy-overlay');
    const busy = !overlay.classList.contains('hidden') && document.getElementById('busy-label').textContent;
    const ring = document.getElementById('busy-progress');
    const ringShown = !!ring && !ring.classList.contains('hidden') && /^\d+%$/.test(ring.textContent.trim())
      && document.getElementById('busy-spinner').classList.contains('hidden');
    const loaded = await loading;
    await (await window.__appModule('region-list')).loadRegions();
    (await window.__appModule('modify-mode')).updateMeshCroppingUI();
    const ringAfter = document.getElementById('busy-progress');
    const spinnerBack = !document.getElementById('busy-spinner').classList.contains('hidden') && (!ringAfter || ringAfter.classList.contains('hidden'));
    return {preparing, busy, loaded, ringShown, spinnerBack};
  });
  if (!early.preparing) throw new Error('Engine was ready before the early load; the check proves nothing');
  if (early.busy !== 'Preparing AtlasToolkit engine...') throw new Error('No busy overlay while the engine starts: ' + early.busy);
  if (!early.loaded) throw new Error('Early load failed');
  if (!early.ringShown) throw new Error('Engine start shows no progress ring with a percentage');
  if (!early.spinnerBack) throw new Error('Spinner not restored after the engine wait');
  if (!await earlyApp.locator('#btn-pick-skel').isEnabled() || !(await earlyApp.locator('#btn-pick-skel').innerText()).includes('Add .skel')) throw new Error('Skeleton button without a .skel');
  if (await earlyApp.locator('[title]').count()) throw new Error('Native title tooltips remain');
  // Disabled buttons still show their help (Save Image needs a selection).
  if (!await earlyApp.locator('#btn-save-merged').isDisabled()) throw new Error('Save Image should start disabled');
  await earlyApp.locator('#btn-save-merged').hover();
  await earlyApp.locator('#opt-help-popover').waitFor({state: 'visible', timeout: 5000});
  if (await earlyApp.locator('#opt-help-popover').innerText() !== 'Save the preview image as PNG') throw new Error('Help popover text');
  await earlyApp.mouse.move(0, 0);
  await earlyApp.locator('#opt-help-popover').waitFor({state: 'hidden', timeout: 5000});
  await earlyApp.evaluate(async () => (await window.__appModule('engine-client')).stopEngine());
  await earlyApp.close();
  console.log('PASS early load waits under the busy overlay; skeleton button states; help popover on disabled buttons');

  // Settings regression checks use a fresh real app page and real host errors.
  const settingsPage = await context.newPage();
  await settingsPage.goto(origin + '/index.html?test-hooks', {waitUntil:'domcontentloaded'});
  await settingsPage.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000,polling:500});
  const returnSettingsToView = async () => {
    await waitInPage(settingsPage, async () => !(await window.__appModule('busy-overlay')).isBusy());
    if (await settingsPage.evaluate(() => document.body.classList.contains('mode-modify'))) {
      const pending = await settingsPage.evaluate(() => window.settingsAPI.has_pending_modifications());
      await settingsPage.locator('#mode-extract').click();
      if (pending) {
        await settingsPage.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
        await settingsPage.locator('#btn-modal-confirm').click();
      }
      await waitInPage(settingsPage, async () => document.body.classList.contains('mode-extract') && !(await window.__appModule('busy-overlay')).isBusy());
    }
  };
  const loadSettingsFixture = async (count = 2, pma = false) => {
    await returnSettingsToView();
    return settingsPage.evaluate(async ({count,pma}) => {
    const {AtlasAPI: api} = await window.__appModule('atlas-api');
    window.settingsAPI = api;
    const c = new OffscreenCanvas(64,64); const ctx = c.getContext('2d');
    // Unique opaque pixels prevent one-pixel regions being deduplicated.
    const pixels = ctx.createImageData(64,64);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const offset = (y * 64 + x) * 4;
        pixels.data[offset] = x * 4;
        pixels.data[offset + 1] = y * 4;
        pixels.data[offset + 2] = (x + y) % 256;
        pixels.data[offset + 3] = 255;
      }
    }
    ctx.putImageData(pixels,0,0);
    const png = new File([await c.convertToBlob({type:'image/png'})], 'settings.png');
    const text = 'settings.png\nsize: 64,64\npma: ' + pma + '\n' + Array.from({length:count}, (_,i) => 'r'+i+'\n bounds: '+(i%64)+','+Math.floor(i/64)+',1,1\n').join('');
    if (!await api.load_from_files([new File([text],'settings.atlas'),png])) throw new Error('Settings fixture failed');
    await (await window.__appModule('region-list')).loadRegions();
    (await window.__appModule('modify-mode')).updateMeshCroppingUI();
    }, {count,pma});
  };
  await loadSettingsFixture();
  if (!await settingsPage.locator('#options-row > li:first-child #btn-pick-skel').isVisible()) throw new Error('View picker placement');
  if (!await settingsPage.locator('#chk-mesh-mask').isDisabled() || !await settingsPage.locator('#chk-mesh-hull').isDisabled()) throw new Error('Mesh controls enabled without mesh');
  if (!await settingsPage.locator('#chk-forced-resizing').isEnabled()) throw new Error('Forced resizing disabled');
  await returnSettingsToView();
  await settingsPage.locator('#mode-modify').click();
  await waitForEdit(settingsPage);
  await settingsPage.locator('#btn-pack-chip').click();
  if (!await settingsPage.locator('body > #pack-panel').isVisible()) throw new Error('Settings panel placement');
  if (await settingsPage.locator('#options-row').evaluate(el => el.classList.contains('compact-chips'))) throw new Error('Chips lost their words on a wide row');
  const headings = await settingsPage.locator('#pack-panel .pack-heading').allInnerTexts();
  if (headings.join('|') !== 'Packer|Regions|Spacing|Layout') throw new Error('Settings groups: ' + headings.join('|'));
  const labels = await settingsPage.locator('.pk-item > span:last-child').evaluateAll(nodes => nodes.map(n => n.firstChild.textContent));
  if (labels.join('|') !== 'Auto|Shelf|Rectangles|Polygons') throw new Error('Packer names');
  if (!(await settingsPage.locator('#btn-pack-chip').innerText()).includes('Auto · 2px')) throw new Error('Default chip');
  if (!await settingsPage.locator('[data-packer="auto"]').evaluate(el => el.classList.contains('selected'))) throw new Error('Auto not selected on a fresh profile');
  for (const key of ['polygons']) {
    const row = settingsPage.locator('[data-packer="'+key+'"]');
    if (!await row.isDisabled() || !(await row.innerText()).includes('Needs a .skel file')) throw new Error('Polygon availability');
  }
  if (await settingsPage.locator('#s-alpha').count()) throw new Error('Alpha shown for straight atlas');
  if (!await settingsPage.locator('[data-setting="bleed"]').isChecked() || await settingsPage.locator('[data-setting="bleed"]').isDisabled()) throw new Error('Bleed default');
  if (await settingsPage.locator('#options-group-mesh').isVisible()) throw new Error('Empty mesh divider visible in Edit');
  if (await settingsPage.locator('#options-row > li').evaluateAll(items => items.some(li => getComputedStyle(li).display !== 'none' && ![...li.querySelectorAll('button,label')].some(child => child.getClientRects().length)))) throw new Error('Visible empty options item');
  await settingsPage.evaluate(async () => {
    const {onModPreviewReceived} = await window.__appModule('modify-mode');
    // Select Shelf explicitly so the later Shelf-to-Rectangles pixel check keeps its purpose.
    const unedited = await window.settingsAPI.set_settings({packer:'shelf',keepLayout:false});
    await onModPreviewReceived(unedited);
    const {state} = await window.__appModule('state');
    if (state.hasModImage || !document.getElementById('btn-save-mod').disabled || !document.getElementById('btn-reset-mod').disabled) throw new Error('Unedited settings result enables Save or Reset');
    const sizes = [[120,60],[120,60],[150,190],[130,130],[70,160],[70,160],[170,110],[90,40]];
    for (let i=0; i<sizes.length; i++) {
      const [w,h] = sizes[i]; const c = new OffscreenCanvas(w,h); const ctx = c.getContext('2d');
      ctx.fillStyle = 'rgb('+(20+i*25)+',80,120)'; ctx.fillRect(0,0,w,h);
      const file = new File([await c.convertToBlob({type:'image/png'})],'edit.png');
      const result = i<2 ? await window.settingsAPI.process_mod_image(file,['r'+i]) : await window.settingsAPI.add_region(file,'shape'+i);
      await onModPreviewReceived(result);
    }
    window.settingsPreviewPixels = async () => {
      const img = document.getElementById('preview-img'); await img.decode();
      const c = new OffscreenCanvas(img.naturalWidth,img.naturalHeight); const ctx = c.getContext('2d'); ctx.drawImage(img,0,0);
      return img.naturalWidth+'x'+img.naturalHeight+':'+[...ctx.getImageData(0,0,c.width,c.height).data].join(',');
    };
  });
  const beforePacking = await settingsPage.evaluate(() => window.settingsPreviewPixels());
  // The panel edits a draft: nothing repacks until Save, which also closes it.
  const settingsIdle = () => waitInPage(settingsPage, async () => !(await window.__appModule('busy-overlay')).isBusy());
  const openSettings = async () => {
    if (!await settingsPage.locator('#pack-panel').isVisible()) await settingsPage.locator('#btn-pack-chip').click();
  };
  const saveSettings = async () => {
    await settingsPage.waitForFunction(() => !document.getElementById('pack-save').disabled, null, {polling:500});
    await settingsPage.locator('#pack-save').click();
    await settingsPage.locator('#pack-panel').waitFor({state:'hidden'});
    await settingsIdle();
  };
  const choosePacker = async (key, label) => {
    await openSettings();
    await settingsPage.locator('[data-packer="'+key+'"]').click();
    await saveSettings();
    await settingsPage.waitForFunction(text => document.getElementById('btn-pack-chip').textContent.includes(text), label, {polling:500});
  };
  await settingsPage.locator('[data-packer="rectangles"]').click();
  await settingsPage.waitForFunction(() => !document.getElementById('pack-save').disabled, null, {polling:500});
  if (!await settingsPage.locator('#pack-panel').isVisible()) throw new Error('Choosing a packer closed the panel');
  if (!(await settingsPage.locator('#btn-pack-chip').innerText()).includes('Shelf ·')) throw new Error('Draft packer applied before Save');
  if (!await settingsPage.locator('.pack-dirty').isVisible()) throw new Error('Unsaved note missing');
  await saveSettings();
  await settingsPage.waitForFunction(() => document.getElementById('btn-pack-chip').textContent.includes('Rectangles ·'), null, {polling:500});
  // Wait for the returned EditResult to reach the displayed image, then
  // compare decoded pixels/dimensions rather than minted blob URLs.
  await waitInPage(settingsPage, async before => (await window.settingsPreviewPixels()) !== before, 60000, beforePacking);
  await openSettings();
  await settingsPage.locator('#p-num').fill('');
  await settingsPage.keyboard.type('1');
  await settingsPage.waitForFunction(() => !document.getElementById('pack-save').disabled, null, {polling:500});
  await settingsPage.keyboard.type('5');
  await settingsPage.waitForTimeout(600);
  if (await settingsPage.locator('#modal-overlay:not(.hidden)').isVisible()) throw new Error('Typing padding opened a modal');
  if (!await settingsPage.locator('#p-num').evaluate(el => document.activeElement === el && el.value === '15')) throw new Error('Padding typing lost focus or digits');
  if (!(await settingsPage.locator('#btn-pack-chip').innerText()).includes('2px')) throw new Error('Draft padding applied before Save');
  // Keep the typed 15px value for the persistence check after reload.
  await saveSettings();
  await settingsPage.waitForFunction(() => document.getElementById('btn-pack-chip').textContent.includes('15px'), null, {polling:500});
  await openSettings();
  // Sharing and layout are independent of the packer, including in the draft.
  for (const packer of ['shelf', 'rectangles', 'auto']) {
    await settingsPage.locator('[data-packer="'+packer+'"]').click();
    await settingsPage.waitForFunction(key => document.querySelector('[data-packer="'+key+'"]').classList.contains('selected'), packer, {polling:500});
    for (const key of ['shareCompositeImage', 'keepLayout']) {
      if (!await settingsPage.locator('[data-setting="'+key+'"]').isEnabled()) throw new Error('Packer locked ' + key);
    }
  }
  // Every info button opens the info modal on its own topic, with figures.
  for (const [key, text] of [['meshAware', 'mesh outline'], ['shareCompositeImage', 'every region uses the whole image'], ['bleed', 'alpha stays 0'], ['padding', 'Empty pixels kept between images'], ['keepLayout', 'Keep existing region positions when possible']]) {
    await settingsPage.locator('[data-info="'+key+'"]').click();
    await settingsPage.locator('#packer-info-overlay').waitFor({state:'visible'});
    if (!(await settingsPage.locator('#packer-info').innerText()).includes(text)) throw new Error('Info modal text ' + key);
    if (await settingsPage.locator('#packer-info .info-figs svg').count() < 1) throw new Error('Info modal figure ' + key);
    await settingsPage.keyboard.press('Escape');
    await settingsPage.locator('#packer-info-overlay').waitFor({state:'hidden'});
    if (!await settingsPage.locator('#pack-panel').isVisible()) throw new Error('Closing an info modal closed the panel');
  }
  await settingsPage.locator('#btn-packer-info').click();
  await settingsPage.locator('#packer-info-overlay').waitFor({state:'visible'});
  if (await settingsPage.locator('.pi-card').count() !== 3) throw new Error('Packer info cards');
  await settingsPage.keyboard.press('Escape');
  await settingsPage.locator('#packer-info-overlay').waitFor({state:'hidden'});
  if (!await settingsPage.locator('#pack-panel').isVisible()) throw new Error('Closing packer info closed the panel');
  // Cancel drops the draft.
  await settingsPage.locator('#pack-cancel').click();
  await settingsPage.locator('#pack-panel').waitFor({state:'hidden'});
  if (!(await settingsPage.locator('#btn-pack-chip').innerText()).includes('Rectangles · 15px')) throw new Error('Cancel applied the draft');
  await openSettings();
  if (!await settingsPage.locator('[data-packer="rectangles"]').evaluate(el => el.classList.contains('selected'))) throw new Error('Cancelled draft survived reopening');
  // Unsaved changes hold the panel open: outside clicks and Escape do not
  // close it (and the outside click does not go through); only Cancel / Save.
  await settingsPage.locator('label:has([data-setting="bleed"])').click();
  await settingsPage.waitForFunction(() => !document.getElementById('pack-save').disabled, null, {polling:500});
  const selectedBefore = await settingsPage.locator('.region-item.selected').count();
  const target = settingsPage.locator('.region-item:not(.selected)').first();
  await target.click({force: true});
  await settingsPage.waitForTimeout(300);
  if (!await settingsPage.locator('#pack-panel').isVisible()) throw new Error('Outside click closed a dirty panel');
  if (await settingsPage.locator('.region-item.selected').count() !== selectedBefore) throw new Error('Outside click went through while held open');
  if (!await settingsPage.locator('#pack-panel').evaluate(el => el.classList.contains('pack-attention'))) throw new Error('No attention cue on a held close');
  // Hover still reaches the page underneath: a tooltip outside the panel shows.
  await settingsPage.locator('#btn-add-region').hover();
  await settingsPage.locator('#opt-help-popover').waitFor({state:'visible', timeout:5000});
  if (await settingsPage.locator('#opt-help-popover').innerText() !== 'Add new region') throw new Error('Hover blocked while held open');
  await settingsPage.mouse.move(0, 0);
  await settingsPage.keyboard.press('Escape');
  await settingsPage.waitForTimeout(300);
  if (!await settingsPage.locator('#pack-panel').isVisible() || await settingsPage.locator('#pack-save').isDisabled()) throw new Error('Escape closed a dirty panel');
  await settingsPage.locator('#pack-cancel').click();
  await settingsPage.locator('#pack-panel').waitFor({state:'hidden'});
  if (!await settingsPage.locator('[data-setting="bleed"]').isChecked()) throw new Error('Cancel kept the draft');
  // The flash must not replay when the panel opens again.
  await openSettings();
  if (await settingsPage.locator('#pack-panel').evaluate(el => el.classList.contains('pack-attention') || el.getAnimations().length > 0)) throw new Error('Attention flash replays on open');
  await settingsPage.locator('#pack-cancel').click();
  await settingsPage.locator('#pack-panel').waitFor({state:'hidden'});
  // A clean panel still closes on an outside click.
  await openSettings();
  await settingsPage.locator('#sidebar-head').click();
  await settingsPage.locator('#pack-panel').waitFor({state:'hidden'});
  // Pack both once (the draft above was cancelled), so the next two are cached.
  await choosePacker('auto', 'Auto ·');
  await choosePacker('rectangles', 'Rectangles ·');
  // Cached packs answer without the busy overlay; an uncached one shows it.
  await settingsPage.evaluate(() => {
    const overlay = document.getElementById('busy-overlay');
    window.busyShown = 0;
    new MutationObserver(() => { if (getComputedStyle(overlay).display !== 'none') window.busyShown++; })
      .observe(overlay, {attributes:true});
  });
  for (const [key, label] of [['auto','Auto ·'],['rectangles','Rectangles ·']]) await choosePacker(key, label);
  if (await settingsPage.evaluate(() => window.busyShown) !== 0) throw new Error('Busy overlay shown for a cached pack');
  await choosePacker('shelf', 'Shelf ·');
  if (await settingsPage.evaluate(() => window.busyShown) === 0) throw new Error('Busy overlay not seen for an uncached pack (observer control)');
  await choosePacker('rectangles', 'Rectangles ·');
  await settingsPage.reload({waitUntil:'domcontentloaded'});
  await settingsPage.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000,polling:500});
  await loadSettingsFixture();
  await settingsPage.locator('#mode-modify').click();
  await waitForEdit(settingsPage);
  await settingsPage.waitForFunction(() => document.querySelector('#btn-pack-chip .chip-value')?.textContent === 'Rectangles · 15px', null, {polling:500});
  await settingsPage.locator('#btn-pack-chip').click();
  await settingsPage.locator('#btn-pad-reset').click();
  await settingsPage.waitForFunction(() => document.getElementById('p-num').value === '2', null, {polling:500});
  await settingsPage.setViewportSize({width:360,height:640});
  const bounds = await settingsPage.locator('#pack-panel').boundingBox();
  if (bounds.x < 0 || bounds.x + bounds.width > 360) throw new Error('Settings overflows narrow screen');
  if (!await settingsPage.locator('#options-row').evaluate(el => el.classList.contains('compact-chips'))) throw new Error('Chips keep their words on a narrow row');
  if (await settingsPage.locator('#btn-pack-chip .chip-label').isVisible()) throw new Error('Settings word shown on a narrow row');
  if (!await settingsPage.locator('#btn-pack-chip .chip-sep').isVisible()) throw new Error('Chip divider hidden on a narrow row');
  // Phone: a full modal with the same unsaved note.
  if (!await settingsPage.locator('#pack-panel').evaluate(el => el.classList.contains('is-touch-modal'))) throw new Error('Narrow settings is not a modal');
  if (!await settingsPage.locator('.pack-dirty').isVisible()) throw new Error('Unsaved note missing in the phone modal');
  await settingsPage.locator('#btn-packer-info').click();
  await settingsPage.locator('#packer-info-overlay').waitFor({state:'visible'});
  const infoTop = await settingsPage.evaluate(() => [document.getElementById('packer-info-overlay').scrollTop, document.getElementById('packer-info-title').getBoundingClientRect().top]);
  if (infoTop[0] !== 0 || infoTop[1] < 0 || infoTop[1] > 640) throw new Error('Packer info did not open at its top: ' + infoTop);
  if (await settingsPage.locator('#packer-info').evaluate(el => getComputedStyle(el).overflowY) === 'auto') throw new Error('Packer info scrolls inside itself');
  await settingsPage.keyboard.press('Escape');
  await settingsPage.locator('#packer-info-overlay').waitFor({state:'hidden'});
  await settingsPage.locator('#pack-cancel').click();
  await settingsPage.locator('#btn-pack-chip').click();
  const openedNarrow = await settingsPage.locator('#pack-panel').boundingBox();
  if (openedNarrow.x < 0 || openedNarrow.x + openedNarrow.width > 360) throw new Error('Settings opened narrow overflows');
  await settingsPage.setViewportSize({width:1280,height:800});
  await settingsPage.waitForFunction(() => !document.getElementById('pack-panel').classList.contains('is-touch-modal'), null, {polling:500});
  const reopenedWide = await settingsPage.locator('#pack-panel').boundingBox();
  if (reopenedWide.x < 0 || reopenedWide.x + reopenedWide.width > 1280) throw new Error('Settings overflows after returning wide');
  await settingsPage.evaluate(async () => {
    await window.settingsAPI.set_pref('packer','polygons_in_place');
    await window.settingsAPI.set_pref('packKeepLayout',false);
  });
  await settingsPage.reload({waitUntil:'domcontentloaded'});
  await settingsPage.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000,polling:500});
  await settingsPage.evaluate(() => { window.settingsToasts=[]; const original=window.showToast; window.showToast=(...args) => { window.settingsToasts.push(args); return original(...args); }; });
  await loadSettingsFixture();
  // An old in-place preference migrates before the host sees it. No .skel: Polygons falls back.
  await settingsPage.locator('#mode-modify').click();
  await waitForEdit(settingsPage);
  if (!(await settingsPage.locator('#btn-pack-chip').innerText()).includes('Rectangles ·')) throw new Error('Migrated polygons fallback chip');
  if (await settingsPage.locator('#modal-overlay:not(.hidden)').isVisible()) throw new Error('Migrated preference opened an error dialog');
  await settingsPage.evaluate(async () => {
    const settings = window.settingsAPI.get_settings();
    if (settings.fallbackFrom !== 'polygons' || settings.requested.packer !== 'polygons' || !settings.requested.keepLayout) throw new Error('In-place preference migration');
    if (await window.settingsAPI.get_pref('packer') !== 'polygons' || await window.settingsAPI.get_pref('packKeepLayout') !== true) throw new Error('Migration not persisted');
  });
  await returnSettingsToView();
  await settingsPage.evaluate(async () => {
    // Empty updates publish settings through the app's own renderer.
    await window.settingsAPI.set_settings({});
    await window.settingsAPI.set_settings({});
    if (window.settingsToasts.filter(([text]) => text === 'Polygons need a .skel file; using Rectangles.').length !== 1) throw new Error('Fallback toast count');
  });
  await loadSettingsFixture();
  if (await settingsPage.evaluate(() => window.settingsToasts.filter(([text]) => text === 'Polygons need a .skel file; using Rectangles.').length) !== 2) throw new Error('Second atlas fallback toast missing');
  await settingsPage.evaluate(() => window.settingsAPI.set_settings({packer:'shelf',padding:2,keepLayout:false}));
  await loadSettingsFixture(1600, true);
  await settingsPage.locator('#mode-modify').click();
  await waitForEdit(settingsPage);
  await settingsPage.evaluate(async () => {
    const {onModPreviewReceived} = await window.__appModule('modify-mode');
    const recordPackedSize = async result => {
      if (result?.state && result.image) {
        const bitmap = await createImageBitmap(await (await fetch(result.image)).blob());
        window.lastSettingsPackedPageSize = bitmap.width + 'x' + bitmap.height;
        bitmap.close();
      }
      return result;
    };
    await onModPreviewReceived(await recordPackedSize(await window.settingsAPI.remove_regions(['r0'])));
    const originalSetSettings = window.settingsAPI.set_settings;
    window.restoreSettingsSizeProbe = () => { window.settingsAPI.set_settings = originalSetSettings; };
    window.settingsAPI.set_settings = async partial => recordPackedSize(await originalSetSettings.call(window.settingsAPI, partial));
    // With 1599 remaining 1px regions and 256px gaps, at most 39 fit
    // per axis under 10000px (39 * 1 + 38 * 256 = 9767).
    // 1599 > 39 * 39, so even the limit-width Shelf retry cannot fit.
    if (!window.settingsAPI.has_pending_modifications()) throw new Error('Failure fixture needs a real edit');
  });
  await settingsPage.locator('#btn-pack-chip').click();
  if (!await settingsPage.locator('#s-alpha').isVisible()) throw new Error('PMA alpha hidden');
  if (!await settingsPage.locator('[data-setting="bleed"]').isDisabled()) throw new Error('Bleed not locked for a pma atlas');
  await settingsPage.locator('#p-num').fill('256');
  await settingsPage.waitForFunction(() => !document.getElementById('pack-save').disabled, null, {polling:500});
  await settingsPage.locator('#pack-save').click();
  try {
    await settingsPage.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible',timeout:30000});
  } catch (error) {
    const size = await settingsPage.evaluate(() => window.lastSettingsPackedPageSize || 'no EditResult returned');
    throw new Error('Setting failure dialog did not appear within 30s; last EditResult packed page size: ' + size + '; ' + error.message);
  } finally {
    await settingsPage.evaluate(() => window.restoreSettingsSizeProbe());
  }
  if (await settingsPage.locator('#modal-title').innerText() !== 'Cannot apply setting') throw new Error('Setting failure title');
  // A failed Save keeps the panel and its draft, so the value can be fixed.
  if (await settingsPage.locator('#p-num').inputValue() !== '256' || !await settingsPage.locator('#pack-panel').isVisible()) throw new Error('Failed Save lost the draft');
  if (!(await settingsPage.locator('#btn-pack-chip').innerText()).includes('2px')) throw new Error('Failed setting applied');
  if (await settingsPage.evaluate(() => window.settingsAPI.get_pref('packPadding',2)) !== 2) throw new Error('Failed setting persisted');
  await settingsPage.locator('#btn-modal-confirm').click();
  await settingsPage.close();
  console.log('PASS settings controls, locks, picker placement, preview, reload prefs, reset, narrow modal, fallback toast, alpha visibility, real failure rollback');
  // Task 12 uses the committed binary fixture, with a matching region name.
  const pendingPage = await context.newPage();
  await pendingPage.goto(origin + '/index.html?test-hooks', {waitUntil:'domcontentloaded'});
  await pendingPage.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000,polling:500});
  const skeletonBytes = [...fs.readFileSync(path.join(HERE, '../fixtures/synthetic-skeleton-42.skel'))];
  const loadPendingFixture = async multi => {
    await pendingPage.evaluate(async multi => {
      const {AtlasAPI: api} = await window.__appModule('atlas-api');
      window.pendingAPI = api;
      await api.set_pref('packer', 'shelf');
      const c = new OffscreenCanvas(32,32); const ctx = c.getContext('2d');
      ctx.fillStyle = '#40a060'; ctx.fillRect(0,0,32,32);
      const blob = await c.convertToBlob({type:'image/png'});
      window.pendingPNG = [...new Uint8Array(await blob.arrayBuffer())];
      const text = 'p.png\nsize: 32,32\nmesh_a\n bounds: 0,0,8,8\n' + (multi ? '\nq.png\nsize: 32,32\nb\n bounds: 0,0,4,4\n' : '');
      const files = [new File([text], 'pending.atlas'), new File([blob], 'p.png')];
      if (multi) files.push(new File([blob], 'q.png'));
      if (!await api.load_from_files(files)) throw new Error('Pending fixture load failed');
      await (await window.__appModule('region-list')).loadRegions();
      (await window.__appModule('modify-mode')).updateMeshCroppingUI();
    }, multi);
  };
  const returnPendingToView = async () => {
    const pending = await pendingPage.evaluate(() => window.pendingAPI.has_pending_modifications());
    await pendingPage.locator('#mode-extract').click();
    if (pending) {
      await pendingPage.locator('#modal-overlay:not(.hidden)').waitFor({state:'visible'});
      await pendingPage.locator('#btn-modal-confirm').click();
    }
    await pendingPage.waitForFunction(() => document.body.classList.contains('mode-extract'), null, {polling:500});
  };
  await loadPendingFixture(true);
  await pendingPage.locator('#mode-modify').click();
  await waitForEdit(pendingPage);
  const pendingPNG = Buffer.from(await pendingPage.evaluate(() => window.pendingPNG));
  const addThroughDialog = async (name, pageName) => {
    await pendingPage.locator('#btn-add-region').click();
    if (!await pendingPage.locator('#add-page-select').isVisible()) throw new Error('Multi-page Add selector hidden');
    const options = await pendingPage.locator('#add-page-select option').evaluateAll(nodes => nodes.map(n => [n.textContent,n.value]));
    if (JSON.stringify(options) !== JSON.stringify([['Auto (least used)',''],['p.png','p.png'],['q.png','q.png']])) throw new Error('Add page options/order');
    if (await pendingPage.locator('#add-page-select').inputValue() !== '') throw new Error('Add should default to Auto');
    if (pageName) await pendingPage.locator('#add-page-select').selectOption(pageName);
    await pendingPage.locator('#add-file-input').setInputFiles({name:'new.png',mimeType:'image/png',buffer:pendingPNG});
    await pendingPage.locator('#add-name-input').fill(name);
    await pendingPage.waitForFunction(() => !document.getElementById('add-confirm-btn').disabled, null, {polling:500});
    await pendingPage.locator('#add-confirm-btn').click();
    await pendingPage.waitForFunction(name => !!document.querySelector('.region-item[data-label="'+name+'"]'), name, {polling:500});
    await waitForEdit(pendingPage);
    const assigned = await pendingPage.evaluate(name => {
      const api = window.pendingAPI;
      return api.get_region_page_name(api.get_region_names().find(r => r.label === name).key);
    }, name);
    if (assigned !== (pageName || 'q.png')) throw new Error('Added region assigned to wrong page');
  };
  await addThroughDialog('auto_added', null);
  await addThroughDialog('chosen_added', 'q.png');
  const modifyThroughUI = async (names, size) => {
    const replacementPNG = Buffer.from(await pendingPage.evaluate(async size => {
      const c = new OffscreenCanvas(size,size); const ctx = c.getContext('2d');
      ctx.fillStyle = '#b04080'; ctx.fillRect(0,0,size,size);
      return [...new Uint8Array(await (await c.convertToBlob({type:'image/png'})).arrayBuffer())];
    }, size));
    await pendingPage.locator('.region-item[data-label="'+names[0]+'"]').click();
    for (const name of names.slice(1)) await pendingPage.locator('.region-item[data-label="'+name+'"]').click({modifiers:['Control']});
    const chooserPromise = pendingPage.waitForEvent('filechooser');
    await pendingPage.locator('#btn-modify-sel').click();
    await (await chooserPromise).setFiles({name:'replacement.png',mimeType:'image/png',buffer:replacementPNG});
    await pendingPage.waitForFunction(({names,size}) => {
      const bounds = window.pendingBounds;
      return names.every(name => bounds()?.[name]?.[2] === size && bounds()?.[name]?.[3] === size);
    }, {names,size}, {polling:500});
    await waitForEdit(pendingPage);
  };
  await pendingPage.evaluate(async () => {
    const {state} = await window.__appModule('state');
    window.pendingBounds = () => state.modifyRegionBounds;
  });
  await modifyThroughUI(['auto_added'], 16);
  await modifyThroughUI(['auto_added','chosen_added'], 24);
  await returnPendingToView();
  await loadPendingFixture(false);
  // Apply a late skeleton in View: no sibling skeleton was loaded with the atlas.
  await pendingPage.evaluate(async bytes => {
    const api = window.pendingAPI;
    if (!await api.apply_skel_file(new File([new Uint8Array(bytes)], 'synthetic.skel'))) throw new Error('Late skeleton rejected');
    (await window.__appModule('modify-mode')).updateMeshCroppingUI();
  }, skeletonBytes);
  if (!await pendingPage.locator('#chk-mesh-hull').isEnabled()) throw new Error('Late skeleton did not enable silhouettes');
  // The Mask menu needs a preview and mesh data; its PNG has the preview's size.
  if (!await pendingPage.locator('#btn-mask').isDisabled()) throw new Error('Mask menu enabled without a selection');
  await pendingPage.locator('.region-item[data-label="mesh_a"]').click();
  await pendingPage.locator('#btn-mask:not([disabled])').waitFor({timeout: 10000});
  await pendingPage.evaluate(() => { window.showSaveFilePicker = undefined; });
  const maskDownload = pendingPage.waitForEvent('download');
  await pendingPage.locator('#btn-mask').click();
  await pendingPage.locator('#btn-export-mask').click(); // fails if the app bar clips the menu
  if (await pendingPage.locator('#mask-menu').isVisible()) throw new Error('Mask menu stayed open after a choice');
  const maskFile = await maskDownload;
  if (maskFile.suggestedFilename() !== 'mesh_a_mask.png') throw new Error('Mask filename ' + maskFile.suggestedFilename());
  const mask = await pendingPage.evaluate(async bytes => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], {type: 'image/png'}));
    const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const px = ctx.getImageData(0, 0, image.width, image.height).data;
    const alphas = [...px].filter((_, i) => i % 4 === 3);
    return {width: image.width, height: image.height, inside: alphas.filter(a => a === 255).length, partial: alphas.filter(a => a !== 0 && a !== 255).length};
  }, [...fs.readFileSync(await maskFile.path())]);
  await pendingPage.evaluate(() => {
    navigator.clipboard.write = async items => { window.__copiedMask = [...new Uint8Array(await (await items[0].getType('image/png')).arrayBuffer())]; };
  });
  await pendingPage.locator('#btn-mask').click();
  await pendingPage.locator('#btn-copy-mask').click();
  await pendingPage.waitForFunction(() => window.__copiedMask, null, {polling: 500, timeout: 10000});
  if ((await pendingPage.evaluate(() => window.__copiedMask)).join() !== [...fs.readFileSync(await maskFile.path())].join()) throw new Error('Copy Mask differs from Export Mask');
  await pendingPage.locator('#btn-mask').click();
  await pendingPage.keyboard.press('Escape');
  if (await pendingPage.locator('#mask-menu').isVisible()) throw new Error('Escape left the Mask menu open');
  // The right-click menu has the same two, and stays on screen in the corner.
  await pendingPage.evaluate(() => { window.__copiedMask = null; });
  const previewBox = await pendingPage.locator('#preview-container').boundingBox();
  await pendingPage.mouse.click(previewBox.x + previewBox.width - 12, previewBox.y + previewBox.height - 12, {button: 'right'});
  const menuBox = await pendingPage.locator('#context-menu').boundingBox();
  const view = await pendingPage.evaluate(() => [innerWidth, innerHeight]);
  if (menuBox.x + menuBox.width > view[0] || menuBox.y + menuBox.height > view[1]) throw new Error('Right-click menu off screen');
  await pendingPage.locator('#context-menu .mask-item', {hasText: 'Copy Mask'}).click();
  await pendingPage.waitForFunction(() => window.__copiedMask, null, {polling: 500, timeout: 10000});
  if (await pendingPage.locator('#context-menu').isVisible()) throw new Error('Right-click menu stayed open after a choice');
  await pendingPage.evaluate(() => { document.getElementById('btn-mask').disabled = true; });
  await pendingPage.locator('#preview-container').click({button: 'right'});
  if (await pendingPage.locator('#context-menu .mask-item:disabled').count() !== 2) throw new Error('Right-click mask items enabled without a mask');
  await pendingPage.keyboard.press('Escape');
  await pendingPage.evaluate(() => { document.getElementById('btn-mask').disabled = false; });
  if (mask.width !== 8 || mask.height !== 8 || !mask.inside || mask.partial) throw new Error('Mask pixels ' + JSON.stringify(mask));
  await pendingPage.locator('#mode-modify').click();
  await waitForEdit(pendingPage);
  await pendingPage.locator('#btn-add-region').click();
  if (await pendingPage.locator('#add-page-select').isVisible()) throw new Error('Single-page Add selector visible');
  await pendingPage.locator('#add-cancel-btn').click();
  await pendingPage.locator('#btn-pack-chip').click();
  for (const packer of ['polygons']) if (!await pendingPage.locator('[data-packer="'+packer+'"]').isEnabled()) throw new Error('Polygon row disabled with mesh');
  // With a usable skeleton, every packer is selectable and leaves sharing/layout unlocked.
  for (const packer of ['auto', 'shelf', 'rectangles', 'polygons']) {
    await pendingPage.locator('[data-packer="'+packer+'"]').click();
    await pendingPage.waitForFunction(key => document.querySelector('[data-packer="'+key+'"]').classList.contains('selected'), packer, {polling:500});
    for (const key of ['shareCompositeImage', 'keepLayout']) {
      if (!await pendingPage.locator('[data-setting="'+key+'"]').isEnabled()) throw new Error('Packer locked ' + key + ' with mesh');
    }
  }
  await pendingPage.locator('[data-packer="polygons"]').click();
  await pendingPage.waitForFunction(() => document.querySelector('[data-setting="meshAware"]')?.disabled && document.querySelector('[data-setting="meshAware"]')?.checked, null, {polling:500});
  await pendingPage.evaluate(() => {
    window.panelUnderBusy = false;
    const busy = document.getElementById('busy-overlay');
    new MutationObserver(() => {
      if (!busy.classList.contains('hidden') && !document.getElementById('pack-panel').classList.contains('hidden')) window.panelUnderBusy = true;
    }).observe(busy, {attributes: true, attributeFilter: ['class']});
  });
  await pendingPage.locator('#pack-save').click();
  await pendingPage.locator('#pack-panel').waitFor({state:'hidden'});
  await waitForEdit(pendingPage);
  if (await pendingPage.evaluate(() => window.panelUnderBusy)) throw new Error('Settings panel stayed open behind the busy overlay');
  await returnPendingToView();
  await loadPendingFixture(false);
  await pendingPage.locator('#mode-modify').click();
  await waitForEdit(pendingPage);
  await pendingPage.evaluate(async () => {
    const {onModPreviewReceived} = await window.__appModule('modify-mode');
    await onModPreviewReceived(await window.pendingAPI.process_mod_image(new File([new Uint8Array(window.pendingPNG)], 'edit.png'), ['mesh_a']));
    window.beforeSkeletonPreview = document.getElementById('preview-img').src;
  });
  await pendingPage.evaluate(async bytes => {
    if (!await window.pendingAPI.apply_skel_file(new File([new Uint8Array(bytes)], 'during-edit.skel'))) throw new Error('Edit skeleton rejected');
    (await window.__appModule('modify-mode')).updateMeshCroppingUI();
    if (!window.pendingAPI.has_pending_modifications()) throw new Error('Edit skeleton discarded pending edits');
  }, skeletonBytes);
  await pendingPage.waitForFunction(() => document.getElementById('preview-img').src !== window.beforeSkeletonPreview, null, {polling:500});
  await pendingPage.locator('#preview-img').evaluate(async img => { await img.decode(); if (!img.naturalWidth || !img.naturalHeight) throw new Error('Edit skeleton preview empty'); });
  if (!await pendingPage.locator('#chk-mesh-hull').isEnabled()) throw new Error('Edit skeleton mesh state unavailable');
  await pendingPage.close();
  console.log('PASS pending Add/Modify UI, Auto/chosen page, single-page selector hidden, late skeleton, Mask menu (export, copy), polygon locks, skeleton during Edit rebuild');


  // Portrait phone: the split opens fitted to the start card (no remembered
  // split), and opening an atlas leaves the splitter where it is.
  const cardPage = await context.newPage();
  await cardPage.setViewportSize({width: 400, height: 860});
  await cardPage.addInitScript(() => { try { localStorage.setItem('atlastoolkit-py.layout.portrait.previewHeight', '60'); } catch (_) {} });
  await cardPage.goto(origin + '/index.html?test-hooks', {waitUntil: 'domcontentloaded'});
  await cardPage.locator('#start-card').waitFor({state: 'visible'});
  const cardFit = await cardPage.evaluate(() => {
    const el = document.getElementById('start-card');
    const card = el.getBoundingClientRect();
    const preview = document.getElementById('preview-container').getBoundingClientRect();
    return {top: card.top - preview.top, bottom: preview.bottom - card.bottom, full: el.scrollHeight <= el.clientHeight + 1,
      panel: document.getElementById('right-panel').getBoundingClientRect().height};
  });
  if (!cardFit.full || Math.abs(cardFit.top - 12) > 3 || Math.abs(cardFit.bottom - 12) > 3) throw new Error('start card not fitted in portrait: ' + JSON.stringify(cardFit));
  await cardPage.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout: 120000, polling: 500});
  await cardPage.evaluate(async () => {
    const c = new OffscreenCanvas(12, 12); const ctx = c.getContext('2d');
    ctx.fillStyle = '#d02030'; ctx.fillRect(0, 0, 12, 12);
    const png = await c.convertToBlob({type: 'image/png'});
    const {AtlasAPI} = await window.__appModule('atlas-api');
    if (!await AtlasAPI.load_from_files([new File(['p.png\nsize: 12,12\na\n bounds: 0,0,10,2\n'], 'card.atlas'), new File([png], 'p.png', {type: 'image/png'})])) throw new Error('load failed');
    (await window.__appModule('modify-mode')).updateMeshCroppingUI();
  });
  await cardPage.locator('#start-card').waitFor({state: 'hidden'});
  const panelAfter = await cardPage.evaluate(() => document.getElementById('right-panel').getBoundingClientRect().height);
  if (Math.abs(panelAfter - cardFit.panel) > 1) throw new Error(`splitter moved after opening an atlas: ${cardFit.panel} -> ${panelAfter}`);
  await cardPage.close();
  console.log('PASS portrait split opens fitted to the start card and stays put after an atlas opens');

  const keys = await app.evaluate(() => Object.keys(localStorage));
  if (!keys.length || keys.some(key => !key.startsWith('atlastoolkit-py.'))) {
    throw new Error('App preferences escaped the Python storage namespace');
  }
  console.log('PASS app localStorage keys use the Python namespace');

  const offlineContext = await browser.newContext({serviceWorkers: 'allow'});
  offlineContext.on('request', request => {
    const url = new URL(request.url());
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      if (url.origin !== origin) external.push(request.url());
    }
  });
  await offlineContext.route('**/*', localOnly);
  await offlineContext.addInitScript(installAppModuleHelper);
  const offlinePage = await offlineContext.newPage();
  try {
    await offlinePage.goto(origin + '/index.html?test-hooks');
    await offlinePage.evaluate(async () => { await navigator.serviceWorker.ready; });
    if (!await offlinePage.evaluate(() => !!navigator.serviceWorker.controller)) {
      await offlinePage.reload();
    }
    await offlinePage.waitForFunction(() => !!navigator.serviceWorker.controller, null, {timeout:120000, polling:500});
    await offlineContext.setOffline(true);
    await offlinePage.reload();
    await offlinePage.waitForFunction(() => document.getElementById('status-text').textContent === 'Ready', null, {timeout:120000, polling:500});
    await offlinePage.evaluate(async () => {
      const {AtlasAPI} = await window.__appModule('atlas-api');
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 12;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#d02030'; ctx.fillRect(0, 0, 12, 12);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      const atlas = 'p.png\nsize: 12,12\npma: false\na\n bounds: 0,0,10,2\n';
      if (!await AtlasAPI.load_from_files([new File([atlas], 'synthetic.atlas'), new File([blob], 'p.png', {type:'image/png'})])) {
        throw new Error('Offline synthetic atlas load failed');
      }
      await (await window.__appModule('region-list')).loadRegions();
    });
    await offlinePage.locator('.region-item').first().click();
    await offlinePage.waitForFunction(() => {
      const img = document.getElementById('preview-img');
      return img.complete && img.naturalWidth === 10 && img.naturalHeight === 2;
    }, null, {timeout:60000, polling:500});
    if (!await offlinePage.evaluate(() => {
      const img = document.getElementById('preview-img');
      const canvas = document.createElement('canvas'); canvas.width = 10; canvas.height = 2;
      const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
      return [...ctx.getImageData(0, 0, 10, 2).data].some((v, i) => i % 4 === 3 && v > 0);
    })) throw new Error('Offline preview is blank');
    const offlineKeys = await offlinePage.evaluate(() => Object.keys(localStorage));
    if (offlineKeys.some(key => !key.startsWith('atlastoolkit-py.'))) throw new Error('Offline storage namespace mismatch');
    console.log('PASS controlled offline reload starts engine and renders synthetic atlas');
  } finally {
    await offlineContext.setOffline(false);
    await offlineContext.close();
  }

  if (external.length) throw new Error(`Non-local requests recorded: ${external.length}`);
  console.log('PASS no request leaves the local server');
} catch (error) {
  console.error('FAIL', error.message);
  process.exitCode = 1;
} finally {
  if (external.length) {
    console.error(`FAIL ${external.length} non-local request(s) recorded`);
    process.exitCode = 1;
  }
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
