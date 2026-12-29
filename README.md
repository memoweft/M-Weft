<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/icons/color-dark.svg" width="88" height="88">
  <img src="assets/icons/color-light.svg" width="88" height="88" alt="M-Weft">
</picture>

# M-Weft（织忆）

**纯 Rust 本地优先的个人桌面 AI 工作空间，内置开源 [Memoweft](https://github.com/memoweft/MemoWeft) 长期记忆引擎。**

[![Website](https://img.shields.io/badge/官网-memoweft.com-24292f?style=flat)](https://memoweft.com/)
[![Downloads](https://img.shields.io/badge/下载-Windows%20%7C%20Android-0969da?style=flat)](https://memoweft.com/downloads/?platform=windows)
[![Memoweft Engine](https://img.shields.io/badge/Memoweft%203.1.3-MIT%20开源%20·%2092.8%25%20LongMemEval--S-1a7f37?style=flat)](https://github.com/memoweft/MemoWeft)

[下载安装包](https://memoweft.com/downloads/?platform=windows) · [Memoweft 开源记忆引擎（MIT）](https://github.com/memoweft/MemoWeft) · [更新记录](https://memoweft.com/changelog/) · [反馈问题](https://github.com/memoweft/M-Weft/issues) · [English](./README.en.md)

</div>

M-Weft 将本地文件操作、持久终端、浏览器自动化、桌面控机与跨对话长期记忆整合在同一个纯 Rust 本地宿主进程中（零 Electron、零随包 Python）。对话、附件与记忆默认留在用户本机，不绑定模型、不收会员，支持自带云端 API 或本地大模型，并支持手机端局域网直连或加密中继协同。

> **开源边界说明**：本仓库为 **M-Weft 产品官方发布、文档与问题反馈入口**（应用本体为专有软件，源码在私有仓库维护）；驱动 M-Weft 的纯 Rust 长期记忆引擎与独立 MCP Server 已按 **MIT 协议** 完整开源于 **[`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft)**。

---

## 界面一览

> 截图自动适配 GitHub 浅色 / 深色主题。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/images/showcase-workspace-dark.png">
  <img src="assets/images/showcase-workspace-light.png" alt="M-Weft Windows 工作室主界面">
</picture>

<br>

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>长期记忆 · 可查看、可更正、可彻底遗忘</strong><br>
      <sub>支持全屏深空 3D 记忆星图与透明检索回溯；敏感凭据通过 Windows DPAPI 加密保存并默认遮罩。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/images/showcase-memory-dark.png">
        <img src="assets/images/showcase-memory-light.png" alt="M-Weft 长期记忆与密码遮罩界面">
      </picture>
    </td>
    <td width="50%" valign="top">
      <strong>轻量纯 Rust 原生安装器</strong><br>
      <sub>无 Node / Python 运行时负担，毫秒级冷启动，内置 Ed25519 签名与二进制增量自动更新。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/images/showcase-installer-dark.png">
        <img src="assets/images/showcase-installer-light.png" alt="M-Weft Windows 安装器">
      </picture>
    </td>
  </tr>
</table>

---

## 核心特性

- **纯 Rust 本地单进程内核**：零 Electron / 零随包 Python，通过 SQLite WAL/FTS5 驱动本地宿主、代理执行、持久终端、WinRT OCR 桌面控机与本机浏览器接管。
- **开放协议扩展**：原生支持 **MCP（Model Context Protocol）** 与 **`SKILL.md` 技能目录**，不靠脆弱的站点硬编码补丁。
- **可追溯的执行过程与随时插话**：每一步思考过程、文件改动、命令实时输出与成果卡片清晰可查，支持运行中随时引导、排队与悬浮胶囊接管。
- **内置 Memoweft 3.1.3 长期记忆引擎**：原话证据层默认 **0 次写入 LLM 调用**，LongMemEval-S 500 题官方协议实测 **92.0% Standard / 92.8% Deep Recall**（完整 Rust 源码、逐题预测与复现脚本见 [`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft)）。
- **本地优先，模型自选**：支持任意 OpenAI / Anthropic 兼容云端 API 或 Ollama / llama.cpp 本地模型；隐私分级与敏感信息自动隔离。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/images/memoweft-3.1.3-longmemeval-dark.svg">
    <img src="assets/images/memoweft-3.1.3-longmemeval-light.svg" alt="Memoweft 3.1.3 LongMemEval-S 500/500 评测柱状图" width="840">
  </picture>
</p>

---

## 平台与下载

| 平台 | 当前状态 | 获取方式 |
| :--- | :--- | :--- |
| **Windows（纯 Rust 桌面端 + 个人宿主）** | 正式版持续更新 | [官网下载安装器](https://memoweft.com/downloads/?platform=windows) |
| **Android（Jetpack Compose 原生端）** | 正式版持续更新 | [官网下载 APK](https://memoweft.com/downloads/?platform=android) |
| **iOS / macOS** | 内测迭代中 | 见 [更新记录](https://memoweft.com/changelog/) |
| **Memoweft 记忆引擎 & MCP Server** | **MIT 开源**（`npx -y memoweft-mcp`） | [`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft) |

---

## 问题反馈

使用 M-Weft 过程中遇到 Bug 或有体验建议，欢迎直接在本仓库提交 [Issue](https://github.com/memoweft/M-Weft/issues)（提交前请确认已移除个人密钥、API Key 与私人路径）。

## 许可证

M-Weft 客户端二进制、视觉资产与品牌文档受 [LICENSE](LICENSE) 专有许可约束；开源记忆引擎 **Memoweft** 遵循 MIT 许可，见 [`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft)。
