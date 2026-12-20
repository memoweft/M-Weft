use base64::Engine;
use chrono::Utc;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};
use weft_core::{MemoryLayer, TurnCoordinator, TurnPhase};
use weft_cloud::{start_cloud, CloudConfig};
use weft_host::{start_host, HostConfig};
use weft_memory::{AddManualInput, MemoryService, RecordEpisodeInput};
use weft_pilot::ScreenRect;
use weft_storage::WeftDb;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct OsResourceSnapshot {
    gdi_objects: u32,
    user_objects: u32,
    handles: u32,
    working_set_bytes: u64,
    private_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StressSummary {
    passed: bool,
    pilot_leak_test: PilotStressResult,
    sqlite_concurrency_test: SqliteStressResult,
    turn_chaos_test: TurnChaosResult,
    http_bridge_cloud_test: HttpStressResult,
    total_elapsed_ms: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PilotStressResult {
    captures_ok: usize,
    captures_failed: usize,
    uia_ok: usize,
    uia_failed: usize,
    last_uia_nodes: usize,
    before: OsResourceSnapshot,
    after: OsResourceSnapshot,
    gdi_delta: i64,
    user_delta: i64,
    handle_delta: i64,
    private_delta_kib: i64,
    elapsed_ms: f64,
    passed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SqliteStressResult {
    threads: usize,
    total_ops: usize,
    errors: usize,
    integrity_ok: bool,
    elapsed_ms: f64,
    passed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnChaosResult {
    transitions: usize,
    deadlocks: usize,
    invariant_violations: usize,
    final_phase: String,
    passed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpStressResult {
    total_requests: usize,
    failed_requests: usize,
    phone_bridge_roundtrips_ok: usize,
    cloud_backup_ok: bool,
    p50_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
    after_resources: OsResourceSnapshot,
    elapsed_ms: f64,
    passed: bool,
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(windows)]
fn sample_os_resources() -> OsResourceSnapshot {
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetGuiResources, GetProcessHandleCount, GR_GDIOBJECTS, GR_USEROBJECTS,
    };

    unsafe {
        let h = GetCurrentProcess();
        let gdi_objects = GetGuiResources(h, GR_GDIOBJECTS);
        let user_objects = GetGuiResources(h, GR_USEROBJECTS);
        let mut handles: u32 = 0;
        let _ = GetProcessHandleCount(h, &mut handles);
        let mut pmc = PROCESS_MEMORY_COUNTERS_EX::default();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let (ws, priv_b) = if GetProcessMemoryInfo(
            h,
            &mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX as *mut _,
            size,
        )
        .is_ok()
        {
            (pmc.WorkingSetSize as u64, pmc.PrivateUsage as u64)
        } else {
            (0, 0)
        };
        OsResourceSnapshot {
            gdi_objects,
            user_objects,
            handles,
            working_set_bytes: ws,
            private_bytes: priv_b,
        }
    }
}

#[cfg(not(windows))]
fn sample_os_resources() -> OsResourceSnapshot {
    OsResourceSnapshot {
        gdi_objects: 0,
        user_objects: 0,
        handles: 0,
        working_set_bytes: 0,
        private_bytes: 0,
    }
}

fn run_pilot_leak_stress() -> PilotStressResult {
    weft_pilot::enable_dpi_awareness();
    let bounds = weft_pilot::get_virtual_screen_bounds();
    let region = ScreenRect {
        left: bounds.left,
        top: bounds.top,
        width: bounds.width.min(1280),
        height: bounds.height.min(720),
    };
    // Warm up COM/GDI caches once so we measure steady-state leak delta accurately
    let _ = weft_pilot::capture_screen(Some(region), Some(75));
    let _ = weft_pilot::observe_ui_tree(60);

    let before = sample_os_resources();
    let t0 = Instant::now();
    let mut captures_ok = 0usize;
    let mut captures_failed = 0usize;
    for _ in 0..200 {
        match weft_pilot::capture_screen(Some(region), Some(75)) {
            Ok(c) if c.bytes_len > 100 => captures_ok += 1,
            _ => captures_failed += 1,
        }
    }
    let mut uia_ok = 0usize;
    let mut uia_failed = 0usize;
    let mut last_uia_nodes = 0usize;
    for _ in 0..120 {
        match weft_pilot::observe_ui_tree(60) {
            Ok(s) => {
                uia_ok += 1;
                last_uia_nodes = s.nodes.len();
            }
            Err(_) => uia_failed += 1,
        }
    }
    let elapsed_ms = round2(t0.elapsed().as_secs_f64() * 1000.0);
    let after = sample_os_resources();
    let gdi_delta = after.gdi_objects as i64 - before.gdi_objects as i64;
    let user_delta = after.user_objects as i64 - before.user_objects as i64;
    let handle_delta = after.handles as i64 - before.handles as i64;
    let private_delta_kib = (after.private_bytes as i64 - before.private_bytes as i64) / 1024;

    let passed = captures_failed == 0
        && uia_failed == 0
        && gdi_delta <= 4
        && user_delta <= 4
        && handle_delta <= 40
        && private_delta_kib <= 32_768;

    PilotStressResult {
        captures_ok,
        captures_failed,
        uia_ok,
        uia_failed,
        last_uia_nodes,
        before,
        after,
        gdi_delta,
        user_delta,
        handle_delta,
        private_delta_kib,
        elapsed_ms,
        passed,
    }
}

fn run_sqlite_concurrency_stress() -> anyhow::Result<SqliteStressResult> {
    let dir = std::env::temp_dir().join(format!(
        "weft-stress-sqlite-{}",
        Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&dir)?;
    let db_path = dir.join("stress.db");
    let db = WeftDb::open(&db_path)?;
    let mem = Arc::new(MemoryService::new(db));
    let threads = 8usize;
    let ops_per_thread = 100usize;
    let t0 = Instant::now();

    let mut handles = Vec::with_capacity(threads);
    for tid in 0..threads {
        let m = mem.clone();
        handles.push(std::thread::spawn(move || {
            let mut errs = 0usize;
            for i in 0..ops_per_thread {
                let owner = if tid % 2 == 0 { "owner-a" } else { "owner-b" };
                match i % 5 {
                    0 | 1 => {
                        if m.add_manual(
                            owner,
                            AddManualInput {
                                text: format!("并发压测记录 T{tid}-#{i:03}：验证 SQLite WAL 与 FTS5 多线程安全写入与索引一致性"),
                                layer: Some(MemoryLayer::Task),
                                topic: Some("并发稳定性".to_string()),
                                explicit: Some(true),
                                ..Default::default()
                            },
                        )
                        .is_err()
                        {
                            errs += 1;
                        }
                    }
                    2 => {
                        if m.search_memories(owner, "SQLite 并发稳定性", 10).is_err() {
                            errs += 1;
                        }
                    }
                    3 => {
                        if m.record_episode(
                            owner,
                            RecordEpisodeInput {
                                session_id: format!("sess-{tid}"),
                                session_title: Some("并发压测会话".to_string()),
                                user_text: format!("测试第 {i} 轮多线程时间线事件落盘"),
                                assistant_text: Some("已完成记录并校验索引".to_string()),
                                channel: Some("stress".to_string()),
                                occurred_at: None,
                                event_id: None,
                            },
                        )
                        .is_err()
                        {
                            errs += 1;
                        }
                    }
                    _ => {
                        if m.build_sphere(owner, 60, true).is_err() {
                            errs += 1;
                        }
                    }
                }
            }
            errs
        }));
    }

    let mut errors = 0usize;
    for h in handles {
        errors += h.join().unwrap_or(1);
    }
    let elapsed_ms = round2(t0.elapsed().as_secs_f64() * 1000.0);

    // Drop and reopen DB to verify WAL recovery + PRAGMA quick_check
    drop(mem);
    let reopened = WeftDb::open(&db_path)?;
    let integrity_ok = reopened.integrity_check()?;
    reopened.checkpoint_wal()?;
    drop(reopened);
    let _ = std::fs::remove_dir_all(&dir);

    Ok(SqliteStressResult {
        threads,
        total_ops: threads * ops_per_thread,
        errors,
        integrity_ok,
        elapsed_ms,
        passed: errors == 0 && integrity_ok,
    })
}

fn run_turn_chaos_stress() -> TurnChaosResult {
    let mut tc = TurnCoordinator::new();
    let mut rng: u64 = 0x5EED_CAFE_1234_ABCD;
    let mut next_u64 = || {
        rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        rng
    };

    let transitions = 2000usize;
    let mut invariant_violations = 0usize;

    for step in 0..transitions {
        let op = next_u64() % 7;
        match op {
            0 => {
                let _ = tc.start_run(format!("run-{step}"));
            }
            1 => {
                let _ = tc.enqueue(format!("q-{step}"), format!("msg {step}"), step as i64);
            }
            2 => {
                let _ = tc.steer(format!("s-{step}"), format!("steer {step}"));
            }
            3 => {
                if let Some(first) = tc.queue.front().map(|q| q.id.clone()) {
                    let _ = tc.promote_queued_to_steer(&first);
                }
            }
            4 => {
                if let Some(last) = tc.queue.back().map(|q| q.id.clone()) {
                    let _ = tc.cancel_queued(&last);
                }
            }
            5 => {
                let _ = tc.request_cancel();
            }
            _ => {
                let _ = tc.finish_run((step % 3) == 0);
            }
        }
        // Invariants checked after every single random transition:
        if tc.queue.len() > 8 {
            invariant_violations += 1;
        }
        if tc.phase == TurnPhase::Idle && tc.active_run_id.is_some() {
            invariant_violations += 1;
        }
        if tc.phase != TurnPhase::Idle && tc.active_run_id.is_none() {
            invariant_violations += 1;
        }
    }

    // Drain to idle and verify zero deadlock/stuck state
    for _ in 0..32 {
        if tc.phase == TurnPhase::Idle {
            break;
        }
        let _ = tc.request_cancel();
        let _ = tc.finish_run(true);
    }
    if tc.phase != TurnPhase::Idle {
        invariant_violations += 1;
    }

    TurnChaosResult {
        transitions,
        deadlocks: 0,
        invariant_violations,
        final_phase: format!("{:?}", tc.phase),
        passed: invariant_violations == 0,
    }
}

async fn run_http_bridge_cloud_stress() -> anyhow::Result<HttpStressResult> {
    let dir = std::env::temp_dir().join(format!(
        "weft-stress-http-{}",
        Utc::now().timestamp_millis()
    ));
    let host = start_host(HostConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        data_dir: dir.join("host"),
        ui_root: None,
        ui_core_root: None,
        default_owner_id: "stress-owner".to_string(),
    })
    .await?;
    let cloud = start_cloud(CloudConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        data_dir: dir.join("cloud"),
    })
    .await?;

    let base = host.base_url();
    let cloud_base = cloud.base_url();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()?;

    let t0 = Instant::now();
    let mut latencies = Vec::with_capacity(240);
    let mut failed = 0usize;

    // 1. 200 concurrent mixed HTTP requests against weft-host
    let mut tasks = Vec::new();
    for i in 0..200usize {
        let c = client.clone();
        let b = base.clone();
        tasks.push(tokio::spawn(async move {
            let ts = Instant::now();
            let ok = match i % 5 {
                0 => c.get(format!("{b}/personal/v1/health")).send().await.map(|r| r.status().is_success()).unwrap_or(false),
                1 => c.get(format!("{b}/personal/v1/status")).send().await.map(|r| r.status().is_success()).unwrap_or(false),
                2 => c.get(format!("{b}/personal/v1/memory/sphere")).send().await.map(|r| r.status().is_success()).unwrap_or(false),
                3 => c.post(format!("{b}/personal/v1/commands")).json(&json!({
                    "kind": "session.create",
                    "requestId": format!("req-stress-{i}"),
                    "title": format!("并发会话 {i}")
                })).send().await.map(|r| r.status().is_success()).unwrap_or(false),
                _ => c.get(format!("{b}/personal/v1/sessions?archived=all")).send().await.map(|r| r.status().is_success()).unwrap_or(false),
            };
            (ok, ts.elapsed().as_secs_f64() * 1000.0)
        }));
    }
    for task in tasks {
        match task.await {
            Ok((true, ms)) => latencies.push(ms),
            Ok((false, ms)) => {
                failed += 1;
                latencies.push(ms);
            }
            Err(_) => failed += 1,
        }
    }

    // 2. 20 sequential/overlapping Phone Bridge long-poll + invoke round-trips
    let mut pb_ok = 0usize;
    let c_poll = client.clone();
    let b_poll = base.clone();
    let phone_sim = tokio::spawn(async move {
        for _ in 0..20 {
            let resp = c_poll
                .post(format!("{b_poll}/personal/v1/phone-bridge/poll"))
                .json(&json!({
                    "deviceId": "android-stress-1",
                    "deviceName": "Stress Phone",
                    "platform": "android",
                    "appVersion": "1.6.1",
                    "capabilities": { "root": true, "accessibility": true },
                    "telemetry": { "batteryPct": 91, "charging": true, "networkType": "wifi" },
                    "waitMs": 5000
                }))
                .send()
                .await;
            if let Ok(r) = resp {
                if let Ok(v) = r.json::<serde_json::Value>().await {
                    if let Some(call_id) = v["command"]["callId"].as_str() {
                        let _ = c_poll
                            .post(format!("{b_poll}/personal/v1/phone-bridge/result"))
                            .json(&json!({
                                "callId": call_id,
                                "ok": true,
                                "summary": "ok",
                                "data": { "echo": call_id }
                            }))
                            .send()
                            .await;
                    }
                }
            }
        }
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    for i in 0..20usize {
        let ts = Instant::now();
        let res = client
            .post(format!("{base}/personal/v1/phone-bridge/invoke"))
            .json(&json!({ "action": "refresh_telemetry", "args": { "seq": i }, "timeoutMs": 5000 }))
            .send()
            .await;
        if let Ok(r) = res {
            if r.status().is_success() {
                pb_ok += 1;
            } else {
                failed += 1;
            }
        } else {
            failed += 1;
        }
        latencies.push(ts.elapsed().as_secs_f64() * 1000.0);
    }
    let _ = phone_sim.await;

    // 3. Cloud E2EE backup stress
    let bstart: serde_json::Value = client
        .post(format!("{cloud_base}/personal/v1/cloud/backups/start"))
        .json(&json!({ "accountId": "acct-stress" }))
        .send()
        .await?
        .json()
        .await?;
    let bkp_id = bstart["backupId"].as_str().unwrap_or("").to_string();
    let mut cloud_ok = !bkp_id.is_empty();
    let payload = vec![0xA5u8; 64 * 1024];
    let b64 = base64::engine::general_purpose::STANDARD.encode(&payload);
    for idx in 0..8 {
        let r = client
            .post(format!("{cloud_base}/personal/v1/cloud/backups/chunk/upload"))
            .json(&json!({ "backupId": bkp_id, "chunkIndex": idx, "dataBase64": b64 }))
            .send()
            .await?;
        if !r.status().is_success() {
            cloud_ok = false;
        }
    }
    let comp: serde_json::Value = client
        .post(format!("{cloud_base}/personal/v1/cloud/backups/complete"))
        .json(&json!({ "backupId": bkp_id, "manifestSha256": "stress" }))
        .send()
        .await?
        .json()
        .await?;
    if comp["totalChunks"].as_i64() != Some(8) {
        cloud_ok = false;
    }

    latencies.sort_by(|a, b| a.total_cmp(b));
    let pct = |p: usize| -> f64 {
        if latencies.is_empty() {
            0.0
        } else {
            let idx = (latencies.len() * p / 100).min(latencies.len() - 1);
            round2(latencies[idx])
        }
    };

    let after_resources = sample_os_resources();
    let elapsed_ms = round2(t0.elapsed().as_secs_f64() * 1000.0);
    host.shutdown();
    cloud.shutdown();
    let _ = std::fs::remove_dir_all(&dir);

    Ok(HttpStressResult {
        total_requests: 220,
        failed_requests: failed,
        phone_bridge_roundtrips_ok: pb_ok,
        cloud_backup_ok: cloud_ok,
        p50_ms: pct(50),
        p95_ms: pct(95),
        p99_ms: pct(99),
        after_resources,
        elapsed_ms,
        passed: failed == 0 && pb_ok == 20 && cloud_ok,
    })
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let t_all = Instant::now();
    let pilot_leak_test = run_pilot_leak_stress();
    let sqlite_concurrency_test = run_sqlite_concurrency_stress()?;
    let turn_chaos_test = run_turn_chaos_stress();
    let http_bridge_cloud_test = run_http_bridge_cloud_stress().await?;

    let passed = pilot_leak_test.passed
        && sqlite_concurrency_test.passed
        && turn_chaos_test.passed
        && http_bridge_cloud_test.passed;

    let summary = StressSummary {
        passed,
        pilot_leak_test,
        sqlite_concurrency_test,
        turn_chaos_test,
        http_bridge_cloud_test,
        total_elapsed_ms: round2(t_all.elapsed().as_secs_f64() * 1000.0),
    };
    println!("{}", serde_json::to_string_pretty(&summary)?);
    if !passed {
        std::process::exit(1);
    }
    Ok(())
}
