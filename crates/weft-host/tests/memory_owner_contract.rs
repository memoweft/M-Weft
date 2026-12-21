use serde_json::{json, Value};
use weft_host::{start_host, HostConfig};

#[tokio::test]
async fn every_memory_endpoint_returns_matching_owner_id_and_persists_host_id() {
    let dir = std::env::temp_dir().join(format!("weft-mem-owner-{}", uuid::Uuid::new_v4().simple()));
    let owner = "owner-mem-contract";
    let host = start_host(HostConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        data_dir: dir.clone(),
        ui_root: None,
        ui_core_root: None,
        default_owner_id: owner.to_string(),
    })
    .await
    .unwrap();
    let first_host_id = host.state.host_id.clone();
    let base = host.base_url();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Seed a manual item and query every read/helper memory endpoint
    let added: Value = client
        .post(format!("{base}/personal/v1/memory/manual"))
        .json(&json!({ "text": "无锡大普电子系统工程有限公司", "topic": "工作" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(added["ownerId"], owner);
    let item_id = added["item"]["id"].as_str().expect("item id");

    for path in [
        "/personal/v1/memory/status".to_string(),
        "/personal/v1/memory/sphere".to_string(),
        "/personal/v1/memory/items".to_string(),
        format!("/personal/v1/memory/items/manual/{item_id}"),
        format!("/personal/v1/memory/items/manual/{item_id}/sources"),
        format!("/personal/v1/memory/items/manual/{item_id}/forget-preview"),
        format!("/personal/v1/memory/evidence/{item_id}/forget-preview"),
        "/personal/v1/memory/commands/by-request/req-test-1".to_string(),
    ] {
        let resp = client.get(format!("{base}{path}")).send().await.unwrap();
        assert!(resp.status().is_success(), "GET {path} failed: {}", resp.status());
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["ownerId"], owner, "GET {path} missing or mismatched ownerId: {body}");
    }

    let detail: Value = client
        .get(format!("{base}/personal/v1/memory/items/manual/{item_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(detail["worldRevision"], 1);
    assert_eq!(detail["availableActions"]["delete"]["available"], true);

    let sources: Value = client
        .get(format!("{base}/personal/v1/memory/items/manual/{item_id}/sources"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sources["worldRevision"], detail["worldRevision"]);
    assert!(sources["sources"].is_array());

    let retry: Value = client
        .post(format!("{base}/personal/v1/memory/commands/by-request/req-test-1/retry-cleanup"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retry["ownerId"], owner);

    host.shutdown();

    // Restart on the same data_dir and verify host_id stays stable across restarts
    let host2 = start_host(HostConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        data_dir: dir.clone(),
        ui_root: None,
        ui_core_root: None,
        default_owner_id: owner.to_string(),
    })
    .await
    .unwrap();
    assert_eq!(host2.state.host_id, first_host_id);
    host2.shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}
