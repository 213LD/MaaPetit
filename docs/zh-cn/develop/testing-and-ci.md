# 测试、CI 与发布

本文汇总本地静态校验、单元测试、前后端编译检查命令，以及 GitHub Actions 持续集成、自动化发版、增量更新补丁与备用镜像同步机制。

## 本地测试与校验命令

提交代码前，建议在仓库根目录依次执行以下检查。

### 1. 源码清单与模型锁校验（`release.py check`）

```powershell
uv run --frozen python scripts/release.py check
```

该脚本在数秒内完成 8 项完整性核对：

1. `uv.lock` 与 `pyproject.toml` 保持同步（`uv lock --check --offline --no-cache`）。
2. `client/package.json`、`client/src-tauri/tauri.conf.json` 与 `client/src-tauri/Cargo.toml` 三处客户端版本号完全一致。
3. `build/resource-models.lock.json` 中记录的 3 个 PP-OCRv6 small 文件（`det.onnx`、`rec.onnx`、`keys.txt`）字节大小与 SHA-256 均未篡改。
4. `interface.json` 的全部 `import` 分片文件与 `languages` 语言包文件在磁盘上均存在。
5. `changelog.d/` 目录下的全部更新日志碎片文件名符合 `<简短标识>.<feat|opt|fix|refactor|docs>.md` 且仅包含非空单级 `- ` 条目。
6. 纳入公开源码范围的所有 `.json` 文件（排除采用 JSONC 语法的 `tsconfig*.json`）均可被严格解析。
7. 所有 `.py` 源文件均可通过 `compile()` 语法编译检查。
8. 单个公开源文件体积均小于 GitHub `100 MiB` 限制，并将最终公开文件列表写入 `.build/source-files.txt`。

### 2. Python 单元测试套件（`pytest`）

```powershell
# 跑全量测试套件（uv 会按 .python-version 与 uv.lock 自动同步环境）
uv run --frozen ty check
uv run --frozen pytest

# 单独跑某一个测试模块（如文档与 MCP 契约测试）
uv run --frozen pytest tests/test_docs_and_mcp.py -v
```

`uv sync --frozen` 会一次性安装全部锁定的运行时与测试依赖（包含 `numpy`、`opencv-python` 与发版卡片单测所需的 `pillow`）。`tests/` 目录覆盖以下核心领域：

- **视觉、钓鱼与寻路**：`test_coastal_ai.py`（`ort_ctypes` 探测与空指针防护）、`test_fishing_and_gold.py`、`test_fishing_hardening.py`、`test_fishing_pr_nav_enhancements.py`（`M` 图定位返海与平滑掉头）、`test_fishing_stats.py`、`test_cooking_vision.py`、`test_rhythm_vision.py`、`test_eat_and_popups.py`、`test_safe_eat_precheck.py`。
- **前后台控制、画面与 HDR 兼容**：`test_config_and_window.py`、`test_display_profiles.py`（16:9 与 16:10 视口）、`test_hdr_controller_compat.py`、`test_resident_assist.py`、`test_pickup_filter.py`、`test_daily_clock.py`。
- **游戏音频采集**：`test_game_audio.py`（不打开音频设备；覆盖重采样、时间轴与读游标，并用假 COM 对象检查 WASAPI 调用顺序与引用计数，COM 部分仅在 Windows 上运行）。
- **多语言、文档导航与发布链路**：`test_i18n_integrity.py`（社区维护的 `vi_vn.json` 与客户端 `vi-VN.ts` 不做严格键集校验，仅检查孤立键、占位符与残留中文）、`test_docs_and_mcp.py`、`test_release_cache.py`、`test_telemetry.py`。

### 3. 前端类型检查与生产构建

```powershell
cd client
pnpm install --frozen-lockfile
pnpm test
pnpm run build
```

`pnpm run build` 先运行 `tsc` 执行全量 TypeScript 类型检查，再运行 `vite build` 验证前端打包产物。

### 4. Rust 宿主编译检查与单测

```powershell
cd client/src-tauri
cargo check --locked
cargo test --locked
```

`client/src-tauri/crates/maapetit-core/src/hdr/` 中的色调映射参数计算、客户区裁剪和四级错误退避状态机均提供脱离窗口环境的纯 Rust 单元测试。

`pnpm test` 按 `client/vitest.config.ts` 的配置运行匹配 `tests/**/*.test.ts` 的测试。CI 的 `client-checks` 运行前端测试与构建，`python-checks` 运行 `uv run --frozen ty check` 和 pytest。文档改动还会在 `preflight` 运行 `test_docs_and_mcp.py`，核对双语文档的导航、链接与锚点。

## GitHub Actions 工作流一览

`.github/workflows/` 下的核心工作流如下：

| 工作流文件 | 名称 | 触发条件 | 运行环境与职责 |
| --- | --- | --- | --- |
| `ci.yml` | `CI` | 针对 `main` 的 `push` 与 `pull_request` | 执行 `preflight` 并按改动范围并行运行 `python-checks`、`client-checks`、`rust-checks`，最终由 `CI Gate` 汇总门禁结果。普通推送和 PR 不触发发版。 |
| `antispam-guard.yml` | `Anti-Spam Malware Guard` | 新建或编辑 Issue、PR 会话评论或代码评审评论 | `ubuntu-24.04`：检查并移除恶意评论。 |
| `build-linux.yml` | `Build Linux x86_64` | `workflow_call` 或手动 `workflow_dispatch` | `ubuntu-24.04`：构建便携 `.tar.gz`；指定 `release_tag` 时附加到 GitHub Release，否则仅保留工作流产物。 |
| `pr-frontend-screenshot.yml` | `PR Frontend Screenshot Check` | 针对 `main` 的 `pull_request`（含编辑正文与标签变更） | 运行 `.github/scripts/pr_frontend_screenshot_check.py`，对改动 `client/src/` 或 `client/index.html` 的非 Draft PR 检查正文是否附带界面截图（纯单测自动放行，纯逻辑改动可用 `no-ui-change: <原因>` 或 `no-screenshot-needed` 标签豁免，仅需只读权限）。
| `tracking-issue-sync.yml` | `Tracking Issue Sync` | Issue 变更、`main` 分支 `push` 及手动 `workflow_dispatch` | 运行 `.github/scripts/tracking_issue_sync.py`，自动同步追踪帖的 `Part of #N` 关联项、原生 Sub-issue 挂载与复选框状态（不依赖 `pull_request_target`）。 |
| `issue-triage-commands.yml` | `Issue Triage Commands` | 非 PR 的 Issue 评论创建（`issue_comment: created`） | `ubuntu-24.04`：允许白名单维护者通过 Issue 评论中的 `/close`、`/reopen` 指令开关 Issue。 |
| `build-windows.yml` | `Build Windows x64` | `main` 或 `release/*` 分支手动 `workflow_dispatch`（可选 `version` 参数） | 执行 `prepare`（定稿版本号与 `CHANGELOG.md`）-> `build`（`windows-2022` 带四层缓存运行 `scripts/build.ps1 -Action Package`）-> `publish`（校验哈希、生成增量包、创建 Git 标签并公开 GitHub Release）。 |
| `sync-update-mirrors.yml` | `Sync update mirrors` | `workflow_call` 或手动 `workflow_dispatch`（可选 `tag` 参数） | 读取 `build/update-mirrors.json`，在启用 `sourceforge_project` 时通过 SSH 同步完整包、增量包、校验文件与 `releases.json`。 |
| `mirrorchyan_release.yml` | `mirrorchyan_release` | `workflow_dispatch`（由 `publish` 发起或手动触发） | 在官方仓库 `architect9331/MaaPetit` 下将最新 `MaaPetit-v*-win-x86_64.zip` 上传至 Mirror酱分发节点。 |
| `mirrorchyan_release_note.yml` | `mirrorchyan_release_note` | 编辑 Release 时自动触发（`release: edited`），或通过 `workflow_dispatch`（由 `publish` 发起或手动触发） | 将对应标签的 Release 更新说明同步至 Mirror酱。 |

## GitHub 发布流程与版本定稿规则

`publish` 确认已发布后，用 `gh workflow run` 分别派发 Mirror酱安装包与更新说明工作流，传入同一标签。随后 `linux` 作业自动调用 `build-linux.yml`，以定稿提交构建并追加 Linux `.tar.gz`；`mirrors` 作业仅在 `prepare` 检测到 `sourceforge_project` 已配置时自动调用 `sync-update-mirrors.yml`。

日常开发提交与合并只同步源码，不自动发版。开发者将用户可见的改动作为独立碎片文件累积在 `changelog.d/` 目录下（同时兼容历史上已写入 `CHANGELOG.md` 顶部 `## [待发布]` 的条目）。需要发布新版本时，可在 `main` 或独立的 `release/*` 分支（例如 `release/0.2.5`，便于公测封版期间 `main` 继续合入新 PR）手动触发 `Build Windows x64` 工作流：

```powershell
# 在 main 自动按小版本号递增（如 0.9.5 -> 0.9.6）
gh workflow run build-windows.yml --ref main

# 或在独立发布分支上发公测 / 正式版（如从 v0.2.5-beta.1 切出 release/0.2.5 并挑选修复）
gh workflow run build-windows.yml --ref release/0.2.5 -f version=0.2.5
```

若希望发布大版本（如 `0.10.0`），除了传 `-f version=...` 外，也可以提前把 `CHANGELOG.md` 顶部的章节标题改为 `## [0.10.0]`。`scripts/publish_release.py` 按以下规则处理版本与异常恢复：

1. **空发版短路**：若 `changelog.d/` 无待发布碎片、`CHANGELOG.md` 没有 `## [待发布]` 内容且顶部版本已在 GitHub Releases 公开，`prepare` 任务直接输出 `should_build=false` 并跳过后续构建。
2. **碎片汇总与双轨版本号联动递增**：存在 `changelog.d/` 碎片或 `## [待发布]` 内容时，`prepare` 自动将碎片按分类汇总进 `CHANGELOG.md`（若原顶部已有已发布版本则自动插入新版本章节）并删除已消费的碎片文件，自动递增 `interface.json` 的项目版本号；同时检查自最近已发布的祖先版本标签以来 `client/`（及编译期内嵌清单）是否有变更，若有变更则同步递增 `client/package.json`、`client/src-tauri/Cargo.toml` 和 `client/src-tauri/tauri.conf.json` 的客户端版本号，提交并推送到当前触发的发布分支（`main` 或 `release/*`）。
3. **公测版转正式版自动汇总**：当目标版本为正式版（如 `-f version=0.2.5`，不含 `-beta`/`-rc` 后缀）且 `CHANGELOG.md` 顶部紧邻同系列预发布章节（如 `0.2.5-beta.1`、`0.2.5-beta.2`）时，`prepare` 会自动把这些预发布章节与新增碎片按分类去重合并进新的正式版章节（同时保留历史预发布章节），即使没有新增碎片也可一键转正。
4. **未公开版本续接**：若上一次运行已完成版本定稿提交，但后续 Windows 编译或上传失败导致该版本尚未公开，下次触发工作流时会把新补充的 `changelog.d/` 碎片或 `## [待发布]` 条目按分类并入该未公开版本，不会在 `CHANGELOG.md` 中产生重复的版本标题。
5. **哈希核验与草稿保护**：`publish` 阶段将更新说明里的 `docs/...` 相对路径重写为 GitHub blob 绝对链接，创建指向本次构建提交的 `v<版本号>` 标签，上传所有产物到草稿 Release，逐个比对 GitHub 远端附件哈希无误后才将 Release 公开（默认标为预发布）。
6. **失败重跑边界**：若上传中途网络中断，附件不完整的 Release 会保留为草稿（Draft），维护者可直接在原工作流运行页重跑失败的 `publish` 任务以同一提交恢复上传。若同名标签或草稿已归属其他提交，发布脚本会立即拒绝覆盖，防止移动已存在的标签或混拼不同提交的二进制附件；此时应重跑原构建或递增版本号发布新提交。同一版本已公开时保留原有标签与附件。

## 增量补丁机制（`scripts/incremental.py`）

为减少用户在线更新的下载体积，发布任务调用 `scripts/incremental.py` 基于完整运行包生成文件级差分补丁：

- **生成产物**：随 Release 额外发布逐文件快照清单 `MaaPetit-v<版本>-update.json` 与直达增量包 `MaaPetit-v<目标>-from-v<起始>.patch.zip`。`SHA256SUMS.txt` 同时覆盖完整包、源码包、版本清单和全部增量包。
- **最近 10 版单跳直达**：版本清单保留最近 `HISTORY_LIMIT = 10` 个历史版本的文件 SHA-256 快照，分别为每个起始版本打包一步直达当前版的 `.patch.zip`（内含变更/新增文件以及 `changes.json` 删除清单）。首次接入时从上一版完整运行包建立基准，后续直接复用上一版的 `-update.json`。若某个起始版本算出的增量包体积不小于完整运行包，则自动舍弃该增量包，仅保留完整包。
- **用户目录保护与事务回滚**：`PROTECTED` 集合（`config`、`cache`、`logs`、`debug`、`.git`、`.build`、`artifacts`）被严格禁止出现在运行包和补丁路径中，确保更新绝不触碰用户的配置文件与钓获统计。客户端应用增量包前先校验本地全部基准文件哈希；替换过程中按原路径备份旧文件，一旦任意文件写入或校验失败即完整回滚，`interface.json` 中的新项目版本号固定在最后一步落盘；若本地文件曾被改动导致增量包不适用，客户端会自动切换下载完整运行包。旧版客户端继续识别原有的完整运行包，升级到支持增量更新的客户端后自动优先匹配增量包。

## 在线更新多线路测速与镜像同步

在线更新线路统一配置在 `build/update-mirrors.json` 中，客户端在编译期内嵌该配置，发布同步脚本共用同一文件。

### 客户端并发测速与动态换线策略

1. **下载前并发测速**：面对体积大于 `1 MiB` 且拥有公开 SHA-256 的更新包，客户端在正式下载前并发连接 GitHub 与 `github_proxies` 中的各代理节点，每条线路最多试读 `512 KiB`、超时上限 `6 秒`。当 GH-Proxy 节点吞吐率比 GitHub 快 `20%` 以上时优先选用代理节点。GitHub 官方线路沿用用户在系统或软件中配置的网络代理，其他镜像线路一律直连；用户的 GitHub PAT 仅用于请求 GitHub API，绝不发送给镜像节点。
2. **下载中途动态评估换线**：正式下载开始后每 `15 秒` 评估一次实时速率。若下一候选线路的前置测速快 `50%` 以上，且计入丢弃已下载部分重新下载的成本后仍预计能节省至少 `25%` 剩余时间，则立即切换线路。对于没有前置测速结果的备用线路，保留「连续 `30 秒` 低于 `8 KiB/s` 且当前进度不足 `25%`」时换线的兜底规则；遇到连接超时、`20 秒` 无数据返回、响应文件大小不符或最终 SHA-256 校验不一致时，同样自动切往下一条线路。
3. **SourceForge 保底机制**：SourceForge 作为最终保底源，不参与下载前的并发抢速，仅在前面线路均失败时接管；版本元数据查询也按线路列表顺序依次尝试。

### SourceForge 镜像配置与同步流程

GitHub Release 公开后，可通过独立的 `Sync update mirrors` 工作流（`sync-update-mirrors.yml`）将完整运行包、增量补丁包和 `SHA256SUMS.txt` 同步至 SourceForge，所有二进制附件全部上传成功后才最后更新根目录的 `releases.json`（源码包 `*-source.zip` 与逐文件快照 `*-update.json` 仅保留在 GitHub）。同步中途失败时可单独重跑该工作流。

维护者在仓库启用 SourceForge 镜像的标准步骤：

1. 在 SourceForge 创建项目并登记上传专用 SSH 公钥，将项目标识填入 `build/update-mirrors.json` 的 `sourceforge_project` 字段（尚未开通镜像时保持为 `null`，工作流会自动跳过）。
2. 在 GitHub 仓库 Settings 中配置变量 `SOURCEFORGE_USERNAME`（保存上传用户名），并配置两个 Actions Secrets：`SOURCEFORGE_SSH_KEY`（SSH 私钥）与 `SOURCEFORGE_KNOWN_HOSTS`（核对过官方指纹的 `frs.sourceforge.net` 主机密钥）。
3. 首次启用时，先在本地或工作流运行 `python scripts/sync_update_mirrors.py sourceforge --tag v<当前版本>` 完成存量版本附件同步，核对公开可访问的 `releases.json` 与附件哈希无误后，再发布内嵌了新 `build/update-mirrors.json` 的新版客户端。托管端的历史旧版本目录可按需清理，只需保留当前活跃版本目录和根目录的 `releases.json`。
