# M-Weft 2.0 架构与模块地图

M-Weft（织忆 / MemoWeft）采用 **纯 Rust 单进程宿主内核 + 原生跨端客户端** 架构，已彻底退役旧版 Electron / Node / DSH / 随包 Python 后端。

## 1. 整体分层

```mermaid
flowchart TD
    WIN[Windows / macOS Tauri 2 桌面壳] --> HOST[weft-host Axum HTTP/SSE/WS]
    AND[Android Jetpack Compose 原生客户端] --> HOST
    IOS[iOS / watchOS SwiftUI 原生客户端] --> HOST
    HOST --> AGENT[weft-agent 多轮代理 / MCP / Skills]
    HOST --> MEM[weft-memory 检索 / 3D 星图 / 整合]
    AGENT --> PILOT[weft-pilot Win32 / OCR / PTY / 浏览器 CDP]
    MEM --> DB[weft-storage SQLite WAL + FTS5]
    HOST --> CORE[weft-core DPAPI 密钥库 / 状态机 / 脱敏]
    WIN --> UPD[weft-updater Ed25519 签名更新器]
```

## 2. Rust 工作区（`crates/`）

| Crate | 路径 | 职责 |
|---|---|---|
| `weft-desktop` | [crates/weft-desktop](../crates/weft-desktop/Cargo.toml) | Tauri 2 原生窗口、托盘、悬浮胶囊、快捷键、Ed25519 自动更新与旧版 1.3.1 升级看门狗桥接 |
| `weft-host` | [crates/weft-host](../crates/weft-host/Cargo.toml) | 本地个人宿主 HTTP/SSE/WS 服务（`/personal/v1/*`）、静态界面托管、手机桥接、语音 TTS/STT |
| `weft-agent` | [crates/weft-agent](../crates/weft-agent/Cargo.toml) | 通用推理与工具执行引擎：MCP 客户端、`SKILL.md` 技能目录、上下文自动压缩、12 步阶段汇报与命令实时尾行流 |
| `weft-pilot` | [crates/weft-pilot](../crates/weft-pilot/Cargo.toml) | 原生桌面控制（Win32 截屏/输入、WinRT OCR、元素 Diff）、持久 ConPTY 终端与本机 Edge/Chrome CDP 浏览器控制 |
| `weft-memory` | [crates/weft-memory](../crates/weft-memory/Cargo.toml) | 长期记忆提取、语义/FTS5 混合检索、3D 深空记忆星图布局与敏感凭据隔离 |
| `weft-storage` | [crates/weft-storage](../crates/weft-storage/Cargo.toml) | SQLite WAL + FTS5 单文件本地主库（`mweft.db`），零外部数据库依赖 |
| `weft-core` | [crates/weft-core](../crates/weft-core/Cargo.toml) | 跨端共享核心：回合协调状态机、质量过滤、密钥脱敏与 Windows DPAPI 持久化加密库 |
| `weft-updater` | [crates/weft-updater](../crates/weft-updater/Cargo.toml) | Ed25519 签名清单验签（与 [manifest.mjs](../scripts/release/manifest.mjs) 逐字节兼容）、SemVer 比较与差分补丁校验 |
| `weft-mobile-ffi` | [crates/weft-mobile-ffi](../crates/weft-mobile-ffi/Cargo.toml) | 面向 Android / Apple 的原生 FFI 共享内核边界 |

## 3. 前端与跨端

| 端 | 路径 | 说明 |
|---|---|---|
| 桌面与远程网页界面 | [src/personal-access-ui](../src/personal-access-ui/) · [src/ui-core](../src/ui-core/) | 由 `weft-host` 直接托管静态资源，设计令牌由 [design/tokens](../design/tokens/) 生成 |
| Android 原生 | [apps/android](../apps/android/README.md) | 纯 Jetpack Compose 客户端（零 WebView），对接 `/personal/v1/*` 与独立离线模式 |
| Apple 原生 | [apps/apple](../apps/apple/README.md) | SwiftUI 客户端（iPhone / watchOS）与共享 `WeftMateCore` Swift 包 |
| 云服务 | [services/cloud](../services/cloud/README.md) | 账号 OIDC、设备目录、frp 加密中继与 E2EE 密文备份（独立 Node 24 服务） |
| 官网与发布 | [site](../site/) · [scripts/release](../scripts/release/) | 静态官网构建与 Windows NSIS 纯 Rust 签名发版脚本 |
