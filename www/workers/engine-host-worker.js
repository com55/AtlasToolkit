// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
import { loadPyodide } from '../pyodide/pyodide.mjs';
import { makeTransferCaller } from './engine-transfer.js';

let callHost;

async function fetchLocal(url) {
  const response = await fetch(new URL(url, import.meta.url));
  if (!response.ok) throw new Error(`Engine resource fetch failed: ${response.status}`);
  return response;
}

/** Every wheel of the engine, numpy and pillow included. */
async function fetchWheels() {
  const manifest = await (await fetchLocal('../wheels/manifest.json')).json();
  return Promise.all(Object.values(manifest).map(
    async name => (await fetchLocal(`../wheels/${name}`)).arrayBuffer()));
}

async function start() {
  try {
    self.postMessage({ type: 'status', message: 'Loading Python runtime', progress: 0 });
    const [pyodide, wheels] = await Promise.all([
      loadPyodide({ indexURL: new URL('../pyodide/', import.meta.url).href }),
      fetchWheels(),
    ]);
    self.postMessage({ type: 'status', message: 'Loading engine wheels', progress: 0.6 });
    // Not loadPackage(): the build precompiles the wheels, so they no longer
    // match the lock file's hashes, and it would load every native module of
    // numpy and pillow up front, not just the few the engine imports.
    for (const wheel of wheels) pyodide.unpackArchive(wheel, 'wheel');
    self.postMessage({ type: 'status', message: 'Starting application host', progress: 0.75 });
    pyodide.runPython(`
from atlas_toolkit_app.host import AppHost, wire
_host = AppHost()
def _call_host(method, args_json, buffers):
    return wire.call(_host, method, args_json, buffers)
`);
    callHost = makeTransferCaller(pyodide, '_call_host');
    self.postMessage({ type: 'status', message: 'Starting application host', progress: 1 });
    self.postMessage({ type: 'ready' });
  } catch (error) {
    self.postMessage({ type: 'init-failed', error: String(error) });
  }
}

self.onmessage = ({ data }) => {
  const { id, method, argsJson, buffers } = data;
  try {
    const { json, buffers: copies } = callHost(method, argsJson, buffers);
    self.postMessage({ id, json, buffers: copies }, copies);
  } catch (error) {
    self.postMessage({ id, fatal: true, error: String(error) });
  }
};

start();
