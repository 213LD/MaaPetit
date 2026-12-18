# Developer Overview

MaaPetit is a desktop assistant for Petit Planet with Windows x64 and experimental Linux x86_64 support. It uses Tauri 2 (Rust + React 19), MaaFramework 5.14.2, and an embedded Python 3.12.10 Agent. Every external dependency, native DLL, Python wheel, and OCR model is pinned by version and SHA-256 so local and CI builds produce identical runtime layouts.

## Repository Layout

```text
MaaPetit/
├── src/maapetit/           # Python 3.12 package: agent/ (actions, vision, nav, ONNX), mcp.py, paths.py
├── ai/                     # Setup skill (skills/maapetit-setup/) & deprecated mcp_server.py shim
├── build/                  # runtime.lock.json, resource-models.lock.json, update-mirrors.json
├── client/
│   ├── src/                # React 19 + TypeScript + Zustand UI and offline workbenches
│   └── src-tauri/          # Rust host (mxu), HDR WGC CustomController, Axum web server
├── docs/                   # Bilingual documentation tree (zh-cn/, en-us/, images/, nav.json)
├── licenses/               # Upstream license texts (including MaaFramework LGPL-3.0)
├── options/                # Global option definitions (GameKeys.json, Runtime.json)
├── resource/               # MaaFramework bundle: pipeline/*.json, model/, image/, i18n/
├── scripts/                # build.ps1, release.py, publish_release.py, incremental.py, mirror sync
├── tasks/                  # Modular task & preset schemas imported by interface.json
├── tests/                  # Python pytest unit test suite
├── interface.json          # ProjectInterface v2 root manifest
├── .python-version         # Pinned CPython version (3.12.10)
├── pyproject.toml          # Python dependencies & dev/release dependency groups
└── uv.lock                 # Cross-platform locked Python wheel hashes
```

## Pinned Toolchain & Runtime Versions

| Component | Pinned Version | Source of Truth |
| --- | --- | --- |
| Target OS | Windows 10 / 11 x64 · Linux x86_64 (experimental) | `build/runtime.lock.json`, `scripts/package_linux.py` |
| Node.js | `24.13.0` | `.node-version` |
| pnpm | `10.28.0` | `client/package.json` (`packageManager`) |
| Rust (MSVC) | `1.99.0` | `rust-toolchain.toml` (`Cargo.lock`, `--locked`) |
| C++ Toolchain | Visual Studio 2022 + Windows SDK | Desktop development with C++ workload |
| Build-host Python | `3.12.10` (`>= 3.11`) | `.python-version` / managed by `uv` |
| Embedded Python | `3.12.10` | `.python-version` & `build/runtime.lock.json` |
| Python Runtime Wheels | Locked runtime dependencies | `pyproject.toml` & `uv.lock` |
| MaaFramework SDK | `5.14.2` | `build/runtime.lock.json` |
| OCR Models | PP-OCRv6 small | `build/resource-models.lock.json` |

## Reading Path

1. [Architecture](architecture.md): Understand how the React frontend, Tauri Rust host, HDR WGC FP16 capture proxy, MaaFramework Tasker, Python Agent, local web server, and telemetry boundaries fit together.
2. [Build & Packaging](build.md): Set up a Windows x64 build machine, run `scripts/build.ps1` actions, and hot-sync a compiled `MaaPetit.exe` locally.
3. [Custom Agent Guide](custom-agent.md): Add a new task, register `@agent_action` or `@agent_recognition` classes, handle `720p` coordinates and cooperative focus pauses, reuse `agent/navigation/`, and run CPU ONNX inference via `ort_ctypes`.
4. [Game Audio Capture](game-audio.md): Let a task listen to the game with the shared `GameAudioCapture` (process or system loopback), read 20 ms blocks, and understand what their timestamps mean.
5. [Protocol Overview](../protocol/README.md): Look up exact keys in `interface.json`, `resource/pipeline/*.json`, and `src/maapetit/mcp.py`.
6. [Testing, CI & Release](testing-and-ci.md): Run `pytest` and `scripts/release.py check`, inspect GitHub Actions workflows, and review incremental patch generation and mirror speed-testing.
7. [Contributing & PR Guide](contributing.md), [Permanent Non-Goals Statement](non-goals.md), and [Documentation Guidelines](documentation-guidelines.md): Check permanent project boundaries first, then follow branch scope rules, three-file client version sync, in-game verification requirements, and bilingual doc parity rules.
