# 开发环境与构建指南

## 1. 环境要求

- **Rust（stable）** + MSVC Build Tools（Windows）
- **Node 24**：仅用于仓库卫生检查、设计令牌生成、官网构建与 Windows NSIS 发版签名脚本（主程序运行时**零 Node / 零 Python**）
- **JDK 17 + Android SDK 35**（仅构建 Android 端时需要）

## 2. 常用开发与验证命令

```powershell
# Rust 全工作区检查与单元测试（PR / main 必过门禁）
cargo check --workspace
cargo test --workspace

# 编译并运行 Windows 纯 Rust 桌面端（Release）
cargo build --release -p weft-desktop

# 无头冷启动自检（校验健康接口、认证、记忆星图与前端托管）
.\target\release\mweft.exe --headless-check

# 公开仓库卫生与断链检查
npm run hygiene

# 设计令牌一致性检查与官网构建
npm run tokens:check
npm run site:build
```

## 3. Windows 纯 Rust 安装包打包与签名

使用 [build-rust-windows-release.mjs](../scripts/release/build-rust-windows-release.mjs) 和 [mweft-rust.nsi](../scripts/release/mweft-rust.nsi) 生成约 10 MB 的自包含单用户 NSIS 安装包、`latest.yml` 与 Ed25519 签名 `manifest-app.json`（兼容旧版 1.3.1 原地看门狗升级与 2.x 原生自动更新）：

```powershell
$env:WEFTMATE_UPDATE_PRIVATE_KEY_PATH = '<ed25519-private.pem>'
node scripts/release/build-rust-windows-release.mjs `
  --version 2.0.0 `
  --channel stable `
  --exe <path-to-mweft.exe> `
  --output <output-dir> `
  --notesFile <release-notes.txt>
```

## 4. 各端入口

- **Android**：见 [apps/android/README.md](../apps/android/README.md)，单测运行 `cd apps/android && ./gradlew :app:testDebugUnitTest`
- **Apple（iOS / watchOS）**：见 [apps/apple/README.md](../apps/apple/README.md)
- **云服务（`services/cloud`）**：独立锁文件部署，见 [services/cloud/deploy/README.md](../services/cloud/deploy/README.md)

## 5. 数据与安全规范

- 本机运行数据、模型配置、密钥与构建缓存统一留在仓库外，不进入 Git。
- 所有外部服务、长尾格式与网页自动化统一通过 **MCP 协议 + `SKILL.md` 目录 + 通用控制内核** 扩展，禁止为单一站点或软件在 `weft-agent` 中硬编码分支。
- 仓库公开，严禁在源码、日志或文档中提交真实个人路径、私钥、令牌或真实记忆正文。
