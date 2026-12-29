<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/icons/color-dark.svg" width="88" height="88">
  <img src="assets/icons/color-light.svg" width="88" height="88" alt="M-Weft">
</picture>

# M-Weft

**Local-first pure-Rust personal AI workspace, powered by the open-source [Memoweft](https://github.com/memoweft/MemoWeft) long-term memory engine.**

[![Website](https://img.shields.io/badge/Website-memoweft.com-24292f?style=flat)](https://memoweft.com/)
[![Downloads](https://img.shields.io/badge/Downloads-Windows%20%7C%20Android-0969da?style=flat)](https://memoweft.com/downloads/?platform=windows)
[![Memoweft Engine](https://img.shields.io/badge/Memoweft%203.1.3-MIT%20Open%20Source%20·%2092.8%25%20LongMemEval--S-1a7f37?style=flat)](https://github.com/memoweft/MemoWeft)

[Downloads](https://memoweft.com/downloads/?platform=windows) · [Memoweft Open-Source Engine (MIT)](https://github.com/memoweft/MemoWeft) · [Changelog](https://memoweft.com/changelog/) · [Issue Tracker](https://github.com/memoweft/M-Weft/issues) · [简体中文](./README.md)

</div>

M-Weft combines local file operations, persistent terminal execution, browser automation, native desktop control, and cross-session long-term memory in a single pure-Rust host process (zero Electron, zero bundled Python). Conversations, attachments, and memories stay on your own machine by default. Bring any OpenAI/Anthropic-compatible API or local LLM, and pair your phone seamlessly over LAN or encrypted relay.

> **Open-source boundary**: This repository is the official **product showcase, release portal, and issue tracker for M-Weft** (the desktop and mobile apps are proprietary and maintained privately). The underlying pure-Rust long-term memory engine and standalone MCP server are fully open-sourced under the **MIT License** at **[`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft)**.

---

## Screenshots

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/images/showcase-workspace-dark.png">
  <img src="assets/images/showcase-workspace-light.png" alt="M-Weft Windows Workspace">
</picture>

<br>

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Inspectable, Correctable Long-Term Memory</strong><br>
      <sub>Explore your memory graph in 3D, audit sources, correct or forget memories anytime; credentials are encrypted via Windows DPAPI and masked by default.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/images/showcase-memory-dark.png">
        <img src="assets/images/showcase-memory-light.png" alt="M-Weft Long-Term Memory">
      </picture>
    </td>
    <td width="50%" valign="top">
      <strong>Lightweight Native Pure-Rust Installer</strong><br>
      <sub>Zero Node/Python runtime overhead, instant startup, Ed25519-signed binary delta auto-updates.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/images/showcase-installer-dark.png">
        <img src="assets/images/showcase-installer-light.png" alt="M-Weft Windows Installer">
      </picture>
    </td>
  </tr>
</table>

---

## Built-In Memoweft 3.1.3 Memory Engine

Powered by the MIT-licensed pure-Rust **Memoweft** engine (`SQLite WAL/FTS5 + local 300M CPU ONNX`): **0 write-time LLM calls** on the default evidence layer, scoring **92.0% Standard / 92.8% Deep Recall** on all 500 questions of `LongMemEval-S` using the official protocol and verbatim `gpt-4o-2024-08-06` judge. Full Rust source, per-question predictions, and reproducible evaluation scripts are published in [`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/images/memoweft-3.1.3-longmemeval-dark.svg">
    <img src="assets/images/memoweft-3.1.3-longmemeval-light.svg" alt="Memoweft 3.1.3 LongMemEval-S 500/500 Benchmark" width="840">
  </picture>
</p>

---

## Platforms & Downloads

| Platform | Status | Download / Source |
| :--- | :--- | :--- |
| **Windows (Pure-Rust Desktop + Host)** | Stable | [Download Installer](https://memoweft.com/downloads/?platform=windows) |
| **Android (Native Jetpack Compose)** | Stable | [Download APK](https://memoweft.com/downloads/?platform=android) |
| **iOS / macOS** | In active development | [Changelog](https://memoweft.com/changelog/) |
| **Memoweft Engine & MCP Server** | **MIT Open Source** (`npx -y memoweft-mcp`) | [`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft) |

---

## Feedback & Issues

Found a bug or have a feature request? Open an [Issue](https://github.com/memoweft/M-Weft/issues) (please strip API keys, tokens, and private paths before posting).

## License

M-Weft application binaries, visual assets, and documentation are proprietary under [LICENSE](LICENSE). The open-source **Memoweft** memory engine is MIT-licensed at [`memoweft/MemoWeft`](https://github.com/memoweft/MemoWeft).
