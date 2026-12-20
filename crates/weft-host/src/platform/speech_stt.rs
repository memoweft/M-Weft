//! Speech-to-Text (STT) handler for Mweft:
//! 1. Custom OpenAI-compatible `/audio/transcriptions` API when enabled by user.
//! 2. Built-in offline Windows Speech Recognition (`System.Speech.Recognition`, `zh-CN`)
//!    with hidden window execution (CREATE_NO_WINDOW) and zero external network calls.

use anyhow::{anyhow, Result};
use base64::Engine;
use serde_json::Value;
use std::time::Duration;
use uuid::Uuid;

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
        $res = $engine.Recognize()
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
    let bytes = base64::engine::general_purpose::STANDARD.decode(payload)?;
    if bytes.len() <= 44 {
        return Err(anyhow!("audio buffer too short"));
    }
    Ok(bytes)
}
