use crate::AppState;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path as FsPath;
use super::attachments::{
    attachments_dir, is_sha256_hex, load_attachment_meta, resolve_attachment_safe_id,
};

const PREVIEW_IMAGE_TYPES: &[&str] = &["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_PREVIEW_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_PREVIEW_IMAGES: usize = 4;

fn truncate_utf16(s: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in s.chars() {
        let len = ch.len_utf16();
        if units + len > max_units {
            break;
        }
        out.push(ch);
        units += len;
    }
    out
}

/// Zero-dependency header parser for PNG, JPEG, GIF, and WebP dimensions.
pub(super) fn parse_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    if bytes.len() >= 10 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    if bytes.len() >= 25 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if &bytes[12..16] == b"VP8X" && bytes.len() >= 30 {
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        } else if &bytes[12..16] == b"VP8 "
            && bytes.len() >= 30
            && bytes[23] == 0x9d
            && bytes[24] == 0x01
            && bytes[25] == 0x2a
        {
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        } else if &bytes[12..16] == b"VP8L" && bytes.len() >= 25 && bytes[20] == 0x2f {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 1 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            if matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            ) && seg_len >= 7
            {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            i += seg_len;
        }
    }
    None
}

fn resolve_image_dims(dir: &FsPath, safe_id: &str, meta: Option<&Value>) -> (u32, u32) {
    if let Some(m) = meta {
        let w = m.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
        let h = m.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
        if w > 0 && h > 0 {
            return (w, h);
        }
    }
    if let Ok(bytes) = std::fs::read(dir.join(format!("{safe_id}.bin"))) {
        if let Some((w, h)) = parse_image_dimensions(&bytes) {
            return (w, h);
        }
    }
    (1, 1)
}

/// Populate canonical `data.images` (`sha256:<hex>` + real pixel dimensions) and
/// `data.unpreviewedOriginalImageIds` (for >5 MiB or excess images) on `user.message` events.
/// Safe to call both on write (`turn_start`) and on read (`read_events_for_key`) for legacy events.
pub(super) fn enrich_user_message_attachments(
    state: &AppState,
    session_id: &str,
    data: &mut Value,
) {
    let Some(obj) = data.as_object_mut() else {
        return;
    };
    let has_valid_images = obj
        .get("images")
        .and_then(Value::as_array)
        .map(|arr| {
            !arr.is_empty()
                && arr.iter().all(|item| {
                    item.get("attachmentId")
                        .and_then(Value::as_str)
                        .and_then(|s| s.strip_prefix("sha256:"))
                        .map(is_sha256_hex)
                        .unwrap_or(false)
                })
        })
        .unwrap_or(false);
    if has_valid_images {
        return;
    }

    let mut candidates: Vec<(Value, bool)> = Vec::new();
    if let Some(arr) = obj.get("attachments").and_then(Value::as_array) {
        for item in arr {
            candidates.push((item.clone(), false));
        }
    }
    if let Some(arr) = obj.get("originalAttachments").and_then(Value::as_array) {
        for item in arr {
            candidates.push((item.clone(), true));
        }
    }
    if candidates.is_empty() {
        return;
    }

    let dir = attachments_dir(state);
    let mut images: Vec<Value> = Vec::new();
    let mut unpreviewed: Vec<Value> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut seen_unpreviewed: HashSet<String> = HashSet::new();

    for (item, from_original) in candidates {
        let ctype = item
            .get("contentType")
            .or_else(|| item.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !PREVIEW_IMAGE_TYPES.contains(&ctype.as_str()) {
            continue;
        }
        let raw_id = item
            .get("attachmentId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let resolved_safe = if !raw_id.is_empty() {
            resolve_attachment_safe_id(&dir, &raw_id)
        } else {
            None
        };
        let disk_meta = resolved_safe
            .as_deref()
            .and_then(|sid| load_attachment_meta(&dir, sid));

        let sha256 = item
            .get("sha256")
            .and_then(Value::as_str)
            .or_else(|| disk_meta.as_ref().and_then(|m| m["sha256"].as_str()))
            .or_else(|| raw_id.strip_prefix("sha256:"))
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let size = item
            .get("size")
            .and_then(Value::as_u64)
            .or_else(|| disk_meta.as_ref().and_then(|m| m["size"].as_u64()))
            .unwrap_or(0);
        let name_raw = item
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| disk_meta.as_ref().and_then(|m| m["name"].as_str()))
            .unwrap_or("image.png")
            .trim();
        let name = if name_raw.is_empty() {
            "image.png".to_string()
        } else {
            truncate_utf16(name_raw, 120)
        };

        let dedupe_key = if is_sha256_hex(&sha256) {
            format!("sha256:{sha256}")
        } else if !raw_id.is_empty() {
            raw_id.clone()
        } else {
            continue;
        };
        if !seen_keys.insert(dedupe_key) {
            continue;
        }

        if is_sha256_hex(&sha256)
            && (1..=MAX_PREVIEW_IMAGE_BYTES).contains(&size)
            && images.len() < MAX_PREVIEW_IMAGES
        {
            let (width, height) = match resolved_safe.as_deref() {
                Some(sid) => resolve_image_dims(&dir, sid, disk_meta.as_ref()),
                None => {
                    let w = item.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
                    let h = item.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
                    if w > 0 && h > 0 { (w, h) } else { (1, 1) }
                }
            };
            images.push(json!({
                "attachmentId": format!("sha256:{sha256}"),
                "name": name,
                "contentType": ctype,
                "size": size,
                "width": width,
                "height": height,
                "sessionId": session_id,
            }));
        } else if from_original
            && !raw_id.is_empty()
            && !raw_id.starts_with("sha256:")
            && seen_unpreviewed.insert(raw_id.clone())
            && unpreviewed.len() < MAX_PREVIEW_IMAGES
        {
            unpreviewed.push(Value::String(raw_id));
        }
    }

    if !images.is_empty() {
        obj.insert("images".to_string(), Value::Array(images));
    }
    if !unpreviewed.is_empty() && !obj.contains_key("unpreviewedOriginalImageIds") {
        obj.insert(
            "unpreviewedOriginalImageIds".to_string(),
            Value::Array(unpreviewed),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;

    fn sample_png_bytes(w: u32, h: u32) -> Vec<u8> {
        let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        out
    }

    #[test]
    fn parses_png_gif_jpeg_dimensions() {
        assert_eq!(parse_image_dimensions(&sample_png_bytes(320, 240)), Some((320, 240)));
        let gif = [b'G', b'I', b'F', b'8', b'9', b'a', 0x90, 0x01, 0x2C, 0x01];
        assert_eq!(parse_image_dimensions(&gif), Some((400, 300)));
        let jpg = [0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x01, 0xE0, 0x02, 0x80, 0x01, 0x00, 0xFF, 0xD9];
        assert_eq!(parse_image_dimensions(&jpg), Some((640, 480)));
    }

    #[tokio::test]
    async fn user_message_synthesizes_and_backfills_sha256_images_and_serves_blob() {
        let dir = std::env::temp_dir().join(format!("weft-att-test-{}", uuid::Uuid::new_v4().simple()));
        let host = crate::start_host(HostConfig {
            bind_addr: "127.0.0.1:0".to_string(),
            data_dir: dir.clone(),
            ui_root: None,
            ui_core_root: None,
            default_owner_id: "owner-att-test".to_string(),
        })
        .await
        .unwrap();
        let base = host.base_url();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sid = "sess-main-owner-att-test";
        let cid = "chat-main-owner-att-test";
        let _ = client.get(format!("{base}/personal/v1/chats/main")).send().await.unwrap();

        let png = sample_png_bytes(120, 80);
        let sha = weft_core::crypto::sha256_hex(&png);
        let put_resp: Value = client
            .put(format!("{base}/personal/v1/sessions/{sid}/attachments/attachment-fresh-1?name=shot.png"))
            .header("Content-Type", "image/png")
            .body(png.clone())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(put_resp["attachment"]["width"], 120);
        assert_eq!(put_resp["attachment"]["height"], 80);

        let att_meta = json!({
            "attachmentId": "attachment-fresh-1",
            "name": "shot.png",
            "contentType": "image/png",
            "size": png.len(),
            "sha256": sha,
        });
        let cmd_resp = client
            .post(format!("{base}/personal/v1/commands"))
            .json(&json!({
                "kind": "session.message",
                "sessionId": sid,
                "text": "check screenshot",
                "attachments": [att_meta],
                "originalAttachments": [att_meta],
                "attachmentMessageId": "message-fresh-1",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(cmd_resp.status(), 202);

        let ev_body: Value = client
            .get(format!("{base}/personal/v1/chats/{cid}/events"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let user_ev = ev_body["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "user.message")
            .expect("user.message missing");
        let img = &user_ev["data"]["images"][0];
        let expected_id = format!("sha256:{sha}");
        assert_eq!(img["attachmentId"], expected_id);
        assert_eq!(img["width"], 120);
        assert_eq!(img["height"], 80);
        assert_eq!(img["size"], png.len());

        let fetched = client
            .get(format!("{base}/personal/v1/sessions/{sid}/attachments/{expected_id}"))
            .send()
            .await
            .unwrap();
        assert_eq!(fetched.status(), 200);
        assert_eq!(fetched.headers().get("content-type").unwrap(), "image/png");
        assert_eq!(fetched.bytes().await.unwrap().as_ref(), png.as_slice());

        // Legacy historical user.message without `images` or `.ref` index
        let legacy_png = sample_png_bytes(64, 48);
        let legacy_sha = weft_core::crypto::sha256_hex(&legacy_png);
        let att_dir = dir.join("attachments");
        std::fs::write(att_dir.join("attachment-legacy-1.bin"), &legacy_png).unwrap();
        std::fs::write(
            att_dir.join("attachment-legacy-1.json"),
            serde_json::to_vec(&json!({
                "attachmentId": "attachment-legacy-1",
                "name": "legacy.png",
                "contentType": "image/png",
                "size": legacy_png.len(),
                "sha256": legacy_sha,
            }))
            .unwrap(),
        )
        .unwrap();
        let legacy_payload = json!({
            "text": "legacy shot",
            "originalAttachments": [{
                "attachmentId": "attachment-legacy-1",
                "name": "legacy.png",
                "contentType": "image/png",
                "size": legacy_png.len(),
                "sha256": legacy_sha,
            }]
        });
        host.state
            .db
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO session_events (owner_id, session_id, chat_id, event_id, event_type, data_json, created_at)
                     VALUES (?1,?2,?3,'ev-legacy-1','user.message',?4,'2026-12-21T06:00:00Z')",
                    rusqlite::params!["owner-att-test", sid, cid, legacy_payload.to_string()],
                )?;
                Ok(())
            })
            .unwrap();

        let ev2: Value = client
            .get(format!("{base}/personal/v1/chats/{cid}/events"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let legacy_ev = ev2["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["eventId"] == "ev-legacy-1")
            .expect("legacy event missing");
        let legacy_img_id = format!("sha256:{legacy_sha}");
        assert_eq!(legacy_ev["data"]["images"][0]["attachmentId"], legacy_img_id);
        assert_eq!(legacy_ev["data"]["images"][0]["width"], 64);
        assert_eq!(legacy_ev["data"]["images"][0]["height"], 48);

        let legacy_blob = client
            .get(format!("{base}/personal/v1/sessions/{sid}/attachments/{legacy_img_id}"))
            .send()
            .await
            .unwrap();
        assert_eq!(legacy_blob.status(), 200);
        assert_eq!(legacy_blob.bytes().await.unwrap().as_ref(), legacy_png.as_slice());

        // Oversized (>5 MiB) image routes to unpreviewedOriginalImageIds
        let mut oversized = json!({
            "originalAttachments": [{
                "attachmentId": "attachment-big-1",
                "name": "huge.png",
                "contentType": "image/png",
                "size": 6 * 1024 * 1024,
                "sha256": legacy_sha,
            }]
        });
        enrich_user_message_attachments(&host.state, sid, &mut oversized);
        assert!(oversized.get("images").is_none());
        assert_eq!(oversized["unpreviewedOriginalImageIds"][0], "attachment-big-1");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
