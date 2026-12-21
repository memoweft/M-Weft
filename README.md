<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/icons/app/color-dark.svg" width="96" height="96">
  <img src="design/icons/app/color-light.svg" width="96" height="96" alt="M-Weft">
</picture>

# M-Weft（织忆）

> 全称 **MemoWeft**

**本地优先的个人桌面助手。**  
在你的电脑上直接处理本地文件与任务，保留可查看、可更正的跨对话长期记忆，并支持多设备协同。

[![Windows 2.0.0](https://img.shields.io/badge/Windows-v2.0.0%20正式版-2563EB?style=flat-square&logo=windows)](https://github.com/memoweft/weftmate/releases/tag/v2.0.0)
[![Android 1.7.0](https://img.shields.io/badge/Android-v1.7.0%20预览版-0EA5E9?style=flat-square&logo=android)](https://weftmate.com/downloads/?platform=android)
[![Official Site](https://img.shields.io/badge/官网-weftmate.com-1F2937?style=flat-square)](https://weftmate.com/)
[![Downloads](https://img.shields.io/badge/下载页-全平台安装包-10B981?style=flat-square)](https://weftmate.com/downloads/?platform=windows)

[下载 Windows 2.0.0](https://weftmate.com/downloads/?platform=windows) · [下载 Android 1.7.0](https://weftmate.com/downloads/?platform=android) · [访问官网](https://weftmate.com/) · [更新记录](https://weftmate.com/changelog/)

</div>

---

## 界面一览

> 截图支持自动适配 GitHub 浅色 / 深色主题。

### 工作室主界面 · 思考过程与执行链路

折叠或展开思考过程与工具步骤，表格、成果清单与输入框缩略图一目了然，底部轻量展示耗时、缓存命中与上下文状态。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-workspace-dark.png">
  <img src="docs/images/showcase-workspace-light.png" alt="M-Weft Windows 1.0.0 工作室主界面">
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
      <strong>原生 Windows 1.0.0 安装器</strong><br>
      <sub>圆角无边框设计与零闪烁进度，支持自定义路径、桌面快捷方式与开机自启，安装完成一键直达工作室。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase-installer-dark.png">
        <img src="docs/images/showcase-installer-light.png" alt="M-Weft Windows 1.0.0 原生安装器">
      </picture>
    </td>
  </tr>
</table>

---

## 核心特性

- **真正替你把事做完**：不止聊天——读取本地文件、执行命令、生成报告、自动整理，支持随时打断、排队续发与独立受控浏览器窗口。
- **可展开的思考与工具时间线**：每一步思考过程、文件改动、命令输出与成果卡片都清晰可查，不隐藏、不截断。
- **跨对话、跨模型的长期记忆**：在「AI 眼中的你」里透明查看、置顶、更正或忘掉记忆；敏感凭据自动星号遮罩，由你决定是否查看。
- **本地优先，模型自选**：对话、附件与记忆主要留在你自己的电脑上；不绑模型、不收会员，支持自带 API 或本地模型。
- **浅色与深色双主题**：配套统一图标体系与可折叠三栏布局。

---

## 下载与平台进度

| 端 | 当前状态 | 说明 / 位置 |
|---|---|---|
| **Windows 桌面 + 个人宿主** | **v2.0.0 正式版已发布** | [下载 `M-Weft-Setup-2.0.0.exe`](https://weftmate.com/downloads/?platform=windows) · [GitHub Release](https://github.com/memoweft/M-Weft/releases/tag/v2.0.0) · 源码：`crates/` / `src/` |
| **Android** | **v1.7.0 预览版已发布** | [下载 APK](https://weftmate.com/downloads/?platform=android) · 源码：[apps/android](apps/android/README.md) |
| **macOS / iOS / watchOS** | 规划推进中 | [apps/apple](apps/apple/README.md) |
| **云服务（账号 / 连接 / 通知）** | 运行中 | [services/cloud](services/cloud/README.md) |

> 获取安装包也可以前往官网下载页：[weftmate.com/downloads](https://weftmate.com/downloads/?platform=windows)

---

## 文档与开发

- 产品规则：[docs/PRODUCT-RULES.md](docs/PRODUCT-RULES.md)
- 产品愿景：[docs/VISION.md](docs/VISION.md)
- 开发环境与命令：[docs/SETUP.md](docs/SETUP.md)
- 系统架构：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

依赖：DSH（对话与工具运行时，`vendor/dsh-runtime`）、MemoWeft（长期记忆）、WeftMod（设备能力扩展）。

## 许可证

M-Weft 自有代码、二进制、视觉资产和文档遵循本仓库 [LICENSE](LICENSE)；DSH、MemoWeft、WeftMod 及其他依赖分别遵循其自身许可证。
