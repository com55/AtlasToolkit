# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Build the web site (Pyodide) or the desktop site (bundled page JavaScript)."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import zipfile
from pathlib import Path
from urllib.request import urlretrieve

from web_version import load_version, stamp_index_html

ROOT = Path(__file__).resolve().parents[1]
LIBRARY = ROOT / "packages" / "spine-atlas-toolkit"
PYODIDE_VERSION = "314.0.7"
PYODIDE_URL = f"https://cdn.jsdelivr.net/pyodide/v{PYODIDE_VERSION}/full/"
# SHA-256 of the runtime files, the same in the CDN and the npm package. The
# build runs them under Node, and the lock file vouches for the wheels.
# Update them together with PYODIDE_VERSION.
PYODIDE_SHA256 = {
    "pyodide.mjs": "6f1d60f7bf529beb300f0f47983c921d3982363640ba20af0e38efdddbc66109",
    "pyodide.asm.mjs": "f7cdc8ece80678ceb712f8e65ebe6d3a83203a180c399865f49612a051693635",
    "pyodide.asm.wasm": "cc36e3cab04fdfc9a63ff13eb52eae2b911bf46c025cc7b281f394bd3de1d5e6",
    "python_stdlib.zip": "fa1957e5777068fc4f7437f96d860ae2fbe9c19732ba06c84e004ec16dd7dd7a",
    "pyodide-lock.json": "5dc2fc119108bc148c7457dc86e7675b5c87e1cafd420b9c34c1eaef7b36c010",
}
SKELETON_URL = "https://github.com/com55/spine-skeleton-toolkit.git"
SKELETON_TAG = "v0.1.0"
NOTICE_FILES = ("LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md")
IMPORT_RE = re.compile(
    r"\b(?:export\s+[^;\"\']*?\bfrom\s*|import\s*(?:\(\s*|(?:[^;'\"()]*?\bfrom\s*)?))[\"']([^\"']+)[\"']"
)


def import_offenders(site: Path) -> list[str]:
    """Find missing relative imports reachable from the two site entries."""
    site = site.resolve()
    pending = [site / name for name in ("script.js", "workers/engine-host-worker.js")
               if (site / name).is_file()]
    visited = set()
    missing = set()
    while pending:
        source = pending.pop()
        if source in visited:
            continue
        visited.add(source)
        for specifier in IMPORT_RE.findall(source.read_text(encoding="utf-8")):
            if not specifier.startswith(("./", "../")):
                continue
            target = (source.parent / specifier).resolve()
            relative = Path(os.path.relpath(target, site)).as_posix()
            if not target.is_relative_to(site) or not target.is_file():
                missing.add(relative)
            else:
                pending.append(target)
    return sorted(missing)


def download(url: str, path: Path) -> None:
    """Publish a download only after the fetch completes."""
    partial = path.with_name(path.name + ".part")
    urlretrieve(url, partial)
    os.replace(partial, path)


def fetch_verified(cache: Path, name: str, sha256: str) -> Path:
    """The cached file, downloaded again when missing or not as pinned."""
    path = cache / name
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() != sha256:
        path.unlink()
    if not path.is_file():
        download(PYODIDE_URL + name, path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != sha256:
        path.unlink()
        raise ValueError(f"SHA256 mismatch: {path.name}")
    return path


def download_runtime(cache: Path) -> list[Path]:
    """Cache the pinned runtime and both package wheels, verified on every build."""
    cache.mkdir(parents=True, exist_ok=True)
    files = [fetch_verified(cache, name, sha256) for name, sha256 in PYODIDE_SHA256.items()]
    lock = json.loads((cache / "pyodide-lock.json").read_text(encoding="utf-8"))
    for package in ("numpy", "pillow"):
        entry = lock["packages"][package]
        files.append(fetch_verified(cache, entry["file_name"], entry["sha256"]))
    return files


def build_wheel(source: Path, output: Path) -> Path:
    """Build one project wheel into its dedicated cache directory."""
    output.mkdir(parents=True, exist_ok=True)
    for wheel in output.glob("*.whl"):
        wheel.unlink()
    subprocess.run(["uv", "build", "--wheel", "--out-dir", str(output)],
                   cwd=source, check=True)
    wheels = list(output.glob("*.whl"))
    if len(wheels) != 1:
        raise RuntimeError("Expected exactly one built wheel")
    return wheels[0]


def build_app_wheel(output: Path) -> Path:
    """Wheel of the Worker's part of atlas_toolkit_app (the package and its
    host), which the published library wheel leaves out. Fixed timestamps keep
    its bytes, and so the service worker's cache name, stable."""
    output.mkdir(parents=True, exist_ok=True)
    for wheel in output.glob("*.whl"):
        wheel.unlink()
    version = load_version(ROOT)
    package = ROOT / "atlas_toolkit_app"
    sources = [package / "__init__.py", *sorted((package / "host").glob("*.py"))]
    files = {source.relative_to(ROOT).as_posix(): source.read_bytes() for source in sources}
    info = f"atlas_toolkit_app-{version}.dist-info"
    files[f"{info}/METADATA"] = f"Metadata-Version: 2.1\nName: atlas-toolkit-app\nVersion: {version}\n".encode()
    files[f"{info}/WHEEL"] = b"Wheel-Version: 1.0\nGenerator: build_web\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    record = []
    for name, data in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        record.append(f"{name},sha256={digest},{len(data)}")
    record.append(f"{info}/RECORD,,")
    files[f"{info}/RECORD"] = ("\n".join(record) + "\n").encode()
    path = output / f"atlas_toolkit_app-{version}-py3-none-any.whl"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0)), data)
    return path


def build_project_wheels(cache: Path) -> dict[str, Path]:
    """Build the local engine and the shallow-cloned, pinned skeleton reader."""
    skeleton_source = cache / f"spine-skeleton-toolkit-{SKELETON_TAG}"
    if not skeleton_source.exists():
        subprocess.run(
            ["git", "clone", "--depth", "1", "--branch", SKELETON_TAG,
             SKELETON_URL, str(skeleton_source)], check=True,
        )
    return {
        "spine_atlas_toolkit": build_wheel(LIBRARY, cache / "atlas-wheel"),
        "atlas_toolkit_app": build_app_wheel(cache / "app-wheel"),
        "spine_skeleton_toolkit": build_wheel(skeleton_source, cache / "skeleton-wheel"),
    }


def precompile(archives: list[Path], pyodide: Path, cache: Path) -> list[Path]:
    """The archives with their Python sources compiled to bytecode by the
    pinned Pyodide (under Node). Browsers would otherwise compile them again
    on every engine start, which took most of it. Results are cached by
    content, so an unchanged archive keeps its bytes."""
    script = ROOT / "scripts/precompile_python.mjs"
    results, missing = [], {}
    for archive in archives:
        digest = hashlib.sha256(PYODIDE_VERSION.encode() + script.read_bytes() + archive.read_bytes())
        result = cache / digest.hexdigest()[:16] / archive.name
        results.append(result)
        if not result.is_file():
            missing[archive] = result
    if missing:
        work = cache / "work"
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True)
        subprocess.run(["node", str(script), str(pyodide), str(work), *map(str, missing)], check=True)
        for archive, result in missing.items():
            result.parent.mkdir(exist_ok=True)
            os.replace(work / archive.name, result)
        work.rmdir()
    return results


def prepare_output(out: Path) -> None:
    """Remove only a directory marked as an earlier site build."""
    if not out.exists() or (out.is_dir() and not any(out.iterdir())):
        return
    if ((out / "wheels/manifest.json").is_file()
            or (out / "desktop-build.json").is_file()):
        shutil.rmtree(out)
        return
    raise ValueError(f"{out} does not look like a build output")


def generate_sw(site: Path, template: str) -> str:
    """Fill the worker template with a deterministic inventory and content ID."""
    paths = sorted(path.relative_to(site).as_posix()
                   for path in site.rglob("*")
                   if path.is_file() and path.relative_to(site).as_posix() != "sw.js")
    pairs = [(name, hashlib.sha256((site / name).read_bytes()).hexdigest())
             for name in paths]
    digest = hashlib.sha256(json.dumps(pairs, separators=(",", ":")).encode()).hexdigest()[:12]
    return (template.replace("__CACHE_NAME__", json.dumps("atlas-toolkit-py-" + digest))
            .replace("__CORE_ASSETS__", json.dumps(sorted([".", *paths]), indent=2)))


def _copy_shell(out: Path, skip: frozenset[str]) -> None:
    """Copy shell files except target-specific skips."""
    for source in (ROOT / "www").rglob("*"):
        relative = source.relative_to(ROOT / "www")
        if not source.is_file() or relative.as_posix() in skip:
            continue
        target = out / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    # Licenses travel with every built site (Apache-2.0 §4, MPL-2.0 for Pyodide).
    for name in NOTICE_FILES:
        if (ROOT / name).is_file():
            shutil.copy2(ROOT / name, out / name)


def bundle_page(out: Path) -> str:
    """Bundle the page, hash the emitted bytes, and link its renamed source map."""
    esbuild = ROOT / "node_modules/.bin" / ("esbuild.cmd" if os.name == "nt" else "esbuild")
    if not esbuild.is_file():
        raise RuntimeError("esbuild is missing; run npm ci before building the site")
    index = out / "index.html"
    html = index.read_text(encoding="utf-8")
    tag = '<script type="module" src="script.js"></script>'
    if tag not in html:
        raise ValueError("Expected page module script tag not found in index.html")
    destination = out / "js"
    destination.mkdir(parents=True, exist_ok=True)
    # Stable temporary basename keeps repeated builds and source-map paths stable.
    temporary = destination / ".app-bundle.js"
    source_map = temporary.with_suffix(".js.map")
    try:
        subprocess.run([
            str(esbuild), str(ROOT / "www/script.js"), "--bundle", "--format=esm",
            "--target=es2020", "--legal-comments=none", "--charset=utf8",
            "--sourcemap=linked", f"--outfile={temporary}",
        ], check=True, cwd=ROOT)
        payload = temporary.read_bytes()
        text = payload.decode("utf-8")
        if any(specifier.startswith(("./", "../")) for specifier in IMPORT_RE.findall(text)):
            raise ValueError("Page bundle contains a remaining relative import")
        digest = hashlib.sha256(payload).hexdigest()[:12]
        name = f"app-{digest}.js"
        # Hash before rewriting the map link, avoiding a self-referential digest.
        text = text.replace(f"sourceMappingURL={source_map.name}", f"sourceMappingURL={name}.map")
        (destination / name).write_text(text, encoding="utf-8")
        source_map.replace(destination / f"{name}.map")
        relative = f"js/{name}"
        index.write_text(html.replace(tag, f'<script type="module" src="{relative}"></script>'),
                         encoding="utf-8")
        return relative
    finally:
        temporary.unlink(missing_ok=True)
        source_map.unlink(missing_ok=True)


def assemble_site(out: Path, runtime: list[Path], wheels: dict[str, Path]) -> None:
    """Copy dependencies, stamp the shell, then generate the offline worker."""
    _copy_shell(out, frozenset({"sw.js"}))
    bundle_page(out)
    for directory, paths in (("pyodide", runtime), ("wheels", wheels.values())):
        destination = out / directory
        destination.mkdir(parents=True, exist_ok=True)
        for path in paths:
            shutil.copy2(path, destination / path.name)
    (out / "wheels/manifest.json").write_text(
        json.dumps({key: path.name for key, path in wheels.items()}, indent=2) + "\n",
        encoding="utf-8",
    )

    index = out / "index.html"
    index.write_text(stamp_index_html(index.read_text(encoding="utf-8"), load_version(ROOT)),
                     encoding="utf-8")
    (out / "sw.js").write_text(
        generate_sw(out, (ROOT / "www/sw.js").read_text(encoding="utf-8")),
        encoding="utf-8",
    )


def assemble_desktop(out: Path) -> None:
    """Copy and stamp the desktop shell without browser engine dependencies."""
    _copy_shell(out, frozenset({"sw.js", "workers/engine-host-worker.js",
                               "workers/engine-transfer.js"}))
    bundle_page(out)
    index = out / "index.html"
    index.write_text(stamp_index_html(index.read_text(encoding="utf-8"), load_version(ROOT)),
                     encoding="utf-8")
    (out / "desktop-build.json").write_text(
        json.dumps({"target": "desktop"}) + "\n", encoding="utf-8",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("web", "desktop"), default="web")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--strict", action=argparse.BooleanOptionalAction, default=True)
    args = parser.parse_args()
    out = (ROOT / (args.out or Path("dist") / args.target)).resolve()
    cache = ROOT / "dist/.cache"
    # Assembly replaces its output directory; never let it erase its inputs.
    if any(path.is_relative_to(out) or out.is_relative_to(path)
           for path in (ROOT / "www", cache)) or ROOT.is_relative_to(out):
        parser.error("--out must be separate from the source tree and download cache")
    try:
        prepare_output(out)
    except ValueError as error:
        parser.error(str(error))
    if args.target == "desktop":
        assemble_desktop(out)
    else:
        pyodide = cache / "pyodide" / PYODIDE_VERSION
        runtime = download_runtime(pyodide)
        wheels = build_project_wheels(cache)
        wheels.update({path.name.split("-")[0]: path for path in runtime if path.suffix == ".whl"})
        sources = [path for path in runtime if path.suffix == ".zip"]
        compiled = precompile([*sources, *wheels.values()], pyodide, cache / "precompiled")
        runtime = [path for path in runtime if path.suffix not in (".whl", ".zip")] + compiled[:len(sources)]
        assemble_site(out, runtime, dict(zip(wheels, compiled[len(sources):])))
    offenders = import_offenders(out)
    if offenders:
        print("Missing relative imports:")
        for path in offenders:
            print(f"  {path}")
    print(f"Built site: {out}")
    return int(args.strict and bool(offenders))


if __name__ == "__main__":
    raise SystemExit(main())
