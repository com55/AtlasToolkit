// SPDX-FileCopyrightText: 2026 com55
// SPDX-License-Identifier: Apache-2.0
/**
 * Compile the Python sources inside zip archives (stdlib zip, wheels) to
 * bytecode, so the browser does not compile them on every engine start.
 *
 *   node scripts/precompile_python.mjs <pyodide dir> <out dir> <archive>...
 *
 * The shipped Pyodide does the compiling: the bytecode always matches the
 * interpreter that will load it. Files the engine never reads at run time
 * (type stubs, C headers, static libraries) are left out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [pyodideDir, outDir, ...archives] = process.argv.slice(2);
const runtime = path.resolve(pyodideDir);
const { loadPyodide } = await import(pathToFileURL(path.join(runtime, 'pyodide.mjs')).href);
const pyodide = await loadPyodide({ indexURL: runtime + path.sep });
pyodide.runPython(`
import importlib._bootstrap_external as _external
import importlib.util
import io
import zipfile

_UNUSED = ('.pyi', '.pyx', '.pxd', '.h', '.c', '.a')

def precompile(data, location):
    """The archive with each .py replaced by its .pyc. The bytecode is marked
    "unchecked": there is no source next to it to compare with."""
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as source, \\
            zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as target:
        for name in sorted(source.namelist()):
            if name.endswith('/') or name.endswith(_UNUSED):
                continue
            content = source.read(name)
            if name.endswith('.py'):
                code = compile(content, location + name, 'exec', dont_inherit=True, optimize=0)
                content = bytes(_external._code_to_hash_pyc(code, importlib.util.source_hash(content), False))
                name += 'c'
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            target.writestr(info, content)
    return output.getvalue()
`);
const precompile = pyodide.globals.get('precompile');
for (const archive of archives) {
  const name = path.basename(archive);
  const location = name === 'python_stdlib.zip' ? '/lib/python314.zip/' : '/lib/python3.14/site-packages/';
  const data = pyodide.toPy(new Uint8Array(fs.readFileSync(archive)));
  const result = precompile(data, location);
  fs.writeFileSync(path.join(outDir, name), result.toJs());
  result.destroy();
  data.destroy();
}
