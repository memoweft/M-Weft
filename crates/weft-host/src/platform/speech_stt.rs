//! Speech-to-Text (STT) handler for M-Weft:
//! 1. Custom OpenAI-compatible `/audio/transcriptions` API when enabled by user.
//! 2. Built-in offline Windows Speech Recognition (`System.Speech.Recognition`, `zh-CN`)
//!    with hidden window execution (CREATE_NO_WINDOW) and zero external network calls.

use crate::AppState;
use anyhow::{anyhow, Result};
use base64::Engine;
use rusqlite::params;
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;
use weft_agent::ModelEndpoint;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub async fn transcribe_via_custom_api(
    base_url: &str,
    api_key: &str,
    model: &str,
    wav_bytes: &[u8],
    language: Option<&str>,
) -> Result<String> {
    let boundary = format!("----MweftStt{}", Uuid::new_v4().simple());
    let mut body = Vec::with_capacity(wav_bytes.len() + 512);

    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n"
        )
        .as_bytes(),
    );
    if let Some(lang) = language.filter(|l| !l.is_empty() && *l != "auto") {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{lang}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let url = format!("{}/audio/transcriptions", base_url.trim_end_matches('/'));
    let cli = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()?;
    let mut req = cli
        .post(url)
        .header(
            "Content-Type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }
    let resp = req.send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("STT API returned HTTP {}", resp.status().as_u16()));
    }
    let raw = resp.text().await?;
    if let Ok(json) = serde_json::from_str::<Value>(&raw) {
        if let Some(t) = json.get("text").and_then(|v| v.as_str()) {
            return Ok(t.trim().to_string());
        }
    }
    Ok(raw.trim().to_string())
}

#[cfg(windows)]
pub async fn transcribe_windows_offline_wav(wav_bytes: Vec<u8>) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let wav_path = std::env::temp_dir().join(format!("mweft-stt-{}.wav", Uuid::new_v4().simple()));
        std::fs::write(&wav_path, &wav_bytes)?;

        let script = r#"
param([string]$WavPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
if (-not $installed -or $installed.Count -eq 0) { exit 0 }
$picked = $installed | Where-Object { $_.Culture.Name -like 'zh*' } | Select-Object -First 1
if (-not $picked) { $picked = $installed | Select-Object -First 1 }
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($picked)
try {
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(2)
    $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(600)
    $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(800)
    $engine.SetInputToWaveFile($WavPath)
    $parts = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt 32; $i++) {
        try {
            $res = $engine.Recognize()
        } catch [System.InvalidOperationException] {
            break
        }
        if ($null -eq $res) { break }
        if ($res.Text -and $res.Text.Trim().Length -gt 0) {
            $parts.Add($res.Text.Trim())
        }
    }
    [Console]::Out.Write(($parts -join ''))
} finally {
    $engine.Dispose()
}
"#;
        let ps1_path = wav_path.with_extension("ps1");
        let _ = std::fs::write(&ps1_path, script);

        let output = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &ps1_path.to_string_lossy(),
                &wav_path.to_string_lossy(),
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        let _ = std::fs::remove_file(&wav_path);
        let _ = std::fs::remove_file(&ps1_path);

        let out = output?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(anyhow!("Windows Speech error: {}", err.trim()));
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Ok(text)
    })
    .await?
}

#[cfg(not(windows))]
pub async fn transcribe_windows_offline_wav(_wav_bytes: Vec<u8>) -> Result<String> {
    Ok(String::new())
}

pub fn decode_audio_base64(raw: &str) -> Result<Vec<u8>> {
    let trimmed = raw.trim();
    let payload = trimmed
        .split_once(",")
        .map(|(_, b)| b)
        .unwrap_or(trimmed);
    let mut bytes = base64::engine::general_purpose::STANDARD.decode(payload)?;
    if bytes.len() <= 44 {
        return Err(anyhow!("audio buffer too short"));
    }
    normalize_pcm16_wav_in_place(&mut bytes);
    Ok(bytes)
}

/// Softly normalize quiet Bluetooth HFP/headset 16-bit PCM WAV recordings up to ~85% peak
/// (capped at 8x gain so near-silence noise floor is never blown up).
fn normalize_pcm16_wav_in_place(wav: &mut [u8]) {
    if wav.len() <= 46 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return;
    }
    let audio_fmt = u16::from_le_bytes([wav[20], wav[21]]);
    let bits_per_sample = u16::from_le_bytes([wav[34], wav[35]]);
    if audio_fmt != 1 || bits_per_sample != 16 {
        return;
    }
    let mut peak: i32 = 0;
    for chunk in wav[44..].chunks_exact(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]) as i32;
        peak = peak.max(sample.abs());
    }
    if peak < 180 || peak >= 24_000 {
        return;
    }
    let gain = (27_800.0_f64 / peak as f64).min(8.0);
    if gain <= 1.15 {
        return;
    }
    for chunk in wav[44..].chunks_exact_mut(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]) as f64;
        let scaled = (sample * gain).round().clamp(-32768.0, 32767.0) as i16;
        let out = scaled.to_le_bytes();
        chunk[0] = out[0];
        chunk[1] = out[1];
    }
}

/// Fast non-thinking LLM post-processor that repairs homophone typos, slurred speech
/// misrecognitions, and missing punctuation using recent conversation context.
pub async fn polish_transcript_with_llm(
    endpoint: &ModelEndpoint,
    raw_text: &str,
    recent_context: &str,
) -> Result<String> {
    let raw = raw_text.trim();
    if raw.is_empty() {
        return Ok(String::new());
    }
    let system_prompt = "You are a real-time Chinese/English ASR transcript corrector. \
Fix homophone misrecognitions, slurred speech typos, common app/software/song/tech names \
(e.g. 网易云音乐, 微信, 浏览器, 记事本, M-Weft, VS Code, Rust, GitHub), and add natural punctuation \
using the recent conversation context when helpful. \
Keep the user's exact meaning and tone. NEVER answer the user, NEVER explain, NEVER add prefixes. \
If the raw text is purely accidental meaningless ambient noise or filler syllables, output EMPTY. \
Output ONLY the corrected transcript.";

    let user_msg = if recent_context.trim().is_empty() {
        format!("Raw ASR transcript:\n{raw}")
    } else {
        format!("Recent context:\n{recent_context}\n\nRaw ASR transcript:\n{raw}")
    };

    let cli = reqwest::Client::builder()
        .timeout(Duration::from_millis(3800))
        .build()?;
    let base = endpoint.base_url.trim_end_matches('/');

    let reply = if endpoint.protocol == "anthropic" {
        let url = format!("{base}/messages");
        let resp = cli
            .post(url)
            .header("x-api-key", &endpoint.api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&json!({
                "model": endpoint.model,
                "max_tokens": 180,
                "temperature": 0.1,
                "system": system_prompt,
                "messages": [{ "role": "user", "content": user_msg }]
            }))
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(anyhow!("LLM polish HTTP {}", resp.status().as_u16()));
        }
        let val: Value = resp.json().await?;
        val["content"]
            .as_array()
            .and_then(|arr| arr.iter().find_map(|b| b.get("text").and_then(Value::as_str)))
            .unwrap_or("")
            .to_string()
    } else {
        let url = if base.ends_with("/chat/completions") {
            base.to_string()
        } else {
            format!("{base}/chat/completions")
        };
        let mut req = cli.post(url).json(&json!({
            "model": endpoint.model,
            "temperature": 0.1,
            "max_tokens": 180,
            "stream": false,
            "chat_template_kwargs": { "enable_thinking": false },
            "messages": [
                { "role": "system", "content": system_prompt },
                { "role": "user", "content": user_msg }
            ]
        }));
        if !endpoint.api_key.trim().is_empty() {
            req = req.bearer_auth(endpoint.api_key.trim());
        }
        let resp = req.send().await?;
        if !resp.status().is_success() {
            return Err(anyhow!("LLM polish HTTP {}", resp.status().as_u16()));
        }
        let val: Value = resp.json().await?;
        val["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_string()
    };

    let mut cleaned = reply.trim().to_string();
    if let Some(idx) = cleaned.rfind("</think>") {
        cleaned = cleaned[idx + 8..].trim().to_string();
    }
    cleaned = cleaned
        .trim_matches(|c| matches!(c, '"' | '\'' | '「' | '」' | '“' | '”'))
        .trim()
        .to_string();
    if cleaned.eq_ignore_ascii_case("EMPTY") || cleaned == "(empty)" {
        return Ok(String::new());
    }
    // Guard against runaway hallucination (should stay roughly proportional to raw input)
    let raw_len = raw.chars().count().max(4);
    if cleaned.is_empty() || cleaned.chars().count() > raw_len * 3 + 24 {
        return Ok(raw.to_string());
    }
    Ok(cleaned)
}

pub fn load_recent_speech_context(state: &AppState, owner: &str, session_id: Option<&str>) -> String {
    let target_sid: Option<String> = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            state
                .db
                .with_conn(|conn| {
                    conn.query_row(
                        "SELECT session_id FROM sessions WHERE owner_id = ?1 AND archived = 0 ORDER BY running DESC, updated_at DESC LIMIT 1",
                        params![owner],
                        |r| r.get::<_, String>(0),
                    )
                    .map_err(Into::into)
                })
                .ok()
        });
    let Some(sid) = target_sid else {
        return String::new();
    };
    let lines: Vec<String> = state
        .db
        .with_conn(|conn| {
            let mut st = conn.prepare(
                "SELECT event_type, data_json FROM session_events
                 WHERE owner_id = ?1 AND session_id = ?2
                   AND event_type IN ('user.message', 'assistant.message')
                 ORDER BY seq DESC LIMIT 4",
            )?;
            let rows = st.query_map(params![owner, sid], |r| {
                let et: String = r.get(0)?;
                let raw: String = r.get(1)?;
                let v: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                let txt = v["text"].as_str().unwrap_or("").trim();
                let short: String = txt.chars().take(100).collect();
                let role = if et == "user.message" { "User" } else { "Assistant" };
                Ok(if short.is_empty() { String::new() } else { format!("{role}: {short}") })
            })?;
            let mut out = Vec::new();
            for item in rows {
                let s = item?;
                if !s.is_empty() {
                    out.push(s);
                }
            }
            out.reverse();
            Ok(out)
        })
        .unwrap_or_default();
    lines.join("\n")
}
