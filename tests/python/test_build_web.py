# SPDX-FileCopyrightText: 2026 com55
# SPDX-License-Identifier: Apache-2.0
"""Offline checks for the web build's file selection and import traversal."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))

from build_web import import_offenders


def test_import_offenders_follows_transitive_imports(tmp_path):
    (tmp_path / "script.js").write_text("import { a } from './a.js';")
    (tmp_path / "a.js").write_text("import('./b.js');")
    assert import_offenders(tmp_path) == ["b.js"]


def test_import_offenders_resolves_both_entries_and_deduplicates(tmp_path):
    (tmp_path / "workers").mkdir()
    (tmp_path / "js").mkdir()
    (tmp_path / "script.js").write_text(
        "import './js/a.js'; import './z.js'; import 'bare'; import('vendor');"
    )
    (tmp_path / "js/a.js").write_text(
        "import '../script.js'; import { x } from '../missing.js';"
    )
    (tmp_path / "workers/engine-host-worker.js").write_text(
        "import('../missing.js'); import './worker-missing.js';"
    )
    assert import_offenders(tmp_path) == [
        "missing.js", "workers/worker-missing.js", "z.js",
    ]


def test_import_offenders_skips_missing_entries_and_unreachable_files(tmp_path):
    (tmp_path / "unused.js").write_text("import './missing.js';")
    assert import_offenders(tmp_path) == []
    (tmp_path / "workers").mkdir()
    (tmp_path / "workers/engine-host-worker.js").write_text("import '../missing.js';")
    assert import_offenders(tmp_path) == ["missing.js"]


# The download tests replace urlretrieve; no request reaches the network.
import hashlib
import json

import pytest
import build_web


def fake_runtime(cache, monkeypatch, payload=b"correct wheel"):
    cache.mkdir(parents=True, exist_ok=True)
    for name in ("pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip"):
        (cache / name).write_bytes(b"runtime")
    packages = {
        name: {"file_name": f"{name}.whl", "sha256": hashlib.sha256(payload).hexdigest()}
        for name in ("numpy", "pillow")
    }
    (cache / "pyodide-lock.json").write_text(json.dumps({"packages": packages}))
    monkeypatch.setattr(build_web, "PYODIDE_SHA256", {
        name: hashlib.sha256((cache / name).read_bytes()).hexdigest() for name in build_web.PYODIDE_SHA256
    })
    return packages


def test_failed_download_leaves_no_final_file(tmp_path, monkeypatch):
    final = tmp_path / "runtime.bin"

    def interrupted(url, target):
        assert Path(target) == final.with_name(final.name + ".part")
        Path(target).write_bytes(b"partial")
        raise OSError("interrupted")

    monkeypatch.setattr(build_web, "urlretrieve", interrupted)
    with pytest.raises(OSError, match="interrupted"):
        build_web.download("unused", final)
    assert not final.exists()

    def succeeds(url, target):
        Path(target).write_bytes(b"complete")

    monkeypatch.setattr(build_web, "urlretrieve", succeeds)
    build_web.download("unused", final)
    assert final.read_bytes() == b"complete"
    assert not final.with_name(final.name + ".part").exists()


def test_bad_cached_wheel_is_fetched_again(tmp_path, monkeypatch):
    packages = fake_runtime(tmp_path, monkeypatch)
    for name in packages:
        (tmp_path / f"{name}.whl").write_bytes(b"wrong")
    fetched = []

    def succeeds(url, target):
        fetched.append(url)
        Path(target).write_bytes(b"correct wheel")

    monkeypatch.setattr(build_web, "urlretrieve", succeeds)
    build_web.download_runtime(tmp_path)
    assert fetched == [build_web.PYODIDE_URL + f"{name}.whl" for name in packages]
    for name, entry in packages.items():
        assert hashlib.sha256((tmp_path / f"{name}.whl").read_bytes()).hexdigest() == entry["sha256"]


def test_wheel_that_stays_bad_raises_and_is_removed(tmp_path, monkeypatch):
    fake_runtime(tmp_path, monkeypatch)
    wheel = tmp_path / "numpy.whl"
    wheel.write_bytes(b"wrong cached bytes")
    fetched = []

    def stays_bad(url, target):
        fetched.append(url)
        Path(target).write_bytes(b"wrong downloaded bytes")

    monkeypatch.setattr(build_web, "urlretrieve", stays_bad)
    with pytest.raises(ValueError, match="SHA256 mismatch: numpy.whl"):
        build_web.download_runtime(tmp_path)
    assert fetched == [build_web.PYODIDE_URL + "numpy.whl"]
    assert not wheel.exists()


@pytest.mark.parametrize("name", list(build_web.PYODIDE_SHA256))
def test_a_runtime_file_that_is_not_the_pinned_one_is_refused(tmp_path, monkeypatch, name):
    fake_runtime(tmp_path, monkeypatch)
    (tmp_path / name).write_bytes(b"tampered cache")
    monkeypatch.setattr(build_web, "urlretrieve", lambda url, target: Path(target).write_bytes(b"tampered"))
    with pytest.raises(ValueError, match=f"SHA256 mismatch: {name}"):
        build_web.download_runtime(tmp_path)
    assert not (tmp_path / name).exists()


def test_prepare_output_refuses_a_directory_with_other_content(tmp_path):
    valuable = tmp_path / "keep.txt"
    valuable.write_text("keep")
    with pytest.raises(ValueError, match="does not look like a build output") as error:
        build_web.prepare_output(tmp_path)
    assert str(tmp_path) in str(error.value)
    assert valuable.read_text() == "keep"


def test_prepare_output_replaces_an_earlier_build(tmp_path):
    (tmp_path / "wheels").mkdir()
    (tmp_path / "wheels/manifest.json").write_text("{}")
    (tmp_path / "old.js").write_text("old")
    build_web.prepare_output(tmp_path)
    assert not tmp_path.exists()


def test_prepare_output_accepts_missing_and_empty(tmp_path):
    build_web.prepare_output(tmp_path / "missing")
    assert not (tmp_path / "missing").exists()
    build_web.prepare_output(tmp_path)
    assert tmp_path.is_dir()
    assert list(tmp_path.iterdir()) == []


def test_main_prepares_output_before_downloads_and_versions_runtime(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(build_web, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["build_web.py"])
    monkeypatch.setattr(build_web, "prepare_output", lambda path: calls.append(("prepare", path)))
    monkeypatch.setattr(build_web, "download_runtime", lambda path: calls.append(("download", path)) or [])
    monkeypatch.setattr(build_web, "build_project_wheels", lambda path: {})
    monkeypatch.setattr(build_web, "assemble_site", lambda *args: None)
    assert build_web.main() == 0
    assert build_web.PYODIDE_VERSION == "314.0.7"
    assert build_web.PYODIDE_URL == f"https://cdn.jsdelivr.net/pyodide/v{build_web.PYODIDE_VERSION}/full/"
    assert calls == [
        ("prepare", tmp_path / "dist/web"),
        ("download", tmp_path / "dist/.cache/pyodide" / build_web.PYODIDE_VERSION),
    ]


def test_main_rejects_unsafe_output_before_downloading(tmp_path, monkeypatch):
    (tmp_path / "keep.txt").write_text("keep")
    monkeypatch.setattr(sys, "argv", ["build_web.py", "--out", str(tmp_path)])

    def unexpected_download(*args):
        pytest.fail("Download started before output validation")

    monkeypatch.setattr(build_web, "download_runtime", unexpected_download)
    with pytest.raises(SystemExit) as error:
        build_web.main()
    assert error.value.code == 2
    assert (tmp_path / "keep.txt").read_text() == "keep"


def test_skeleton_reader_cache_is_keyed_by_tag(tmp_path, monkeypatch):
    source = tmp_path / f"spine-skeleton-toolkit-{build_web.SKELETON_TAG}"
    source.mkdir()
    built = []

    def fake_build(project, output):
        built.append(project)
        return output / "test.whl"

    monkeypatch.setattr(build_web, "build_wheel", fake_build)
    monkeypatch.setattr(build_web.subprocess, "run", lambda *args, **kwargs: None)
    build_web.build_project_wheels(tmp_path)
    assert built == [build_web.LIBRARY, source]


def test_generated_sw_inventory_and_content_identity(tmp_path):
    template = (build_web.ROOT / 'www/sw.js').read_text()
    (tmp_path / 'index.html').write_text('shell')
    (tmp_path / 'wheels').mkdir()
    (tmp_path / 'wheels/engine.whl').write_bytes(b'wheel')
    (tmp_path / 'sw.js').write_text('old worker')
    first = build_web.generate_sw(tmp_path, template)
    import re
    assets = json.loads(re.search(r'const CORE_ASSETS = (\[.*?\])', first, re.S)[1])
    assert assets == ['.', 'index.html', 'wheels/engine.whl']
    name = re.search(r'const CACHE_NAME = [\"\x27]([^\"\x27]+)', first)[1]
    assert re.fullmatch(r'atlas-toolkit-py-[0-9a-f]{12}', name)
    assert not re.fullmatch(r'atlas-toolkit-v\d+', name)
    assert build_web.generate_sw(tmp_path, template) == first
    (tmp_path / 'wheels/engine.whl').write_bytes(b'changed')
    assert build_web.generate_sw(tmp_path, template) != first


def test_assemble_stamps_and_generates_complete_site(tmp_path, monkeypatch):
    template = (build_web.ROOT / 'www/sw.js').read_text()
    source = tmp_path / 'www'
    source.mkdir(parents=True)
    (source / 'index.html').write_text('<title>Atlas Toolkit</title>')
    (source / 'sw.js').write_text(template)
    (source / 'script.js').write_text('retained')
    (tmp_path / 'APP_VERSION').write_text('1.2.3\n')
    runtime = tmp_path / 'runtime.wasm'
    runtime.write_bytes(b'runtime')
    wheel = tmp_path / 'engine.whl'
    wheel.write_bytes(b'wheel')
    monkeypatch.setattr(build_web, 'ROOT', tmp_path)
    out = tmp_path / 'site'
    monkeypatch.setattr(build_web, 'bundle_page', lambda out: 'js/stub.js')
    build_web.assemble_site(out, [runtime], {'spine_atlas_toolkit': wheel})
    assert sorted(p.relative_to(out).as_posix() for p in out.rglob('*') if p.is_file()) == [
        'index.html', 'pyodide/runtime.wasm', 'script.js', 'sw.js',
        'wheels/engine.whl', 'wheels/manifest.json',
    ]
    assert json.loads((out / 'wheels/manifest.json').read_text()) == {'spine_atlas_toolkit': 'engine.whl'}
    assert '<title>Atlas Toolkit v1.2.3</title>' in (out / 'index.html').read_text()
    assert 'name="app-version" content="1.2.3"' in (out / 'index.html').read_text()
    assert (out / 'sw.js').read_text() == build_web.generate_sw(out, template)


def test_import_offenders_follows_exports_and_rejects_escape(tmp_path):
    (tmp_path / 'script.js').write_text("export { a } from './a.js'; export * from './missing.js';")
    (tmp_path / 'a.js').write_text("import '../outside.js';")
    (tmp_path.parent / 'outside.js').write_text('exists outside site')
    assert import_offenders(tmp_path) == ['../outside.js', 'missing.js']


@pytest.mark.parametrize('flags, expected', [([], 1), (['--strict'], 1), (['--no-strict'], 0)])
def test_main_strict_default(tmp_path, monkeypatch, flags, expected):
    monkeypatch.setattr(build_web, 'ROOT', tmp_path)
    monkeypatch.setattr(sys, 'argv', ['build_web.py', *flags])
    monkeypatch.setattr(build_web, 'download_runtime', lambda path: [])
    monkeypatch.setattr(build_web, 'build_project_wheels', lambda path: {})
    monkeypatch.setattr(build_web, 'assemble_site', lambda *args: None)
    monkeypatch.setattr(build_web, 'import_offenders', lambda site: ['missing.js'])
    assert build_web.main() == expected


@pytest.mark.parametrize('flags, expected', [([], 1), (['--no-strict'], 0)])
def test_desktop_build(tmp_path, monkeypatch, flags, expected):
    source = tmp_path / 'www'
    files = {
        'index.html': '<title>Atlas Toolkit</title>',
        'script.js': "import './js/desktop.js';",
        'js/desktop.js': "import './missing.js';",
        'sw.js': 'worker',
        'workers/engine-host-worker.js': 'worker',
        'workers/engine-transfer.js': 'transfer',
    }
    for name, content in files.items():
        path = source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    (tmp_path / 'APP_VERSION').write_text('1.2.3\n')
    monkeypatch.setattr(build_web, 'ROOT', tmp_path)
    monkeypatch.setattr(sys, 'argv', ['build_web.py', '--target', 'desktop', *flags])

    def forbidden(*args):
        raise AssertionError('Desktop build attempted dependency acquisition')

    monkeypatch.setattr(build_web, 'download_runtime', forbidden)
    monkeypatch.setattr(build_web, 'build_project_wheels', forbidden)
    monkeypatch.setattr(build_web, 'bundle_page', lambda out: 'js/stub.js')
    for _ in range(2):
        assert build_web.main() == expected
    out = tmp_path / 'dist/desktop'
    assert sorted(p.relative_to(out).as_posix() for p in out.rglob('*') if p.is_file()) == [
        'desktop-build.json', 'index.html', 'js/desktop.js', 'script.js',
    ]
    assert not (out / 'pyodide').exists()
    assert not (out / 'wheels').exists()
    assert json.loads((out / 'desktop-build.json').read_text()) == {'target': 'desktop'}
    assert '<title>Atlas Toolkit v1.2.3</title>' in (out / 'index.html').read_text()
    assert 'name="app-version" content="1.2.3"' in (out / 'index.html').read_text()


@pytest.mark.parametrize('output', ['www', 'www/nested', 'dist/.cache', 'dist/.cache/nested', 'valuable'])
def test_desktop_rejects_unsafe_output(tmp_path, monkeypatch, output):
    out = tmp_path / output
    out.mkdir(parents=True)
    (out / 'keep.txt').write_text('keep')
    monkeypatch.setattr(build_web, 'ROOT', tmp_path)
    monkeypatch.setattr(sys, 'argv', ['build_web.py', '--target', 'desktop', '--out', output])
    with pytest.raises(SystemExit) as error:
        build_web.main()
    assert error.value.code == 2
    assert (out / 'keep.txt').read_text() == 'keep'


def test_built_sites_carry_the_license_files(tmp_path, monkeypatch):
    """Both targets copy the shell through _copy_shell, so one check covers them."""
    root = tmp_path / "root"
    (root / "www").mkdir(parents=True)
    (root / "www" / "index.html").write_text("<!doctype html>", encoding="utf-8")
    for name in build_web.NOTICE_FILES:
        (root / name).write_text(f"{name} text", encoding="utf-8")
    monkeypatch.setattr(build_web, "ROOT", root)
    out = tmp_path / "out"
    out.mkdir()
    build_web._copy_shell(out, frozenset())
    for name in build_web.NOTICE_FILES:
        assert (out / name).read_text(encoding="utf-8") == f"{name} text"


@pytest.fixture
def bundled_root(tmp_path, monkeypatch):
    executable = build_web.ROOT / "node_modules/.bin" / (
        "esbuild.cmd" if build_web.os.name == "nt" else "esbuild")
    if not executable.is_file():
        pytest.skip("Real esbuild unavailable; run npm ci to enable bundle tests")
    root = tmp_path / "root"
    (root / "www/js").mkdir(parents=True)
    # Keep the installed launcher and its package together via a directory link.
    (root / "node_modules").symlink_to(build_web.ROOT / "node_modules", target_is_directory=True)
    (root / "www/script.js").write_text(
        "import { value } from './js/a.js'; console.log(value); "
        "import('./js/b.js').then(console.log); "
        "console.log(new URL('../workers/engine-host-worker.js', import.meta.url));")
    (root / "www/js/a.js").write_text("export const value = 1;")
    (root / "www/js/b.js").write_text("export const lazy = 2;")
    (root / "www/index.html").write_text(
        '<title>Atlas Toolkit</title><script type="module" src="script.js"></script>')
    (root / "www/sw.js").write_text('const assets = __CORE_ASSETS__; const cache = __CACHE_NAME__;')
    (root / "APP_VERSION").write_text("1.2.3\n")
    monkeypatch.setattr(build_web, "ROOT", root)
    return root


@pytest.mark.parametrize("target", ["web", "desktop"])
def test_real_bundle_identity_imports_and_map(bundled_root, target):
    import re
    out = bundled_root / "dist" / target

    def assemble():
        build_web.prepare_output(out)
        if target == "web":
            build_web.assemble_site(out, [], {})
        else:
            build_web.assemble_desktop(out)
        return next((out / "js").glob("app-*.js"))

    first = assemble()
    assert re.fullmatch(r"app-[0-9a-f]{12}\.js", first.name)
    payload = first.read_text()
    assert not any(x.startswith(("./", "../")) for x in build_web.IMPORT_RE.findall(payload))
    assert "lazy" in payload
    assert "../workers/engine-host-worker.js" in payload
    assert f'src="js/{first.name}"' in (out / "index.html").read_text()
    map_name = first.name + ".map"
    assert f"sourceMappingURL={map_name}" in payload
    mapping = json.loads((out / "js" / map_name).read_text())
    assert len(mapping["sources"]) == 3
    for source in mapping["sources"]:
        assert (out / "js" / source).is_file()
    assert (out / "js/a.js").is_file()
    if target == "web":
        worker = (out / "sw.js").read_text()
        assert f"js/{first.name}" in worker and f"js/{map_name}" in worker
    assert assemble().name == first.name
    (bundled_root / "www/js/a.js").write_text("export const value = 3;")
    assert assemble().name != first.name


def test_bundle_missing_tag(bundled_root):
    out = bundled_root / "out"
    out.mkdir()
    (out / "index.html").write_text("<html></html>")
    with pytest.raises(ValueError, match="script tag"):
        build_web.bundle_page(out)


def test_bundle_missing_esbuild(tmp_path, monkeypatch):
    monkeypatch.setattr(build_web, "ROOT", tmp_path)
    with pytest.raises(RuntimeError, match="npm ci"):
        build_web.bundle_page(tmp_path)


@pytest.mark.parametrize('statement', ["import('./left.js');", "import { x } from './left.js';"])
def test_bundle_rejects_remaining_relative_import(bundled_root, monkeypatch, statement):
    out = bundled_root / 'out'
    build_web._copy_shell(out, frozenset())

    def fake_esbuild(args, *, check, cwd):
        assert check and cwd == bundled_root
        temporary = Path(next(arg.removeprefix('--outfile=') for arg in args
                              if arg.startswith('--outfile=')))
        temporary.write_text(statement)
        temporary.with_suffix('.js.map').write_text('{}')

    monkeypatch.setattr(build_web.subprocess, 'run', fake_esbuild)
    with pytest.raises(ValueError, match='remaining relative import'):
        build_web.bundle_page(out)
    assert not (out / 'js/.app-bundle.js').exists()
    assert not (out / 'js/.app-bundle.js.map').exists()


def test_precompile_runs_node_only_for_changed_archives(tmp_path, monkeypatch):
    (tmp_path / "scripts").mkdir()
    (tmp_path / "scripts/precompile_python.mjs").write_text("script")
    monkeypatch.setattr(build_web, "ROOT", tmp_path)
    one, two = tmp_path / "one.whl", tmp_path / "two.zip"
    one.write_bytes(b"1")
    two.write_bytes(b"2")
    compiled = []

    def node(command, check):
        for archive in map(Path, command[4:]):
            compiled.append(archive.name)
            (Path(command[3]) / archive.name).write_bytes(b"pyc" + archive.read_bytes())

    monkeypatch.setattr(build_web.subprocess, "run", node)
    cache = tmp_path / "cache"
    first = build_web.precompile([one, two], tmp_path, cache)
    assert [path.read_bytes() for path in first] == [b"pyc1", b"pyc2"]
    assert [path.name for path in first] == ["one.whl", "two.zip"]
    assert build_web.precompile([one, two], tmp_path, cache) == first
    assert compiled == ["one.whl", "two.zip"]
    two.write_bytes(b"3")
    assert build_web.precompile([one, two], tmp_path, cache)[1].read_bytes() == b"pyc3"
    assert compiled == ["one.whl", "two.zip", "two.zip"]
