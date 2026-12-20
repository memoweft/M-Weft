# M-Weft Rust Architecture Rewrite — Full Migration, Benchmark & Stability Report

- **Branch**: `refactor/rust-architecture` (isolated worktree; `main` untouched at `ddf798373`)
- **Baseline**: M-Weft `v1.3.1` (Electron + Node.js + Python `memory-runtime` + Python `win_executor`)
- **Target**: M-Weft `v2.0.0-alpha.1` (12-crate pure-Rust workspace + Tauri 2 Windows shell; **0 Node.js, 0 Python**)
- **Toolchain**: `rustc 1.100.1` (`stable-x86_64-pc-windows-msvc`), `--release` (`opt-level = 3`, `lto = "thin"`, `codegen-units = 1`, `strip = "symbols"`, `panic = "unwind"` for FFI/Axum fault isolation)
- **Test Verification**: All **14/14** workspace unit & HTTP integration tests passed with **0 compiler warnings** (`cargo test --workspace`).

---

## 1. Full Workspace Architecture (12 Crates)

| Crate | Release Artifact Size | Role | Replaces |
|---|---:|---|---|
| `weft-core` | lib | Shared domain core: secret/subscription masking, quality gate, portrait normalization, Ebbinghaus retention, inverted-index link graph, non-deadlocking `TurnCoordinator`, ChaCha20Poly1305 & Ed25519 | Scattered JS/TS + Kotlin domain logic |
| `weft-storage` | lib | Unified SQLite WAL + FTS5 schema (16 tables) + lossless v1.3.1 JSON importer + `PRAGMA quick_check` | Fragmented JSON files + Python SQLite |
| `weft-memory` | lib | Full three-layer memory engine (Profile / Episode / Task), FTS5 + CJK search, `/sphere`, auto-healing portrait, idle consolidator, cleanup queue | 298 MB Python `memory-runtime` + Node `personal-memory` |
| `weft-pilot` | lib | Native Win32 DPI-aware GDI BitBlt capture, COM `IUIAutomationCacheRequest` tree walker, `SendInput`, window focus, `portable-pty` ConPTY | Python `win_executor` + `node-pty` |
| `weft-agent` | lib | Pure-Rust Agent loop: OpenAI/Anthropic SSE streaming, instant `watch::channel` cancel, mid-run steer injection, native tools | Node.js DSH runtime |
| `weft-updater` | lib | Ed25519 signed manifest verification + streaming `WMDELTA1` binary delta patcher | Node updater scripts |
| `weft-host` | `weft-host.exe` **10.71 MiB** *(5.00 MiB w/ abort)* | Full Axum 0.8 HTTP + WS local personal host: Auth, Status, Sessions/Chats/Timeline, Commands, Models, Settings, Projects/Files, Memory, Pilot, Phone Bridge, Health, Sync, Zero-Node UI Server | Node `personal-access` + `personal-host` |
| `weft-desktop` | `weft-desktop.exe` **18.47 MiB** *(10.85 MiB w/ abort)* | Tauri 2 Windows shell embedding `weft-host` in-process, mounting full `personal-access-ui` + `window.weftmateDesktop` preload bridge | Electron + Chromium + Node |
| `weft-cloud` | `weft-cloud.exe` **4.33 MiB** | Pure-Rust Cloud server (`/healthz`, accounts/profiles, multi-host registry & heartbeats, E2EE chunked backups, offline tasks, push tokens, feedback) | Node `services/cloud` (30 files) |
| `weft-mobile-ffi` | `weft_mobile_ffi.dll` **3.79 MiB** | Panic-isolated C-ABI shared library (`weft_mobile_ffi.h`) + Android Kotlin facade (`WeftRustCore.kt`) | Shared mobile core |
| `weft-bench` | `weft-bench.exe` **10.55 MiB** | Automated A/B benchmark suite | — |
| `weft-stress` | `weft-stress.exe` **11.14 MiB** | Automated stability, GDI/COM leak, SQLite concurrency, chaos & HTTP/Bridge/Cloud stress suite | — |

---

## 2. Measured A/B Performance Comparison (Same Machine)

| Metric | `v1.3.1` (Node / Electron / Python) | Rust `v2.0.0-alpha.1` | Result |
|---|---:|---:|---|
| **Unpacked Desktop Footprint** | **448.5 MiB** (+ 298 MB Python `memory-runtime`; **378.0 MiB** installer) | **34.61 MiB** (`weft-desktop.exe` 18.47 MiB w/ unwind + static UI 16.14 MiB; **26.99 MiB** w/ `panic=abort`) | **-92.3% to -94.0% (~13–16.6× smaller)** |
| **Idle Backend Host Memory** | **101.40 MiB** bare Node (+ **55.74 MiB** Python pilot = **157.14 MiB** before Electron) | Standalone `weft-host.exe`: **9.59 MiB WS / 2.74 MiB Private**; Live GUI `weft-desktop.exe`: **32.94 MiB WS / 7.13 MiB Private** | **-90.5% vs bare Node** |
| **300 Durable Memory Writes** | **2,441.73 ms** (Node JSON atomic writes) | **89.00 ms** (SQLite WAL + FTS5 per-write tx, median of 3) | **27.4× faster** |
| **300-Item Memory Link Graph** | **82.99 ms** (JS O(N²)) | **6.07 ms** (Rust inverted index, median of 3) | **13.7× faster** |
| **100 Indexed Memory Searches** | *(No FTS index in v1.3.1 JSON layer)* | **4.21 ms avg / 9.90 ms P95** | Sub-5 ms recall |
| **300-Item `/sphere` Live HTTP** | *(JSON parse + O(N²) + portrait)* | **43.34 ms** | Ready within 2–3 frames |
| **Desktop Host Cold Boot → HTTP 200** | Multi-second (Electron + Node + Python) | **4.02 ms** embedded / **20.62 ms** `weft-desktop.exe` cold process (`uiMounted: true`, full probe 23.60 ms) | **>100× faster** |
| **Desktop Pilot: 1280×720 JPEG Capture** | **133.24 ms** warm import (**910.08 ms** cold) + **34.47 ms** avg | **0 ms** Python import + **24.87 ms** avg (min **20.17 ms**) | **1.39× faster steady; zero Python startup** |
| **Desktop Pilot: Foreground UIA (80 nodes)** | **176.70 ms** first init + **47.91 ms** avg (+55.74 MiB child) | **0 ms** child spawn + **34.40 ms** avg (80 real nodes via COM `CacheRequest`) | **1.39× faster; zero child processes** |
| **3,000 Secret Masks** | **3.28 ms** (V8 JIT) | **5.45 ms** (Rust Unicode `regex`) | Both ~0.0018 ms/call |
| **300 Retention Refreshes** | **1.20 ms** (V8 JIT) | **5.50 ms** (RFC3339 + secret guard + title) | Both <6 ms total |

---

## 3. Automated Stability, Leak & Chaos Stress Results (`weft-stress.exe`)

Executed in `--release` on Windows (total elapsed: **8.64 s**, overall **`passed: true`**):

| Stress Suite | Workload | Key Measurements | Status |
|---|---|---|---:|
| **Win32 GDI & COM UIA Leak Test** | 200× 1280×720 JPEG captures + 120× 60-node COM UIA observations | `capturesOk=200/200`, `uiaOk=120/120`, **`gdiDelta=0`**, **`userDelta=0`**, **`handleDelta=0`** (`232 → 232`), `privateDelta=+380 KiB` | **PASS** |
| **SQLite WAL Concurrency & Integrity** | 8 parallel threads × 100 mixed writes/FTS5/episodes/sphere (800 ops) + close/reopen `PRAGMA quick_check` | `errors=0`, `integrityOk=true`, `668.09 ms` | **PASS** |
| **Agent `TurnCoordinator` Chaos** | 2,000 randomized transitions (`start_run`, `enqueue`, `steer`, `promote`, `cancel`, `finish_run`) | `deadlocks=0`, `invariantViolations=0`, `finalPhase=Idle` | **PASS** |
| **HTTP + Phone Bridge + Cloud Stress** | 200 concurrent HTTP requests + 20 Phone Bridge long-poll round-trips + 8-chunk Cloud E2EE backup | `failedRequests=0/220`, `phoneBridgeRoundtripsOk=20/20`, `cloudBackupOk=true`, P50 **12.91 ms**, P95 **21.05 ms**, P99 **22.09 ms**, `123.87 ms` total | **PASS** |

*Real bug caught & fixed during stress testing*: The first `weft-stress` run caught a Tokio `Notify` stale-permit wakeup race in `PhoneBridge::poll` (2 of 20 polls woke early on a leftover permit and returned empty). Fixed with a deadline-bounded re-check loop; re-run improved elapsed time from `10,150 ms` to `123.87 ms` with `20/20` (100%) round-trip success.

---

## 4. Real-Machine Live Verification Results (Windows)

Launched the actual Release `weft-desktop.exe` GUI against real `src/personal-access-ui` + `src/ui-core` on this machine:

1. **Real GUI Window & Memory**: Window created cleanly (`MainWindowTitle = "M-Weft · 织忆 (Rust)"`, `HasExited = False`); desktop process used **32.94 MiB Working Set / 7.13 MiB Private / 356 handles**.
2. **Zero-404 Full Frontend Asset Audit**: All **193 / 193** `<script>` and `<link>` assets referenced by `src/personal-access-ui/index.html` returned HTTP 200 directly from `weft-host` (0 missing).
3. **Live Rendered WebView2 UIA Inspection**: Calling live `GET /personal/v1/pilot/observe` captured **25 accessible UI controls** directly inside the rendered `M-Weft · 织忆 (Rust)` WebView2 document (`切换会话侧栏`, `新对话`, `输出与来源`, `打开工作面板`, `搜索`, `通知与提醒`), proving automatic local auth + full assistant workspace render.
4. **Abrupt Kill (`kill -9`) & SQLite WAL Recovery**: Created a pinned manual memory + new chat session + sent message (4 durable events + 1 timeline episode), forcefully killed `weft-desktop.exe`, restarted on the same `--data-dir`, and verified **100% recovery** (`RecoveredSphereItems=1`, `RecoveredEpisodes=1`, `RecoveredEvents=4`, `RecoveredSessions=2`).

### What Has NOT Yet Been Live-Tested (Honest Gaps)
- **Physical Android phone USB / LAN live pairing**: No Android device was attached via `adb devices` during this run; Android Phone Bridge was verified via live local HTTP long-poll simulation (20/20) and `weft-mobile-ffi` C-ABI unit tests (`aarch64-linux-android` NDK `.so` cross-compilation requires installing Android NDK via `sdkmanager`).
- **Real external LLM API streaming & multi-hour soak**: Live OpenAI/Anthropic streaming calls with real API keys and 24-hour unattended desktop soak have not yet been executed; offline/local chat turn loop and instant cancellation were verified end-to-end.
- **Native Tauri NSIS/MSIX installer bundle**: Verified unpacked Release executables; signed installer packaging is deferred until user acceptance of the Rust branch.
