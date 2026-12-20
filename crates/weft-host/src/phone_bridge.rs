//! Native Rust Computer <-> Android Phone Bridge (long-poll command router & telemetry registry).
//! Wire-compatible with M-Weft Android 1.6.1+ (`/personal/v1/phone-bridge/*`).

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Notify};
use uuid::Uuid;

pub const PHONE_BRIDGE_ACTIONS: &[&str] = &[
    "status",
    "run",
    "list_apps",
    "launch_app",
    "observe_screen",
    "tap",
    "long_press",
    "swipe",
    "type_text",
    "press_key",
    "wait",
    "wait_for_change",
    "get_location",
    "read_notifications",
    "get_verification_code",
    "get_health_summary",
    "toggle_capsule",
    "refresh_telemetry",
];

const DEFAULT_STALE_SECS: u64 = 45;
const MAX_WAIT_MS: u64 = 25_000;
const MAX_QUEUE_PER_OWNER: usize = 16;

fn sanitize_short(s: &str, max_chars: usize) -> String {
    s.replace(['\r', '\n', '\t'], " ")
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

pub fn sanitize_capabilities(raw: Option<&Value>) -> Value {
    let mut out = serde_json::Map::new();
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return Value::Object(out);
    };
    for key in [
        "root",
        "accessibility",
        "overlay",
        "notifications",
        "location",
        "health",
        "controlBackend",
    ] {
        if let Some(v) = obj.get(key) {
            if key == "controlBackend" {
                if let Some(s) = v.as_str() {
                    out.insert(key.to_string(), json!(sanitize_short(s, 40)));
                }
            } else if let Some(b) = v.as_bool() {
                out.insert(key.to_string(), json!(b));
            }
        }
    }
    Value::Object(out)
}

pub fn sanitize_telemetry(raw: Option<&Value>) -> Value {
    let mut out = serde_json::Map::new();
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return Value::Object(out);
    };
    if let Some(n) = obj.get("batteryPct").and_then(|v| v.as_f64()) {
        if n.is_finite() {
            out.insert("batteryPct".to_string(), json!(n.round().clamp(0.0, 100.0) as i64));
        }
    }
    if let Some(b) = obj.get("charging").and_then(|v| v.as_bool()) {
        out.insert("charging".to_string(), json!(b));
    }
    if let Some(t) = obj.get("batteryTempC").and_then(|v| v.as_f64()) {
        if t.is_finite() && (-20.0..=85.0).contains(&t) {
            out.insert("batteryTempC".to_string(), json!((t * 10.0).round() / 10.0));
        }
    }
    for (k, max_len) in [
        ("networkType", 24usize),
        ("networkName", 48),
        ("foregroundApp", 48),
        ("foregroundPackage", 80),
        ("locationLabel", 64),
        ("locationUpdatedAt", 40),
    ] {
        if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
            let clean = sanitize_short(s, max_len);
            if !clean.is_empty() {
                out.insert(k.to_string(), json!(clean));
            }
        }
    }
    for k in ["screenOn", "capsuleVisible"] {
        if let Some(b) = obj.get(k).and_then(|v| v.as_bool()) {
            out.insert(k.to_string(), json!(b));
        }
    }
    Value::Object(out)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneCommand {
    pub call_id: String,
    pub action: String,
    pub args: Value,
    pub target_device_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneCommandResult {
    pub ok: bool,
    pub summary: String,
    #[serde(default)]
    pub data: Value,
    #[serde(default)]
    pub error: Option<String>,
}

struct DeviceEntry {
    device_id: String,
    device_name: String,
    platform: String,
    app_version: String,
    capabilities: Value,
    telemetry: Value,
    active_polls: usize,
    last_seen: Instant,
    last_seen_iso: String,
    notify: Arc<Notify>,
}

struct BridgeInner {
    devices: HashMap<String, HashMap<String, DeviceEntry>>,
    queues: HashMap<String, VecDeque<PhoneCommand>>,
    pending: HashMap<String, oneshot::Sender<PhoneCommandResult>>,
}

#[derive(Clone)]
pub struct PhoneBridge {
    inner: Arc<Mutex<BridgeInner>>,
}

impl Default for PhoneBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl PhoneBridge {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(BridgeInner {
                devices: HashMap::new(),
                queues: HashMap::new(),
                pending: HashMap::new(),
            })),
        }
    }

    pub fn is_valid_action(action: &str) -> bool {
        PHONE_BRIDGE_ACTIONS.contains(&action)
    }

    pub fn status(&self, owner_id: &str) -> Value {
        let now = Instant::now();
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let mut devices = Vec::new();
        if let Some(map) = guard.devices.get(owner_id) {
            for d in map.values() {
                let online = d.active_polls > 0
                    || now.duration_since(d.last_seen) <= Duration::from_secs(DEFAULT_STALE_SECS);
                devices.push(json!({
                    "deviceId": d.device_id,
                    "deviceName": d.device_name,
                    "platform": d.platform,
                    "appVersion": d.app_version,
                    "capabilities": d.capabilities,
                    "telemetry": d.telemetry,
                    "online": online,
                    "activePoll": d.active_polls > 0,
                    "lastSeenAt": d.last_seen_iso,
                }));
            }
        }
        devices.sort_by(|a, b| {
            let ao = a["online"].as_bool().unwrap_or(false);
            let bo = b["online"].as_bool().unwrap_or(false);
            bo.cmp(&ao)
        });
        let online_count = devices
            .iter()
            .filter(|d| d["online"].as_bool().unwrap_or(false))
            .count();
        let queued = guard.queues.get(owner_id).map(|q| q.len()).unwrap_or(0);
        json!({
            "connected": online_count > 0,
            "onlineCount": online_count,
            "queuedCount": queued,
            "devices": devices,
            "supportedActions": PHONE_BRIDGE_ACTIONS,
        })
    }

    fn pop_matching_command(
        guard: &mut BridgeInner,
        owner_id: &str,
        device_id: &str,
    ) -> Option<PhoneCommand> {
        let q = guard.queues.get_mut(owner_id)?;
        let pos = q.iter().position(|cmd| {
            cmd.target_device_id
                .as_deref()
                .map(|t| t == device_id)
                .unwrap_or(true)
        })?;
        q.remove(pos)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn poll(
        &self,
        owner_id: &str,
        device_id: &str,
        device_name: &str,
        platform: &str,
        app_version: &str,
        capabilities: Option<&Value>,
        telemetry: Option<&Value>,
        wait_ms: u64,
    ) -> Option<PhoneCommand> {
        let clamped_wait = wait_ms.min(MAX_WAIT_MS);
        let notify = {
            let mut guard = match self.inner.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            let now = Instant::now();
            let now_iso = Utc::now().to_rfc3339();
            let dev_map = guard.devices.entry(owner_id.to_string()).or_default();
            let entry = dev_map.entry(device_id.to_string()).or_insert_with(|| DeviceEntry {
                device_id: device_id.to_string(),
                device_name: sanitize_short(device_name, 64),
                platform: sanitize_short(platform, 24),
                app_version: sanitize_short(app_version, 32),
                capabilities: Value::Object(Default::default()),
                telemetry: Value::Object(Default::default()),
                active_polls: 0,
                last_seen: now,
                last_seen_iso: now_iso.clone(),
                notify: Arc::new(Notify::new()),
            });
            if !device_name.trim().is_empty() {
                entry.device_name = sanitize_short(device_name, 64);
            }
            if !platform.trim().is_empty() {
                entry.platform = sanitize_short(platform, 24);
            }
            if !app_version.trim().is_empty() {
                entry.app_version = sanitize_short(app_version, 32);
            }
            if capabilities.is_some() {
                entry.capabilities = sanitize_capabilities(capabilities);
            }
            if telemetry.is_some() {
                entry.telemetry = sanitize_telemetry(telemetry);
            }
            entry.last_seen = now;
            entry.last_seen_iso = now_iso;
            entry.active_polls += 1;
            let notify = entry.notify.clone();

            if let Some(cmd) = Self::pop_matching_command(&mut guard, owner_id, device_id) {
                if let Some(d) = guard
                    .devices
                    .get_mut(owner_id)
                    .and_then(|m| m.get_mut(device_id))
                {
                    d.active_polls = d.active_polls.saturating_sub(1);
                }
                return Some(cmd);
            }
            notify
        };

        if clamped_wait > 0 {
            let deadline = Instant::now() + Duration::from_millis(clamped_wait);
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                if tokio::time::timeout(remaining, notify.notified())
                    .await
                    .is_err()
                {
                    break;
                }
                let mut guard = match self.inner.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if let Some(cmd) = Self::pop_matching_command(&mut guard, owner_id, device_id) {
                    if let Some(d) = guard
                        .devices
                        .get_mut(owner_id)
                        .and_then(|m| m.get_mut(device_id))
                    {
                        d.active_polls = d.active_polls.saturating_sub(1);
                        d.last_seen = Instant::now();
                        d.last_seen_iso = Utc::now().to_rfc3339();
                    }
                    return Some(cmd);
                }
            }
        }

        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(d) = guard
            .devices
            .get_mut(owner_id)
            .and_then(|m| m.get_mut(device_id))
        {
            d.active_polls = d.active_polls.saturating_sub(1);
            d.last_seen = Instant::now();
            d.last_seen_iso = Utc::now().to_rfc3339();
        }
        Self::pop_matching_command(&mut guard, owner_id, device_id)
    }

    pub fn submit_result(&self, call_id: &str, result: PhoneCommandResult) -> bool {
        let tx = {
            let mut guard = match self.inner.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.pending.remove(call_id)
        };
        if let Some(tx) = tx {
            let _ = tx.send(result);
            true
        } else {
            false
        }
    }

    pub async fn invoke(
        &self,
        owner_id: &str,
        action: &str,
        args: Value,
        target_device_id: Option<String>,
        timeout_ms: u64,
    ) -> Result<PhoneCommandResult, &'static str> {
        if !Self::is_valid_action(action) {
            return Err("UNSUPPORTED_ACTION");
        }
        let call_id = format!("pb-{}", Uuid::new_v4());
        let (tx, rx) = oneshot::channel();

        {
            let mut guard = match self.inner.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            let has_online = guard
                .devices
                .get(owner_id)
                .map(|m| {
                    let now = Instant::now();
                    m.values().any(|d| {
                        let ok_dev = target_device_id
                            .as_deref()
                            .map(|t| t == d.device_id)
                            .unwrap_or(true);
                        ok_dev
                            && (d.active_polls > 0
                                || now.duration_since(d.last_seen)
                                    <= Duration::from_secs(DEFAULT_STALE_SECS))
                    })
                })
                .unwrap_or(false);
            if !has_online {
                return Err("PHONE_OFFLINE");
            }
            let q = guard.queues.entry(owner_id.to_string()).or_default();
            if q.len() >= MAX_QUEUE_PER_OWNER {
                return Err("PHONE_QUEUE_FULL");
            }
            q.push_back(PhoneCommand {
                call_id: call_id.clone(),
                action: action.to_string(),
                args,
                target_device_id: target_device_id.clone(),
                created_at: Utc::now().to_rfc3339(),
            });
            guard.pending.insert(call_id.clone(), tx);

            if let Some(m) = guard.devices.get(owner_id) {
                for d in m.values() {
                    if target_device_id
                        .as_deref()
                        .map(|t| t == d.device_id)
                        .unwrap_or(true)
                    {
                        d.notify.notify_one();
                    }
                }
            }
        }

        let dur = Duration::from_millis(timeout_ms.clamp(1000, 60_000));
        match tokio::time::timeout(dur, rx).await {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(_)) => Err("PHONE_RESULT_DROPPED"),
            Err(_) => {
                let mut guard = match self.inner.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                guard.pending.remove(&call_id);
                if let Some(q) = guard.queues.get_mut(owner_id) {
                    q.retain(|c| c.call_id != call_id);
                }
                Err("PHONE_TIMEOUT")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn phone_bridge_long_poll_and_round_trip_succeed() {
        let bridge = PhoneBridge::new();
        let b1 = bridge.clone();
        let poller = tokio::spawn(async move {
            let cmd = b1
                .poll(
                    "owner-1",
                    "android-1",
                    "Test Phone",
                    "android",
                    "1.6.1",
                    Some(&json!({"root": true, "accessibility": true})),
                    Some(&json!({"batteryPct": 88, "charging": false, "networkType": "wifi"})),
                    5000,
                )
                .await
                .expect("expected command");
            assert_eq!(cmd.action, "refresh_telemetry");
            assert!(b1.submit_result(
                &cmd.call_id,
                PhoneCommandResult {
                    ok: true,
                    summary: "telemetry refreshed".to_string(),
                    data: json!({"batteryPct": 87}),
                    error: None,
                }
            ));
        });

        tokio::time::sleep(Duration::from_millis(40)).await;
        let st = bridge.status("owner-1");
        assert_eq!(st["connected"], true);
        assert_eq!(st["devices"][0]["telemetry"]["batteryPct"], 88);

        let res = bridge
            .invoke("owner-1", "refresh_telemetry", json!({}), None, 3000)
            .await
            .expect("invoke should succeed");
        assert!(res.ok);
        assert_eq!(res.data["batteryPct"], 87);
        poller.await.unwrap();
    }
}
