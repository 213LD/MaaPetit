# 更新日志碎片目录 / Changelog Fragments

为避免多个 PR 同时修改 `CHANGELOG.md` 顶部同一行产生合并冲突，请在提交用户可见变更或需要署名的内部重构时在此目录下**新建一个独立的 `.md` 碎片文件**（无需直接编辑根目录 `CHANGELOG.md`）。

发布新版本时，`scripts/publish_release.py prepare` 会自动把本目录下的所有碎片按分类汇总进 `CHANGELOG.md` 并清理已发布的碎片文件。

## 命名规范 / Filename Convention

```text
changelog.d/<简短英文标识>.<类型>.md
```

支持以下 5 种类型后缀（决定最终归入的分类标题）：

| 后缀 | 汇总后的 `CHANGELOG.md` 分类 |
| --- | --- |
| `.feat.md` | `### ✨ 新功能` |
| `.opt.md` | `### 🚀 优化` |
| `.fix.md` | `### 🐛 Bug 修复` |
| `.refactor.md` | `### ♻️ 重构` |
| `.docs.md` | `### 📚 文档` |

示例：`changelog.d/fishing-hud-overlay.feat.md`、`changelog.d/179-log-clear-race.fix.md`、`changelog.d/fishing-result-adt.refactor.md`。

## 内容格式 / Entry Format

- 文件内**只写单级列表项**（以 `- ` 开头），**不要**写 `## [待发布]` 或 `### ...` 标题（分类由文件名后缀自动决定）。
- 采用面向玩家或协作者的简洁自然语言描述（约 40–90 字，描述可见变化、交互结果或模块重构收益，避免冗长代码符号与像素/阈值细节），末尾附作者 `@GitHubID`。
- 允许内部重构使用 `.refactor.md` 添加更新日志碎片并附作者 `@GitHubID` 署名；纯测试补充或 CI/模板调整无需添加更新日志碎片。

示例（`changelog.d/log-clear-race.fix.md`）：

```markdown
- (运行日志) 修复清空单个标签页日志时被防抖缓冲覆盖导致已清空日志在重启后复现的问题。 @your-github-id
```

提交前运行 `uv run --frozen python scripts/release.py check` 即可校验碎片文件名与格式。
