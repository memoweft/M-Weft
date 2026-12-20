use std::path::PathBuf;
use weft_cloud::{start_cloud, CloudConfig};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter("weft_cloud=info")
        .init();

    let bind_addr =
        std::env::var("WEFT_CLOUD_BIND").unwrap_or_else(|_| "127.0.0.1:8788".to_string());
    let data_dir = std::env::var("WEFT_CLOUD_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("weft-cloud-rust"));

    let running = start_cloud(CloudConfig { bind_addr, data_dir }).await?;
    println!("WEFT_RUST_CLOUD_READY url={}", running.base_url());
    tokio::signal::ctrl_c().await?;
    running.shutdown();
    Ok(())
}
