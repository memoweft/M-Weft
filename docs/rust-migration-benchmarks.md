# M-Weft Rust Architecture Rewrite — Measured A/B Benchmark Report

- **Branch**: `refactor/rust-architecture` (isolated worktree, `main` untouched at `ddf798373`)
- **Baseline**: M-Weft `v1.3.1` (Electron + Node.js + Python `memory-runtime` + Python `win_executor`)
- **Target**: M-Weft `v2.0.0-alpha.1` (100% Pure Rust backend workspace + Tauri 2 Windows shell; **0 Node.js, 0 Python**)
- **Toolchain**: `rustc 1.100.1` (`stable-x86_64-pc-windows-msvc`), `--release` (`opt-level = 3`, `lto = "thin"`, `codegen-units = 1`, `strip = "symbols"`, `panic = "abort"`)
- **Verification**: All 11 workspace unit & live HTTP integration tests passed with 0 compiler warnings (`cargo test --workspace`), plus `weft-desktop.exe --headless-check` verified live HTTP 200 on `/personal/v1/health` and `/personal/v1/memory/sphere`.

---

## 1. Crate Architecture Implemented (Phase 0–3)

| Crate | Role | Replaces |
|---|---|---|
| `weft-core` | Shared domain core: secret/subscription masking, quality gate, portrait normalization, Ebbinghaus retention, inverted-index link graph, non-deadlocking `TurnCoordinator`, ChaCha20Poly1305 & Ed25519 crypto | Scattered JS/TS + Kotlin domain logic |
| `weft-storage` | SQLite WAL + FTS5 schema & lossless v1.3.1 JSON importer | Multi-file JSON read/write + legacy Python SQLite |
| `weft-memory` | Full three-layer memory engine (Profile / Episode / Task), FTS5 + CJK search, `/sphere` builder, auto-healing portrait, idle consolidator, cleanup queue, Markdown export | 298 MB Python `memory-runtime` + Node `personal-memory` |
| `weft-pilot` | Native Win32 DPI-aware GDI BitBlt capture, COM `IUIAutomationCacheRequest` tree walker, `SendInput` mouse/Unicode/hotkey, window focus, `portable-pty` ConPTY | Python `win_executor` (`driver_win.py`, `uia_tree.py`, `dirty_frame.py`) + `node-pty` |
| `weft-agent` | Pure-Rust Agent loop: OpenAI/Anthropic SSE streaming, instant `watch::channel` cancel, mid-run steer injection, native tools (`read_file`, `search_files`, `run_command`, memory & desktop pilot tools) | Node.js DSH runtime |
| `weft-updater` | Ed25519 signed manifest verification + streaming `WMDELTA1` binary delta patcher | Node updater scripts |
| `weft-host` | Axum 0.8 HTTP + WebSocket local personal host serving `/personal/v1/*` and static `/personal/v1/ui/*` | Node `personal-host` |
| `weft-desktop` | Tauri 2 Windows desktop shell embedding `weft-host` in-process (uses Windows WebView2) | Electron + bundled Chromium + Node |
| `weft-bench` | Reproducible A/B benchmark harness with real Win32 `GetProcessMemoryInfo` RSS measurement | — |

---

## 2. Measured A/B Performance Comparison (Same Machine)

All Rust metrics below are the **median of 3 consecutive `--release` runs** of `weft-bench.exe`, standalone `weft-host.exe`, and `weft-desktop.exe --headless-check`.

| Metric | `v1.3.1` (Node / Electron / Python) | Rust `v2.0.0-alpha.1` | Result |
|---|---:|---:|---|
| **Unpacked App Footprint** | **448.5 MiB** (470.3 MB unpacked + 298 MB Python `memory-runtime`; **378.0 MiB** installer) | **26.99 MiB** (`weft-desktop.exe` **10.85 MiB** + static UI assets **16.14 MiB**; standalone `weft-host.exe` **5.00 MiB**) | **-94.0% (~16.6× smaller)** |
| **Idle Backend Memory (Working Set / Private)** | **101.40 MiB** bare Node RSS (+ **55.74 MiB** Python `win_executor` = **157.14 MiB** before Electron/Chromium) | **`weft-host.exe`: 9.59 MiB WS / 2.74 MiB Private** (loaded `weft-bench` w/ 300 memories + HTTP + GDI + UIA: **34.58 MiB WS / 12.45 MiB Private**) | **-90.5% vs bare Node (~10.6× less); ~16.4× less vs Node+Python** |
| **300 Durable Memory Writes** | **2,441.73 ms** (Node atomic JSON writes) | **89.00 ms** (SQLite WAL + FTS5 index, durable per-write tx) | **27.4× faster** |
| **300-Item Memory Link Graph** | **82.99 ms** (JS O(N²)) | **6.07 ms** (Rust inverted index) | **13.7× faster** |
| **100 Indexed Memory Searches (FTS5 + CJK)** | *(No FTS index in v1.3.1 JSON layer)* | **4.21 ms avg / 9.90 ms P95** | Sub-5 ms indexed recall |
| **300-Item `/sphere` Live HTTP Request** | *(JSON parse + O(N²) links + portrait)* | **43.34 ms** (SQLite + links + portrait + stats + JSON) | Ready in 1 frame budget |
| **Backend Boot → HTTP 200 `/health`** | Multi-second (Electron + Node + Python spawn) | **4.02 ms** (embedded `weft-host`) / **21.47 ms** (`weft-desktop.exe` cold process → `/health` + `/sphere` in **22.82 ms**) | **>100× faster** |
| **Desktop Pilot: 1280×720 JPEG Q80 Capture** | **133.24 ms** warm import (**910.08 ms** cold) + **34.47 ms** avg (min 24.01 ms) | **0 ms** Python import + **24.87 ms** avg (min **20.17 ms**) | **1.39× faster steady; zero Python startup** |
| **Desktop Pilot: Foreground UIA Tree (80 nodes)** | **176.70 ms** first init + **47.91 ms** steady avg (+55.74 MiB Python process) | **0 ms** child spawn + **34.40 ms** steady avg (80 real nodes via COM `CacheRequest`) | **1.39× faster; zero child processes** |
| **3,000 Secret Masks (`mask_secret_text`)** | **3.28 ms** (V8 JIT) | **5.45 ms** (Rust `regex` Unicode engine) | Both ~0.0018 ms/call; V8 slightly faster on pure regex micro-loop |
| **300 Retention Refreshes** | **1.20 ms** (V8 JIT) | **5.50 ms** (RFC3339 parse + secret guard + star title) | Both <6 ms total |

---

## 3. Raw Rust Release Runs (`weft-bench.exe`)

| Run | `add300ManualSqliteMs` | `linkGraph300Ms` | `search100AvgMs` | `sphere300HttpMs` | `hostBootToHealthMs` | `pilotCaptureAvgMs` | `pilotUiaAvgMs` (nodes) | Working Set / Private |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Run 1 | 89.01 ms | 5.65 ms | 4.13 ms | 45.13 ms | 4.01 ms | 24.87 ms | 37.31 ms (80) | 34.58 MiB / 12.17 MiB |
| Run 2 | 86.49 ms | 6.23 ms | 4.21 ms | 43.34 ms | 4.22 ms | 24.99 ms | 34.40 ms (80) | 34.88 MiB / 12.45 MiB |
| Run 3 | 89.00 ms | 6.07 ms | 4.28 ms | 41.93 ms | 4.02 ms | 23.39 ms | 33.84 ms (80) | 29.43 MiB / 12.73 MiB |
| **Median** | **89.00 ms** | **6.07 ms** | **4.21 ms** | **43.34 ms** | **4.02 ms** | **24.87 ms** | **34.40 ms (80)** | **34.58 MiB / 12.45 MiB** |

Standalone idle `weft-host.exe` (listening on loopback and passing HTTP 200 `/personal/v1/health`):
- **Working Set**: `10,055,680` B (**9.59 MiB**)
- **Private Bytes**: `2,871,296` B (**2.74 MiB**)

---

## 4. Next Steps (Phase 4 — Pending Review)

1. Port remaining legacy Node `personal-access-ui` API surface (device telemetry, phone bridge, health workspace, auth/profile sync, streaming chat composer UI binding) onto `weft-host`.
2. Rewrite `services/cloud` in Rust (`weft-cloud`, Axum + SQLite/Postgres).
3. Export `weft-core` + `weft-memory` via **UniFFI** to Android (`libweft_core.so` Kotlin bindings) and future iOS/watchOS Swift bindings.
4. Build signed NSIS / MSIX Tauri installer and run full user acceptance before considering merge into `main`.
