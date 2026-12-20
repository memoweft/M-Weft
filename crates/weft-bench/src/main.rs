use chrono::Utc;
use serde::Serialize;
use std::time::Instant;
use weft_core::{build_memory_links, mask_secret_text, refresh_retention_metrics, MemoryLayer};
use weft_host::{start_host, HostConfig};
use weft_memory::{AddManualInput, MemoryService};
use weft_pilot::ScreenRect;
use weft_storage::WeftDb;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BenchReport {
    engine: &'static str,
    version: &'static str,
    add_300_manual_sqlite_ms: f64,
    mask_3000_calls_ms: f64,
    retention_300_ms: f64,
    link_graph_300_ms: f64,
    link_pair_count: usize,
    search_100_avg_ms: f64,
    search_100_p95_ms: f64,
    host_boot_to_health_ms: f64,
    sphere_300_http_ms: f64,
    pilot_capture_1280x720_avg_ms: Option<f64>,
    pilot_capture_1280x720_min_ms: Option<f64>,
    pilot_uia_avg_ms: Option<f64>,
    pilot_uia_nodes: Option<usize>,
    working_set_bytes: u64,
    private_bytes: u64,
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(windows)]
fn get_process_memory_bytes() -> (u64, u64) {
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::GetCurrentProcess;

    unsafe {
        let mut pmc = PROCESS_MEMORY_COUNTERS_EX::default();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        if GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX as *mut _,
            size,
        )
        .is_ok()
        {
            return (pmc.WorkingSetSize as u64, pmc.PrivateUsage as u64);
        }
    }
    (0, 0)
}

#[cfg(not(windows))]
fn get_process_memory_bytes() -> (u64, u64) {
    (0, 0)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let temp_dir = std::env::temp_dir().join(format!(
        "weft-rust-bench-{}",
        Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&temp_dir)?;
    let owner = "bench-owner";

    // 1. 300 durable manual memory writes (SQLite WAL + FTS5) — matches v1.3.1 baseline exactly
    let db_path = temp_dir.join("weftmate.db");
    let db = WeftDb::open(&db_path)?;
    let mem = MemoryService::new(db);

    let domains = [
        ("工作与项目", MemoryLayer::Task, "Rust 核心引擎重构与桌面性能验证"),
        ("生活偏好", MemoryLayer::Profile, "喜欢简洁无广告的深空星云界面风格"),
        ("设备与环境", MemoryLayer::Profile, "主力开发机为 Windows 桌面配合安卓手机协同"),
        ("日程与习惯", MemoryLayer::Profile, "平时晚上整理当日任务并检查提醒列表"),
        ("沟通风格", MemoryLayer::Profile, "回复时先给核心结论再展开关键数据细节"),
    ];

    let t_add = Instant::now();
    for i in 0..300usize {
        let (topic, layer, desc) = domains[i % domains.len()];
        let text = format!(
            "基准记录 #{i:03}：{desc}，用于验证本地检索、主题聚合与长程记忆保留策略（批次 {}）",
            i / 10
        );
        mem.add_manual(
            owner,
            AddManualInput {
                text,
                layer: Some(layer),
                topic: Some(topic.to_string()),
                pinned: Some(i % 25 == 0),
                tags: Some(vec![topic.to_string(), format!("batch-{}", i % 10)]),
                explicit: Some(true),
                ..Default::default()
            },
        )?;
    }
    let add_300_manual_sqlite_ms = t_add.elapsed().as_secs_f64() * 1000.0;

    // 2. 3,000 secret masking calls — matches v1.3.1 baseline
    let synth_openai = format!("API Token sk-demo-{} 需要脱敏。", "A".repeat(28));
    let synth_gh = format!("GitHub 令牌 ghp_{}", "a".repeat(36));
    let samples = [
        "普通记忆：用户偏好深色模式和无感切换工作目录。",
        synth_openai.as_str(),
        "订阅链接 https://example.invalid/s/AbCdEfGhIjKlMnOpQrStUvWxYz/clash?token=demo123",
        synth_gh.as_str(),
        "登录密码：DemoBenchPass2026!",
    ];
    let t_mask = Instant::now();
    let mut masked_sink = 0usize;
    for i in 0..3000usize {
        let m = mask_secret_text(samples[i % samples.len()]);
        masked_sink += m.text.len();
    }
    std::hint::black_box(masked_sink);
    let mask_3000_calls_ms = t_mask.elapsed().as_secs_f64() * 1000.0;

    // 3. 300 retention calculations + 300-item inverted-index link graph
    let now_ms = Utc::now().timestamp_millis();
    let mut items = mem.list_durable_items(owner, 400, now_ms)?;
    assert_eq!(items.len(), 300);

    let t_ret = Instant::now();
    for it in &mut items {
        refresh_retention_metrics(it, now_ms);
    }
    let retention_300_ms = t_ret.elapsed().as_secs_f64() * 1000.0;

    let t_links = Instant::now();
    let links_map = build_memory_links(&items);
    let link_graph_300_ms = t_links.elapsed().as_secs_f64() * 1000.0;
    let link_pair_count: usize = links_map.values().map(|v| v.len()).sum();

    // 4. 100 FTS5 + CJK memory searches
    let queries = [
        "Rust 核心引擎",
        "深空星云界面",
        "Windows 安卓",
        "提醒列表",
        "批次 12",
    ];
    let mut search_times: Vec<f64> = Vec::with_capacity(100);
    for i in 0..100usize {
        let ts = Instant::now();
        let hits = mem.search_memories(owner, queries[i % queries.len()], 12)?;
        std::hint::black_box(hits.len());
        search_times.push(ts.elapsed().as_secs_f64() * 1000.0);
    }
    search_times.sort_by(|a, b| a.total_cmp(b));
    let search_100_avg_ms = search_times.iter().sum::<f64>() / search_times.len() as f64;
    let search_100_p95_ms = search_times[(search_times.len() * 95 / 100).min(search_times.len() - 1)];

    // 5. Embedded weft-host cold start -> HTTP 200 /health & /sphere (300 items)
    drop(mem);
    let t_host = Instant::now();
    let host = start_host(HostConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        data_dir: temp_dir.clone(),
        ui_root: None,
        ui_core_root: None,
        default_owner_id: owner.to_string(),
    })
    .await?;
    let client = reqwest::Client::builder().no_proxy().build()?;
    let health_resp = client
        .get(format!("{}/personal/v1/health", host.base_url()))
        .send()
        .await?
        .error_for_status()?;
    let _health_json: serde_json::Value = health_resp.json().await?;
    let host_boot_to_health_ms = t_host.elapsed().as_secs_f64() * 1000.0;

    let t_sphere = Instant::now();
    let sphere_json: serde_json::Value = client
        .get(format!("{}/personal/v1/memory/sphere", host.base_url()))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let sphere_300_http_ms = t_sphere.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(
        sphere_json
            .get("items")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
        300
    );

    // 6. Native Win32 Desktop Pilot (5x 1280x720 JPEG capture + 5x UI Automation observe)
    weft_pilot::enable_dpi_awareness();
    let bounds = weft_pilot::get_virtual_screen_bounds();
    let region = ScreenRect {
        left: bounds.left,
        top: bounds.top,
        width: bounds.width.min(1280),
        height: bounds.height.min(720),
    };
    let mut cap_times = Vec::new();
    for _ in 0..5 {
        if let Ok(cap) = weft_pilot::capture_screen(Some(region), Some(80)) {
            cap_times.push(cap.elapsed_ms);
        }
    }
    let pilot_capture_1280x720_avg_ms = if cap_times.is_empty() {
        None
    } else {
        Some(round2(cap_times.iter().sum::<f64>() / cap_times.len() as f64))
    };
    let pilot_capture_1280x720_min_ms = cap_times
        .iter()
        .copied()
        .reduce(f64::min)
        .map(round2);

    let mut uia_times = Vec::new();
    let mut last_uia_nodes = None;
    for _ in 0..5 {
        if let Ok(snap) = weft_pilot::observe_ui_tree(80) {
            uia_times.push(snap.elapsed_ms);
            last_uia_nodes = Some(snap.nodes.len());
        }
    }
    let pilot_uia_avg_ms = if uia_times.is_empty() {
        None
    } else {
        Some(round2(uia_times.iter().sum::<f64>() / uia_times.len() as f64))
    };

    let (working_set_bytes, private_bytes) = get_process_memory_bytes();
    host.shutdown();
    let _ = std::fs::remove_dir_all(&temp_dir);

    let report = BenchReport {
        engine: "weft-rust-workspace",
        version: env!("CARGO_PKG_VERSION"),
        add_300_manual_sqlite_ms: round2(add_300_manual_sqlite_ms),
        mask_3000_calls_ms: round2(mask_3000_calls_ms),
        retention_300_ms: round2(retention_300_ms),
        link_graph_300_ms: round2(link_graph_300_ms),
        link_pair_count,
        search_100_avg_ms: round2(search_100_avg_ms),
        search_100_p95_ms: round2(search_100_p95_ms),
        host_boot_to_health_ms: round2(host_boot_to_health_ms),
        sphere_300_http_ms: round2(sphere_300_http_ms),
        pilot_capture_1280x720_avg_ms,
        pilot_capture_1280x720_min_ms,
        pilot_uia_avg_ms,
        pilot_uia_nodes: last_uia_nodes,
        working_set_bytes,
        private_bytes,
    };

    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
