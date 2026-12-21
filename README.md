<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/icons/app/color-dark.svg" width="96" height="96">
  <img src="design/icons/app/color-light.svg" width="96" height="96" alt="M-Weft">
</picture>

# M-Weft（织忆）

> 全称 **MemoWeft**

**纯 Rust 本地优先的个人桌面助手与多设备 AI 工作空间。**  
在你的电脑上直接处理本地文件、终端与浏览器任务，保留可查看、可更正的跨对话长期记忆，并支持多设备协同。

[![Windows 2.0.4](https://img.shields.io/badge/Windows-v2.0.4%20纯%20Rust%20正式版-2563EB?style=flat-square&logo=windows)](https://weftmate.com/downloads/?platform=windows)
[![Android 2.0.1](https://img.shields.io/badge/Android-v2.0.1%20原生版-0EA5E9?style=flat-square&logo=android)](https://weftmate.com/downloads/?platform=android)
[![Official Site](https://img.shields.io/badge/官网-weftmate.com-1F2937?style=flat-square)](https://weftmate.com/)
[![Downloads](https://img.shields.io/badge/下载页-全平台安装包-10B981?style=flat-square)](https://weftmate.com/downloads/?platform=windows)

[下载 Windows 2.0.4](https://weftmate.com/downloads/?platform=windows) · [下载 Android 2.0.1](https://weftmate.com/downloads/?platform=android) · [访问官网](https://weftmate.com/) · [更新记录](https://weftmate.com/changelog/)

</div>

---

## 界面一览

> 截图支持自动适配 GitHub 浅色 / 深色主题。

### 工作室主界面 · 思考过程与执行链路

折叠或展开思考过程与工具步骤，表格、成果清单与输入框缩略图一目了然，底部轻量展示耗时、生成速度与上下文状态。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-workspace-dark.png">
  <img src="docs/images/showcase-workspace-light.png" alt="M-Weft Windows 工作室主界面">
</picture>

<br>

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>长期记忆 · AI 眼中的你</strong><br>
      <sub>记住你的偏好与称呼，随时查看、置顶、更正或彻底忘掉；密码与令牌默认星号遮罩，按需显示。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-memory-dark.png">
        <img src="docs/images/showcase-memory-light.png" alt="M-Weft 长期记忆与密码遮罩界面">
      </picture>
    </td>
    <td width="50%" valign="top">
      <strong>轻量纯 Rust 原生安装器</strong><br>
      <sub>安装包瘦身至约 10 MB（零 Node / 零 Python 运行时），毫秒级冷启动，内置 Ed25519 签名自动更新。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-installer-dark.png">
        <img src="docs/images/showcase-installer-light.png" alt="M-Weft Windows 安装器">
      </picture>
    </td>
  </tr>
</table>

---

## 核心特性

- **纯 Rust 单进程内核**：零 Electron / 零随包 Python，通过 `crates/` + SQLite WAL/FTS5 驱动本地宿主、代理执行、桌面控机、浏览器自动化与长期记忆。
- **开放协议扩展**：原生支持 **MCP（Model Context Protocol）** 与 **`SKILL.md` 技能目录**、持久终端、WinRT OCR 桌面控机与本机 Edge/Chrome CDP 直连，不靠硬编码补丁。
- **可展开的思考与实时执行时间线**：每一步思考过程、文件改动、命令实时流式输出与成果卡片清晰可查，支持随时插话、排队与顶部悬浮胶囊实时监控。
- **跨对话、跨模型的长期记忆**：支持全屏深空 3D 记忆星图与透明查看、置顶、更正或忘掉；敏感凭据通过 Windows DPAPI 加密保护并自动遮罩。
- **本地优先，模型自选**：对话、附件与记忆默认留在你自己的电脑上；不绑模型、不收会员，支持自带云端 API 或本地大模型。

---

## 下载与平台进度

| 端 | 当前状态 | 说明 / 位置 |
|---|---|---|
| **Windows 桌面 + 个人宿主** | **v2.0.1 纯 Rust 正式版已发布** | [下载 `M-Weft-Setup-2.0.1.exe`](https://weftmate.com/downloads/?platform=windows) · 源码：`crates/`、`src/personal-access-ui/` |
| **Android** | **v2.0.1 原生版已发布** | [下载 APK](https://weftmate.com/downloads/?platform=android) · 源码：[apps/android](apps/android/README.md) |
| **iOS / watchOS** | 规划推进中 | [apps/apple](apps/apple/README.md) |
| **云服务（账号 / 连接 / 通知）** | 运行中 | [services/cloud](services/cloud/README.md) |

> 获取安装包也可以前往官网下载页：[weftmate.com/downloads](https://weftmate.com/downloads/?platform=windows)

---

## 文档与开发

- 产品规则：[docs/PRODUCT-RULES.md](docs/PRODUCT-RULES.md)
- 产品愿景：[docs/VISION.md](docs/VISION.md)
- 开发环境与命令：[docs/SETUP.md](docs/SETUP.md)
- 系统架构：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## 许可证

M-Weft 自有代码、二进制、视觉资产和文档遵循本仓库 [LICENSE](LICENSE)；其余开源依赖分别遵循其自身许可证。
