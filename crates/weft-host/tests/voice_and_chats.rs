use serde_json::{json, Value};
use weft_host::{start_host, HostConfig};

#[tokio::test]
async fn voice_config_put_preserves_key_and_chat_read_preserves_order() {
    let dir = std::env::temp_dir().join(format!(
        "weft-host-voice-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let host = start_host(HostConfig {
        bind_addr: "127.0.0.1:0".to_string(),
        data_dir: dir.clone(),
        ui_root: None,
        ui_core_root: None,
        default_owner_id: "owner-test".to_string(),
    })
    .await
    .expect("start host");

    let base = host.base_url();
    let cli = reqwest::Client::new();

    // 1. Single built-in natural neural voice
    let voices: Value = cli
        .get(format!("{base}/personal/v1/voice/voices"))
        .send()
        .await
        .expect("get voices")
        .json()
        .await
        .expect("voices json");
    let arr = voices["voices"].as_array().expect("voices array");
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], "xiaoxiao-natural");
    assert_eq!(arr[0]["shortName"], "zh-CN-XiaoxiaoNeural");

    // 2. PUT /personal/v1/voice/config returns 200, masks apiKey, and retains it on partial update
    let resp = cli
        .put(format!("{base}/personal/v1/voice/config"))
        .json(&json!({
            "baseUrl": "https://example.invalid/v1",
            "apiKey": "sk-test-secret-1234",
            "ttsEnabled": true,
            "ttsModel": "tts-1",
            "ttsVoice": "nova"
        }))
        .send()
        .await
        .expect("put voice config");
    assert_eq!(resp.status().as_u16(), 200);
    let saved: Value = resp.json().await.expect("saved json");
    assert_eq!(saved["hasApiKey"], true);
    assert!(saved.get("apiKey").is_none(), "raw apiKey must never leak");
    assert_eq!(saved["ttsModel"], "tts-1");

    let partial: Value = cli
        .put(format!("{base}/personal/v1/voice/config"))
        .json(&json!({ "ttsEnabled": false }))
        .send()
        .await
        .expect("put partial voice config")
        .json()
        .await
        .expect("partial json");
    assert_eq!(partial["hasApiKey"], true, "apiKey preserved on partial update");
    assert_eq!(partial["ttsEnabled"], false);

    // 3. PATCH /personal/v1/chats/{id} { unread: false } must NOT change updatedAt
    let main_chat: Value = cli
        .get(format!("{base}/personal/v1/chats/main"))
        .send()
        .await
        .expect("get main chat")
        .json()
        .await
        .expect("main chat json");
    let cid = main_chat["chat"]["chatId"]
        .as_str()
        .or_else(|| main_chat["chat"]["sessionId"].as_str())
        .expect("chatId")
        .to_string();
    let list_before: Value = cli
        .get(format!("{base}/personal/v1/chats"))
        .send()
        .await
        .expect("list chats before")
        .json()
        .await
        .expect("list before json");
    let before_updated = list_before["chats"]
        .as_array()
        .and_then(|a| a.iter().find(|c| c["chatId"] == cid || c["sessionId"] == cid))
        .and_then(|c| c["updatedAt"].as_str())
        .expect("before updatedAt")
        .to_string();

    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    let patch_resp = cli
        .patch(format!("{base}/personal/v1/chats/{cid}"))
        .json(&json!({ "unread": false }))
        .send()
        .await
        .expect("patch chat");
    assert_eq!(patch_resp.status().as_u16(), 200);

    let list_after: Value = cli
        .get(format!("{base}/personal/v1/chats"))
        .send()
        .await
        .expect("list chats after")
        .json()
        .await
        .expect("list after json");
    let after_updated = list_after["chats"]
        .as_array()
        .and_then(|a| a.iter().find(|c| c["chatId"] == cid || c["sessionId"] == cid))
        .and_then(|c| c["updatedAt"].as_str())
        .expect("after updatedAt");
    assert_eq!(
        after_updated, before_updated,
        "viewing/reading a chat must not bump updatedAt"
    );

    host.shutdown();
    let _ = std::fs::remove_dir_all(&dir);
}
