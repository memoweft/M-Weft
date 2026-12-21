//! Pure-Rust Microsoft Edge Neural TTS client (zh-CN-XiaoxiaoNeural) for M-Weft.
//! Synthesizes natural neural MP3 audio directly over WebSocket without Node or SAPI5.

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use uuid::Uuid;

const BASE_URL: &str = "speech.platform.bing.com/consumer/speech/synthesize/readaloud";
const TRUSTED_CLIENT_TOKEN: &str = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const CHROMIUM_MAJOR: &str = "143";
const SEC_MS_GEC_VERSION: &str = "2-143.0.3650.75";
const WIN_EPOCH: f64 = 11_644_473_600.0;
pub const BUILTIN_NEURAL_VOICE: &str = "zh-CN-XiaoxiaoNeural";

static CLOCK_SKEW_MS: AtomicI64 = AtomicI64::new(0);

const SHA256_INITIAL: [u32; 8] = [
    0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
    0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
];
const SHA256_STATE: [u32; 8] = [
    0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
    0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
];
const SHA256_SCHEDULE: [u32; 14] = [
    0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
    0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
    0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
    0xD258B060, 0x72766564,
];
const SHA256_K: [u32; 64] = [
    0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
    0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
    0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
    0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
    0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
    0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
    0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
    0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
];
const SHA256_ADJUSTMENT: u32 = 0xC9DC06A7;
const SHA256_SIGMA0_ADJ: u32 = 0x059C0B80;
const SHA256_SIGMA1_ADJ: u32 = 0x000B92C0;

const CS64_COEFFS: [(u32, u32); 14] = [
    (0xE82E91B1, 0xB32700D0), (0x44DE24C6, 0x88DFF51D), (0x3BEB65BC, 0x29514038),
    (0xC89C5933, 0xB328CBDF), (0x8D1EC211, 0xD405B4D5), (0x314EF5D5, 0x26E55F3C),
    (0xE92491B1, 0x607801C6), (0xF0A5B9D5, 0x82B2C1FB), (0x06064CF3, 0xFA51A3DA),
    (0xDA79FA60, 0x207CC464), (0xBED20560, 0x3C3C74F3), (0x89F9C9F8, 0xD2D14B61),
    (0x35FA38C6, 0xBB04A2C1), (0xCB49E3C6, 0xC5626167),
];

#[inline]
fn sigma0(v: u32) -> u32 { v.rotate_right(7) ^ v.rotate_right(18) ^ (v >> 3) }
#[inline]
fn sigma1(v: u32) -> u32 { v.rotate_right(17) ^ v.rotate_right(19) ^ (v >> 10) }
#[inline]
fn big_sigma0(v: u32) -> u32 { v.rotate_right(2) ^ v.rotate_right(13) ^ v.rotate_right(22) }
#[inline]
fn big_sigma1(v: u32) -> u32 { v.rotate_right(6) ^ v.rotate_right(11) ^ v.rotate_right(25) }

fn sha256_rounds(state_in: [u32; 8], words: &[u32; 64], first_round: usize) -> [u32; 8] {
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state_in;
    for i in first_round..64 {
        let k = if first_round == 14 && i == 14 { SHA256_ADJUSTMENT } else { SHA256_K[i] };
        let t1 = h.wrapping_add(big_sigma1(e)).wrapping_add(g ^ (e & (f ^ g))).wrapping_add(k).wrapping_add(words[i]);
        let t2 = big_sigma0(a).wrapping_add((a & b) | (c & (a | b)));
        h = g; g = f; f = e; e = d.wrapping_add(t1);
        d = c; c = b; b = a; a = t1.wrapping_add(t2);
    }
    [a, b, c, d, e, f, g, h]
}

fn expand_schedule(words: &mut [u32; 64], first_word: usize) {
    for i in first_word..64 {
        words[i] = sigma1(words[i - 2]).wrapping_add(words[i - 7])
            .wrapping_add(sigma0(words[i - 15])).wrapping_add(words[i - 16]);
    }
}

fn sha256_init(prefix7: &[u8]) -> [u32; 8] {
    let mut words = [0u32; 64];
    words[14] = ((prefix7[0] as u32) << 16) | ((prefix7[1] as u32) << 8) | (prefix7[2] as u32);
    words[15] = ((prefix7[3] as u32) << 24) | ((prefix7[4] as u32) << 16) | ((prefix7[5] as u32) << 8) | (prefix7[6] as u32);
    for i in 16..30 {
        let mut val = SHA256_SCHEDULE[i - 16];
        if i - 2 >= 14 {
            let s1 = sigma1(words[i - 2]);
            val = val.wrapping_add(if i == 16 { s1 ^ SHA256_SIGMA1_ADJ } else { s1 });
        }
        if i - 7 >= 14 { val = val.wrapping_add(words[i - 7]); }
        if i - 15 >= 14 {
            let s0 = sigma0(words[i - 15]);
            val = val.wrapping_add(if i == 29 { s0 ^ SHA256_SIGMA0_ADJ } else { s0 });
        }
        words[i] = val;
    }
    words[30] = sigma1(words[28]).wrapping_add(words[23]).wrapping_add(sigma0(words[15]))
        .wrapping_add(words[14]).wrapping_add(SHA256_ADJUSTMENT).wrapping_sub(SHA256_K[14]);
    expand_schedule(&mut words, 31);
    let working = sha256_rounds(SHA256_STATE, &words, 14);
    let mut out = [0u32; 8];
    for idx in 0..8 { out[idx] = SHA256_INITIAL[idx].wrapping_add(working[idx]); }
    out
}

fn sha256_digest(data: &[u8]) -> [u8; 32] {
    let length = 57u64 + data.len() as u64;
    let tail = &data[7..];
    let zero_pad = (55i64 - (length % 64) as i64).rem_euclid(64) as usize;
    let mut padded = Vec::with_capacity(tail.len() + 1 + zero_pad + 8);
    padded.extend_from_slice(tail);
    padded.push(0x80);
    padded.resize(padded.len() + zero_pad, 0);
    padded.extend_from_slice(&(length * 8).to_be_bytes());

    let mut state = sha256_init(&data[..7]);
    let mut words = [0u32; 64];
    for chunk in padded.chunks_exact(64) {
        for i in 0..16 {
            words[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        expand_schedule(&mut words, 16);
        let working = sha256_rounds(state, &words, 0);
        for idx in 0..8 { state[idx] = state[idx].wrapping_add(working[idx]); }
    }
    let mut out = [0u8; 32];
    for i in 0..8 { out[i * 4..i * 4 + 4].copy_from_slice(&state[i].to_be_bytes()); }
    out
}

fn words_le4_even(data: &[u8]) -> Vec<u32> {
    let pad = (4 - (data.len() % 4)) % 4;
    let mut buf = Vec::with_capacity(data.len() + pad);
    buf.extend_from_slice(data);
    buf.resize(data.len() + pad, 0);
    let mut out: Vec<u32> = buf.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
    if out.len() % 2 != 0 { out.push(0); }
    out
}

fn cs64_digest(data: &[u8], digest: &[u8; 32]) -> (u32, u32) {
    let key_a = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]) | 1;
    let key_b = u32::from_le_bytes([digest[4], digest[5], digest[6], digest[7]]) | 1;
    let factor_a = key_a.wrapping_mul(0x82893933);
    let factor_b = key_b.wrapping_mul(0x82893933);
    let mut terms = Vec::with_capacity(CS64_COEFFS.len() + data.len() / 2 + 4);
    let mut offsets = Vec::with_capacity(terms.capacity());
    for (idx, &(coeff, off)) in CS64_COEFFS.iter().enumerate() {
        terms.push(coeff.wrapping_mul(if idx % 2 == 0 { factor_a } else { factor_b }));
        offsets.push(off);
    }
    let mut prefixed = Vec::with_capacity(data.len() + 1);
    prefixed.push(0);
    prefixed.extend_from_slice(data);
    for (idx, word) in words_le4_even(&prefixed).into_iter().enumerate() {
        let mut term = word.wrapping_mul(if idx % 2 == 0 { key_a } else { key_b });
        let mut off = word.rotate_left(16).wrapping_mul(if idx % 2 == 0 { 0xEF0569FB } else { 0xC31713DB });
        if idx == 0 {
            term = term.wrapping_add(0xF2F90B1Au32.wrapping_mul(factor_a));
            off = off.wrapping_add(0x0B1A0000);
        }
        terms.push(term);
        offsets.push(off);
    }
    let (mut swap_acc, mut swap_last, mut state, mut acc) = (0u32, 0u32, 0u32, 0u32);
    for idx in (0..terms.len()).step_by(2) {
        let (x, y) = (terms[idx], terms[idx + 1]);
        let q0 = offsets[idx].wrapping_add(x).rotate_left(16).wrapping_mul(0x76F50F34);
        swap_acc = swap_acc.wrapping_add(q0.rotate_left(16).wrapping_mul(0xC3EFEA97).wrapping_add(q0));
        let q1 = offsets[idx + 1].wrapping_add(y).rotate_left(16).wrapping_mul(0x1881CE3C);
        swap_last = q1.rotate_left(16).wrapping_mul(0x35BD1EC9).wrapping_add(q1);
        swap_acc = swap_acc.wrapping_add(swap_last);

        state = state.wrapping_mul(key_a).wrapping_add(x);
        state = state.rotate_left(16).wrapping_mul(0xCF98B111);
        state = state.rotate_left(16).wrapping_mul(0x87085B9F);
        state = state.rotate_left(16).wrapping_mul(0x12CEB96D);
        state = state.rotate_left(16).wrapping_mul(0x257E1D83);
        acc = acc.wrapping_add(state);
        let t = state.wrapping_mul(key_b).wrapping_add(y);
        let t = t.rotate_left(16).wrapping_mul(0xA27416F5);
        let t = t.rotate_left(16).wrapping_mul(0xD38396FF);
        state = t.rotate_left(16).wrapping_mul(0x7C932B89).rotate_left(16).wrapping_mul(0xBFA49F69);
        acc = acc.wrapping_add(state);
    }
    (swap_last ^ state, swap_acc ^ acc)
}

pub fn generate_sec_ms_gec_v2(unix_timestamp_secs: Option<f64>) -> String {
    let skew_secs = CLOCK_SKEW_MS.load(Ordering::Relaxed) as f64 / 1000.0;
    let mut ticks = unix_timestamp_secs.unwrap_or_else(|| Utc::now().timestamp_millis() as f64 / 1000.0 + skew_secs);
    ticks += WIN_EPOCH;
    ticks -= ticks % 300.0;
    let win_ticks = (ticks * 10_000_000.0).round() as u64;
    let raw = format!("{win_ticks}{TRUSTED_CLIENT_TOKEN}");
    let digest = sha256_digest(raw.as_bytes());
    let (c0, c1) = cs64_digest(raw.as_bytes(), &digest);
    let mut cs_buf = [0u8; 8];
    cs_buf[0..4].copy_from_slice(&c0.to_le_bytes());
    cs_buf[4..8].copy_from_slice(&c1.to_le_bytes());
    format!("{}-{}", hex::encode_upper(cs_buf), hex::encode_upper(digest))
}

pub fn clean_text_for_speech(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_fence = false;
    for line in input.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            if !in_fence { out.push_str("，代码片段已略过，"); }
            continue;
        }
        if in_fence { continue; }
        let stripped = trimmed.trim_start_matches(|c: char| matches!(c, '#' | '>' | '*' | '-' | ' '));
        for ch in stripped.chars() {
            if !matches!(ch, '`' | '*' | '_' | '~' | '|') { out.push(ch); }
        }
        out.push(' ');
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(2400).collect()
}

fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if (c as u32) >= 0x20 || matches!(c, '\n' | '\r' | '\t') => out.push(c),
            _ => {}
        }
    }
    out
}

fn format_rate(speed: f64) -> String {
    let clamped = ((speed - 1.0) * 100.0).round().clamp(-40.0, 60.0) as i32;
    if clamped >= 0 { format!("+{clamped}%") } else { format!("{clamped}%") }
}

fn js_utc_timestamp() -> String {
    Utc::now().format("%a %b %d %Y %H:%M:%S GMT+0000 (Coordinated Universal Time)").to_string()
}

enum AttemptOutcome {
    Audio(Vec<u8>),
    ClockSkew(String),
    Failed(String),
}

async fn attempt_synthesize(text: &str, voice: &str, rate: &str) -> AttemptOutcome {
    let conn_id = Uuid::new_v4().simple().to_string();
    let gec = generate_sec_ms_gec_v2(None);
    let url = format!(
        "wss://{BASE_URL}/edge/v1?TrustedClientToken={TRUSTED_CLIENT_TOKEN}&ConnectionId={conn_id}&Sec-MS-GEC={gec}&Sec-MS-GEC-Version={SEC_MS_GEC_VERSION}"
    );
    let mut req = match url.into_client_request() {
        Ok(r) => r,
        Err(e) => return AttemptOutcome::Failed(e.to_string()),
    };
    let mut muid_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut muid_bytes);
    let ua = format!("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/{CHROMIUM_MAJOR}.0.0.0");
    let cookie = format!("muid={};", hex::encode_upper(muid_bytes));
    let headers = req.headers_mut();
    headers.insert("Pragma", HeaderValue::from_static("no-cache"));
    headers.insert("Cache-Control", HeaderValue::from_static("no-cache"));
    headers.insert("Origin", HeaderValue::from_static("chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"));
    if let Ok(v) = HeaderValue::from_str(&ua) { headers.insert("User-Agent", v); }
    headers.insert("Accept-Language", HeaderValue::from_static("zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7"));
    if let Ok(v) = HeaderValue::from_str(&cookie) { headers.insert("Cookie", v); }

    let connect_res = tokio::time::timeout(Duration::from_secs(7), tokio_tungstenite::connect_async(req)).await;
    let (mut ws, _) = match connect_res {
        Ok(Ok(pair)) => pair,
        Ok(Err(WsError::Http(resp))) if resp.status().as_u16() == 403 => {
            if let Some(date) = resp.headers().get("date").and_then(|v| v.to_str().ok()) {
                return AttemptOutcome::ClockSkew(date.to_string());
            }
            return AttemptOutcome::Failed("Edge TTS handshake 403".into());
        }
        Ok(Err(e)) => return AttemptOutcome::Failed(format!("WS connect error: {e}")),
        Err(_) => return AttemptOutcome::Failed("WS connect timeout".into()),
    };

    let ts = js_utc_timestamp();
    let cfg_msg = format!(
        "X-Timestamp:{ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n\
         {{\"context\":{{\"synthesis\":{{\"audio\":{{\"metadataoptions\":{{\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"}},\"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}}}}}\r\n"
    );
    let ssml = format!(
        "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>\
         <voice name='{voice}'><prosody pitch='+0Hz' rate='{rate}' volume='+0%'>{}</prosody></voice></speak>",
        escape_xml(text)
    );
    let ssml_msg = format!(
        "X-RequestId:{conn_id}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:{ts}Z\r\nPath:ssml\r\n\r\n{ssml}"
    );
    if ws.send(Message::Text(cfg_msg.into())).await.is_err() || ws.send(Message::Text(ssml_msg.into())).await.is_err() {
        return AttemptOutcome::Failed("WS send failed".into());
    }

    let mut audio = Vec::with_capacity(16 * 1024);
    let read_res = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(frame) = ws.next().await {
            match frame {
                Ok(Message::Text(txt)) => {
                    if txt.contains("Path:turn.end") { break; }
                }
                Ok(Message::Binary(bin)) => {
                    if bin.len() > 2 {
                        let header_len = u16::from_be_bytes([bin[0], bin[1]]) as usize;
                        let start = 2 + header_len;
                        if start < bin.len() {
                            if let Ok(hdr) = std::str::from_utf8(&bin[2..start]) {
                                if hdr.contains("Path:audio") { audio.extend_from_slice(&bin[start..]); }
                            }
                        }
                    }
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
    }).await;
    let _ = ws.close(None).await;
    if read_res.is_err() && audio.is_empty() {
        return AttemptOutcome::Failed("Edge TTS read timeout".into());
    }
    if audio.is_empty() {
        AttemptOutcome::Failed("Edge TTS returned empty audio".into())
    } else {
        AttemptOutcome::Audio(audio)
    }
}

pub async fn synthesize_xiaoxiao_mp3(text: &str, speed: f64) -> Result<Vec<u8>> {
    let cleaned = clean_text_for_speech(text);
    if cleaned.is_empty() {
        return Err(anyhow!("empty speech text"));
    }
    let rate = format_rate(if speed.is_finite() && speed > 0.0 { speed } else { 1.0 });
    match attempt_synthesize(&cleaned, BUILTIN_NEURAL_VOICE, &rate).await {
        AttemptOutcome::Audio(bytes) => Ok(bytes),
        AttemptOutcome::ClockSkew(server_date) => {
            if let Ok(dt) = DateTime::parse_from_rfc2822(&server_date) {
                let skew_ms = dt.timestamp_millis() - Utc::now().timestamp_millis();
                CLOCK_SKEW_MS.store(skew_ms, Ordering::Relaxed);
            }
            match attempt_synthesize(&cleaned, BUILTIN_NEURAL_VOICE, &rate).await {
                AttemptOutcome::Audio(bytes) => Ok(bytes),
                AttemptOutcome::ClockSkew(d) => Err(anyhow!("Edge TTS 403 after skew retry ({d})")),
                AttemptOutcome::Failed(e) => Err(anyhow!("{e}")),
            }
        }
        AttemptOutcome::Failed(e) => Err(anyhow!("{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sec_ms_gec_v2_format_is_deterministic_hex_pair() {
        let a = generate_sec_ms_gec_v2(Some(1_700_000_000.0));
        let b = generate_sec_ms_gec_v2(Some(1_700_000_000.0));
        assert_eq!(a, b);
        let parts: Vec<&str> = a.split('-').collect();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].len(), 16);
        assert_eq!(parts[1].len(), 64);
        assert!(parts.iter().all(|p| p.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase())));
    }

    #[test]
    fn clean_text_strips_markdown_and_code_blocks() {
        let out = clean_text_for_speech("## 标题\n**你好** `rust`\n```rs\nfn main() {}\n```\n完成");
        assert!(out.contains("标题"));
        assert!(out.contains("你好"));
        assert!(out.contains("代码片段已略过"));
        assert!(!out.contains("fn main"));
    }
}
