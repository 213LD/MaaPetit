# MaaPetit 文档目录 / Documentation Index

在线文档站 / Official Website: [https://maapetit.com](https://maapetit.com)

## 语言入口 / Languages

- **简体中文**：[中文文档中心](zh-cn/README.md)
  - [使用文档](zh-cn/manual/README.md) · [快速开始与安装](zh-cn/manual/quick-start.md) · [连接、画面与 HDR](zh-cn/manual/connection.md) · [常见问题与排障](zh-cn/manual/faq.md)
  - [协议规范](zh-cn/protocol/README.md) · [开发文档](zh-cn/develop/README.md)
- **English**: [English Documentation](en-us/README.md)
  - [User Manual](en-us/manual/README.md) · [Quick Start & Install](en-us/manual/quick-start.md) · [Connection, Display & HDR](en-us/manual/connection.md) · [FAQ & Troubleshooting](en-us/manual/faq.md)
  - [Protocols](en-us/protocol/README.md) · [Development](en-us/develop/README.md)

## 目录结构 / Directory Tree

中英文文档在 `zh-cn/` 与 `en-us/` 下保持一比一镜像，由 [`nav.json`](nav.json) 统一声明导航顺序与旧版手册锚点映射。

```text
docs/
├── README.md                              # 双语文档总入口与目录树
├── nav.json                               # 文档站与 MCP 共用的单一导航数据源
├── images/                                # 中英文档共用的界面与工作台截图
├── manual.md                              # 旧版中文单页手册兼容索引
├── manual.en.md                           # 旧版英文单页手册兼容索引
├── zh-cn/                                 # 简体中文文档
│   ├── README.md                          # 中文文档中心总览
│   ├── manual/                            # 使用文档
│   │   ├── README.md                      # 手册导览与主界面
│   │   ├── quick-start.md                 # 快速开始与安装
│   │   ├── connection.md                  # 连接、画面与 HDR
│   │   ├── features/                      # 功能与任务队列
│   │   │   ├── README.md                  # 预设、队列操作、游戏启停与定时推送
│   │   │   ├── daily.md                   # 日常领奖与自动寻路
│   │   │   ├── fishing.md                 # 自动钓鱼（海岸巡逻 / 星空街市 / 鱼塘）
│   │   │   ├── cooking.md                 # 自动做菜
│   │   │   ├── tree-chopping.md           # 自动砍树（白线路线）
│   │   │   ├── resident-assist.md         # 常驻辅助（11 项）
│   │   │   └── workbenches.md             # 内置规划工作台（农作物 / 花朵 / 料理）
│   │   ├── settings.md                    # 设置、主题与更新
│   │   ├── ai-assistant.md                # AI 助手与 MCP 接入
│   │   └── faq.md                         # 常见问题与排障
│   ├── protocol/                          # 协议规范
│   │   ├── README.md                      # 协议规范总览
│   │   ├── interface-schema.md            # Interface 与任务配置
│   │   ├── pipeline-schema.md             # Pipeline 与模型约定
│   │   └── mcp-protocol.md                # MCP 工具协议
│   └── develop/                           # 开发文档
│       ├── README.md                      # 开发者导览
│       ├── architecture.md                # 系统架构
│       ├── build.md                       # 本地构建与打包
│       ├── custom-agent.md                # Agent 扩展开发
│       ├── game-audio.md                  # 游戏音频采集
│       ├── testing-and-ci.md              # 测试、CI 与发布
│       ├── contributing.md                # 参与贡献与 PR 指南
│       ├── non-goals.md                   # 功能永久不予实现声明
│       └── documentation-guidelines.md    # 文档编写规范
└── en-us/                                 # English documentation (1:1 mirror of zh-cn/)
    ├── README.md
    ├── manual/
    ├── protocol/
    └── develop/
```

返回仓库主页：[简体中文](../README.md) · [English](../README.en.md)
