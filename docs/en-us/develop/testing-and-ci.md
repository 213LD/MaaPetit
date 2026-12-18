# Testing, CI & Release

CI selects checks by changed paths. Release packaging starts separately via `workflow_dispatch` on `main` or `release/*`.

## Local Verification Commands

### 1. Manifest, Lockfile & Syntax Gate

Run from the repository root with Python `3.11+`:

```powershell
uv run --frozen python scripts/release.py check
```

`verify_source()` validates all of the following in a couple of seconds:

- `uv.lock` is in sync with `pyproject.toml` (`uv lock --check --offline --no-cache`).
- `client/package.json`, `client/src-tauri/tauri.conf.json`, and `client/src-tauri/Cargo.toml` share the exact same client version string.
- Every OCR file in `build/resource-models.lock.json` (`det.onnx`, `rec.onnx`, `keys.txt`) matches its pinned byte size and SHA-256 hash.
- Every fragment in `interface.json` `import` and every locale dictionary in `interface.json` `languages` exists on disk.
- Every changelog fragment in `changelog.d/` matches `<short-slug>.<feat|opt|fix|refactor|docs>.md` and contains valid single-level `- ` bullet entries.
- Every tracked `.json` file (excluding JSONC `tsconfig*.json`) parses cleanly, every `.py` file passes `compile()`, and no tracked source file reaches GitHub's `100 MiB` limit.

### 2. Python Unit Test Suite (`pytest`)

Sync the locked Python environment with `uv` (automatically provisions CPython `3.12.10` and all pinned runtime + dev/test packages from `uv.lock`) and run `pytest`:

```powershell
uv run --frozen ty check
uv run --frozen pytest
```

Key test modules under `tests/`:

- `test_docs_and_mcp.py`: checks `docs/nav.json` schema, 1:1 `docs/zh-cn/` and `docs/en-us/` file parity, all relative Markdown links/images and GitHub-slug `#anchor` targets, UTF-8 without BOM, absence of raw HTML block tags in `docs/{zh-cn,en-us}/**`, and `src/maapetit/mcp.py` `read_manual` multi-file and single-file fallback paths.
- `test_i18n_integrity.py`: checks translation key parity across `interface.json`, `tasks/*.json`, `options/*.json`, and `resource/i18n/*.json`; the community-maintained `vi_vn.json` and client `vi-VN.ts` are exempt from strict key parity and only checked for orphan keys, placeholders, and stray Chinese text.
- `test_coastal_ai.py`, `test_fishing_and_gold.py`, `test_fishing_hardening.py`, `test_fishing_pr_nav_enhancements.py`, `test_fishing_stats.py`: tests `ort_ctypes` v2 session safety, golden-rim targeting, `M`-map coastal return, smooth 180-degree turns, and radiant catch dialogue parsing.
- `test_cooking_vision.py`, `test_safe_eat_precheck.py`, `test_eat_and_popups.py`, `test_pickup_filter.py`, `test_resident_assist.py`, `test_rhythm_vision.py`: tests purple/gold ingredient protection, unobstructed `Z` food precheck, pickup filters, and Resident Assist vision logic.
- `test_display_profiles.py`, `test_hdr_controller_compat.py`, `test_config_and_window.py`, `test_daily_clock.py`, `test_release_cache.py`, `test_telemetry.py`: tests `16:9` / `16:10` viewport normalization, `custom+hwnd` HDR compatibility, release client cache validation, and telemetry redaction.
- `test_game_audio.py`: tests the shared game audio capture without opening an audio device: resampling, the block timeline and cursors, plus WASAPI call order and reference counts through fake COM objects (the COM tests run on Windows only).

### 3. Frontend & Rust Client Checks

```powershell
# TypeScript typecheck + Vite production bundle (client/dist)
Push-Location client
pnpm install --frozen-lockfile
pnpm test
pnpm run build
Pop-Location

# Rust compile check & unit tests (including cross-platform crates/maapetit-core/src/hdr/ math tests)
Push-Location client/src-tauri
cargo check --locked
cargo test --locked
Pop-Location
```

`pnpm test` runs tests matching `tests/**/*.test.ts` as configured in `client/vitest.config.ts`. CI runs tests and builds in `client-checks`, and runs `uv run --frozen ty check` and pytest in `python-checks`. For docs changes, `preflight` also runs `test_docs_and_mcp.py` to check navigation, links and heading anchors in both languages.

## GitHub Actions Workflows (`.github/workflows/`)

| Workflow File | Trigger | Runner(s) | Purpose |
| --- | --- | --- | --- |
| `ci.yml` | `push` & `pull_request` on `main` | `ubuntu-24.04`, `windows-2022` | Runs `preflight`, path-filtered `python-checks` / `client-checks` / `rust-checks`, and aggregates them into the single required `CI Gate` check |
| `antispam-guard.yml` | `issue_comment` or `pull_request_review_comment` created or edited | `ubuntu-24.04` | Checks and removes malicious comments |
| `build-linux.yml` | `workflow_call` or `workflow_dispatch` | `ubuntu-24.04` | Builds a portable `.tar.gz`; attaches it to the GitHub Release with `release_tag`, otherwise keeps it as a workflow artifact |
| `pr-frontend-screenshot.yml` | `pull_request` on `main` (including body edits & labels) | `ubuntu-24.04` | Runs `.github/scripts/pr_frontend_screenshot_check.py` with read-only permissions to verify non-draft PRs touching `client/src/` or `client/index.html` include UI screenshots in the PR description (excludes test-only files; supports `no-ui-change: <reason>` or the `no-screenshot-needed` label) |
| `tracking-issue-sync.yml` | `issues` events, `push` on `main`, or `workflow_dispatch` | `ubuntu-24.04` | Runs `.github/scripts/tracking_issue_sync.py` to keep tracking issue checklists and native sub-issues synchronized without `pull_request_target` |
| `issue-triage-commands.yml` | `issue_comment` created on non-PR issues | `ubuntu-24.04` | Handles `/close` and `/reopen` triage commands from allowlisted maintainers on issues |
| `build-windows.yml` | `workflow_dispatch` on `main` or `release/*` | `ubuntu-24.04`, `windows-2022` | Finalizes `CHANGELOG.md` & versions (`prepare`), builds Windows x64 packages (`build`), creates tag/delta patches/GitHub Release (`publish`), and calls Linux packaging and conditional mirror sync |
| `sync-update-mirrors.yml` | `workflow_call` or `workflow_dispatch` | `ubuntu-24.04` | Uploads full zip, `.patch.zip` files, checksums, and `releases.json` to SourceForge when `sourceforge_project` is configured |
| `mirrorchyan_release.yml` | `workflow_dispatch` (triggered by `publish`) | `ubuntu-24.04` | Uploads `MaaPetit-v*-win-x86_64.zip` to MirrorChyan (`rid: MaaPetit`) on `architect9331/MaaPetit` |
| `mirrorchyan_release_note.yml` | Automatically on release edits (`release: edited`) or via `workflow_dispatch` (by `publish` or manually) | `ubuntu-24.04` | Syncs release notes for the published tag to MirrorChyan |

## Release Automation & `CHANGELOG.md`

Once publication is confirmed, `publish` invokes `gh workflow run` twice with the same tag to dispatch the MirrorChyan package and release-note workflows. The downstream `linux` job automatically calls `build-linux.yml` to attach the Linux `.tar.gz` built from the prepared commit. The `mirrors` job automatically calls `sync-update-mirrors.yml` only when `prepare` detects a configured `sourceforge_project`.

Ordinary commits and pull requests run CI but never build release installers. During day-to-day development, record user-facing changes as individual fragment files under `changelog.d/` (existing entries under `## [待发布]` in `CHANGELOG.md` remain supported and are merged automatically).

When ready to cut a release on `main` or a stabilization `release/*` branch (so `main` can continue accepting feature PRs during beta soak testing), trigger `Build Windows x64`:

```powershell
gh workflow run build-windows.yml --ref main
# Optional: cut or promote a stable release on a dedicated release/* branch
gh workflow run build-windows.yml --ref release/0.2.5 -f version=0.2.5
```

### How `scripts/publish_release.py` Manages Versions

1. **No-op guard**: If `changelog.d/` has no fragments, `CHANGELOG.md` has no entries under `## [待发布]`, and the top versioned heading is already published on GitHub Releases, `prepare` sets `should_build=false` and skips compilation.
2. **Fragment assembly & automatic version bump**: When `changelog.d/` fragments or `## [待发布]` entries exist, `prepare` merges them by category into `CHANGELOG.md` (inserting a new `## [<version>] - YYYY-MM-DD` section above the latest published version when needed), deletes consumed fragments, increments the patch version in `interface.json` (for example `0.9.5` -> `0.9.6`), bumps the three client version files (`client/package.json`, `client/src-tauri/Cargo.toml`, `client/src-tauri/tauri.conf.json`) if `client/` or compile-time embedded manifests changed since the latest published ancestor tag, and commits and pushes to the active release branch (`main` or `release/*`).
3. **Beta-to-stable promotion rollup**: When targeting a stable version (such as `-f version=0.2.5`, without a `-beta`/`-rc` suffix) and `CHANGELOG.md` starts with contiguous prerelease sections for that version (such as `0.2.5-beta.2` and `0.2.5-beta.1`), `prepare` automatically rolls up those prerelease sections together with any new pending fragments into the new `## [0.2.5]` section (preserving historical beta sections below), enabling one-click promotion even with zero new fragments.
4. **Retry merging**: If a previous run finalized a version heading on the release branch but failed during compilation or upload, the next run merges any new `changelog.d/` fragments or `## [待发布]` bullets by category into that unpublished version heading instead of creating duplicate version numbers.
5. **Major/minor releases**: Either rename the top `CHANGELOG.md` heading to `## [0.10.0]` beforehand or pass `-f version=minor` / `-f version=0.10.0` to `workflow_dispatch`.
6. **Tagging & integrity verification**: After `build` succeeds on `windows-2022`, `publish` creates tag `v{version}` pointing to the exact prepared commit SHA, rewrites relative `docs/...` links in release notes to GitHub blob URLs, uploads all archives and SHA-256 manifests, verifies remote asset hashes on GitHub, and marks the release as a pre-release.
7. **Failure safety**: If `publish` fails midway, the incomplete GitHub Release stays in **draft** state. You can re-run the failed `publish` job on the same workflow run to resume uploading from the identical commit. If an existing tag or draft belongs to a different commit SHA, `publish` halts rather than moving tags or mixing artifacts across commits.

## Incremental Delta Updates (`scripts/incremental.py`)

During `publish`, `scripts/incremental.py` hashes every individual file inside `MaaPetit-v{version}-win-x86_64.zip` and emits:

- `MaaPetit-v{version}-update.json`: per-file SHA-256 manifest retaining file inventories for the **10 most recent baseline versions** (bootstrapped from the previous version's full runtime zip on first adoption, then chained forward from the prior manifest).
- `MaaPetit-v{target}-from-v{base}.patch.zip`: direct delta archive from each retained baseline version to `{target}`. If a delta archive is greater than or equal to the full runtime zip in size, only the full zip is published.
- `MaaPetit-v{version}-SHA256SUMS.txt`: covers the full runtime zip, source zip, `update.json` manifest, and every `.patch.zip` file.

On the user's machine, the desktop updater matches its local `interface.json` version against available `.patch.zip` entries, verifies local baseline file hashes, changed files, and deletion lists before applying, backs up replaced paths for atomic rollback on error, preserves `config/` and user account state, and writes the new project version last. If baseline verification fails or no direct patch applies, the updater automatically downloads the full runtime zip. Legacy clients continue downloading the full Windows zip until upgraded once.

## Update Mirrors & Dynamic Speed Switching

Mirror configuration lives in `build/update-mirrors.json` (embedded into the Rust client at compile time and read by release scripts):

```json
{
  "repository": "architect9331/MaaPetit",
  "github_proxies": [],
  "sourceforge_project": null
}
```

### Client Download Racing & Failover Rules

- **Pre-download probe**: For update packages larger than `1 MiB` with a published SHA-256 digest, the client races GitHub and configured GH-Proxy nodes concurrently before starting the full download, reading at most `512 KiB` per mirror with a `6-second` timeout. A GH-Proxy node wins if it measures **at least 20% faster** than GitHub. GitHub requests honor the user's system/configured network proxy; mirror nodes connect directly. (GitHub PAT tokens, if configured, are sent **only** to the GitHub API.)
- **Mid-download re-evaluation**: Every `15 seconds` during download, the client checks transfer throughput. It switches mirrors mid-flight only if the candidate mirror measured **at least 50% faster** and, after accounting for re-downloading already transferred bytes, is projected to save **at least 25% of remaining time**.
- **Unmeasured & stalled fallbacks**: Unmeasured fallback mirrors trigger a switch if throughput stays below `8 KiB/s` continuously for `30 seconds` while total progress is under `25%`. Connection timeouts, `20 seconds` with zero data, file-size mismatches, or final SHA-256 mismatches also trigger immediate failover to the next mirror.
- **SourceForge final fallback**: SourceForge never participates in pre-download speed races; it serves as the last-resort binary fallback, while version metadata queries try configured endpoints sequentially.

### Configuring SourceForge Mirror Sync

When `build/update-mirrors.json` sets `"sourceforge_project"` to a non-null project slug, `sync-update-mirrors.yml` runs `scripts/sync_update_mirrors.py sourceforge` over SSH to mirror the full runtime zip, delta `.patch.zip` files, and checksums, writing root `releases.json` only after every binary asset upload succeeds (source archives and per-file `update.json` manifests stay on GitHub):

1. Create the SourceForge project, register an upload SSH public key, and configure repository variable `SOURCEFORGE_USERNAME` plus secrets `SOURCEFORGE_SSH_KEY` and `SOURCEFORGE_KNOWN_HOSTS` (verified against official `frs.sourceforge.net` host key fingerprints).
2. Before shipping a client with `"sourceforge_project"` enabled, seed the current release manually with `python scripts/sync_update_mirrors.py sourceforge --tag v{version}` and verify public `releases.json` and asset downloads.
3. If mirror upload fails after a GitHub Release succeeds, re-run `Sync update mirrors` independently without rebuilding binaries. Older historical folders on SourceForge can be pruned as needed while keeping the current version directory and root `releases.json`.
