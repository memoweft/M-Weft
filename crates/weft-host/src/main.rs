use std::path::PathBuf;
use weft_host::{start_host, HostConfig};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter("weft_host=info,weft_memory=info")
        .init();

    let bind_addr = std::env::var("WEFT_BIND").unwrap_or_else(|_| "127.0.0.1:38420".to_string());
    let data_dir = std::env::var("WEFT_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("m-weft-rust-host"));
    let ui_root = std::env::var("WEFT_UI_ROOT").ok().map(PathBuf::from);
    let ui_core_root = std::env::var("WEFT_UI_CORE_ROOT").ok().map(PathBuf::from);

    let host = start_host(HostConfig {
        bind_addr,
        data_dir,
        ui_root,
        ui_core_root,
        ..Default::default()
    })
    .await?;

    println!("WEFT_RUST_HOST_READY url={}", host.base_url());
    tokio::signal::ctrl_c().await?;
    host.shutdown();
    Ok(())
}
