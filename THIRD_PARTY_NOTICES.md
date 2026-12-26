# Third-party notices

AtlasToolkit's own code is licensed under the Apache License 2.0 (see `LICENSE` and `NOTICE`). It uses the third-party components below directly, each under its own license. Their own dependencies are not listed here; each package ships its full license text (Python packages in their `*.dist-info` directory).

| Component | Used by | License | Source |
|---|---|---|---|
| NumPy | library | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | https://github.com/numpy/numpy |
| Pillow | library | MIT-CMU | https://github.com/python-pillow/Pillow |
| spine-skeleton-toolkit | library | Apache-2.0 | https://github.com/com55/spine-skeleton-toolkit |
| pywebview | desktop app | BSD-3-Clause | https://github.com/r0x0r/pywebview |
| requests | desktop app (update check) | Apache-2.0 | https://github.com/psf/requests |
| Pyodide | web app (runtime) | MPL-2.0 | https://github.com/pyodide/pyodide |

The web app ships Pyodide's standard library, NumPy and Pillow with their Python files compiled to bytecode, and without type stubs, C headers and static libraries. Nothing else in them is changed. Pyodide's source is available at the link above, as MPL-2.0 requires.
