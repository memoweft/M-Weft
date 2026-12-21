//! Ed25519 manifest signature verifier and WMDELTA1 streaming binary delta patcher.
//! Wire-compatible with weftmate.com update feeds and signed manifests.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use thiserror::Error;
use weft_core::crypto::verify_ed25519_pem;

pub const DEFAULT_TRUSTED_KEY_ID: &str = "155196140f611dc8eab281601506c5d3";
pub const DEFAULT_TRUSTED_PUBLIC_PEM: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAx9STi0CUrB7PDaDMDHKuwbOIl17SoWoVFsEZdLMHZQY=\n-----END PUBLIC KEY-----\n";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFileEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedManifest {
    pub layer: String,
    pub version: String,
    pub channel: String,
    pub asset_base: String,
    pub release_notes: String,
    pub published_at: String,
    pub files: Vec<ManifestFileEntry>,
}

#[derive(Debug, Error)]
pub enum UpdaterError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid WMDELTA1 magic header")]
    InvalidMagic,
    #[error("reconstructed file size or SHA-256 mismatch")]
    IntegrityMismatch,
    #[error("signature verification failed: {0}")]
    SignatureFailed(String),
    #[error("invalid manifest: {0}")]
    InvalidManifest(String),
}

pub fn verify_update_signature(payload: &[u8], sig_base64: &str) -> Result<(), UpdaterError> {
    verify_ed25519_pem(DEFAULT_TRUSTED_PUBLIC_PEM, payload, sig_base64)
        .map_err(|e| UpdaterError::SignatureFailed(e.to_string()))
}

/// Deterministic canonical JSON matching `src/personal-update/manifest.mjs` (`canonicalJson`).
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let pairs: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let ks = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string());
                    format!("{ks}:{}", canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", pairs.join(","))
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".to_string()),
    }
}

/// Canonical payload bytes signed by Ed25519 (top-level object with `"signature"` omitted).
pub fn manifest_signed_bytes(manifest: &Value) -> Vec<u8> {
    let Some(obj) = manifest.as_object() else {
        return Vec::new();
    };
    let mut filtered = serde_json::Map::new();
    for (k, v) in obj {
        if k != "signature" {
            filtered.insert(k.clone(), v.clone());
        }
    }
    canonical_json(&Value::Object(filtered)).into_bytes()
}

/// Verify an Ed25519-signed `manifest-app.json` against the built-in trust root.
pub fn verify_signed_manifest(
    manifest: &Value,
    expected_layer: &str,
    expected_channel: &str,
) -> Result<VerifiedManifest, UpdaterError> {
    let sig = manifest
        .get("signature")
        .ok_or_else(|| UpdaterError::SignatureFailed("missing signature".into()))?;
    let algo = sig.get("algorithm").and_then(Value::as_str).unwrap_or("");
    let kid = sig.get("keyId").and_then(Value::as_str).unwrap_or("");
    let sig_b64 = sig.get("value").and_then(Value::as_str).unwrap_or("");
    if algo != "Ed25519" || kid != DEFAULT_TRUSTED_KEY_ID {
        return Err(UpdaterError::SignatureFailed("untrusted signature keyId or algorithm".into()));
    }
    let payload = manifest_signed_bytes(manifest);
    verify_update_signature(&payload, sig_b64)?;

    let schema = manifest.get("schemaVersion").and_then(Value::as_u64).unwrap_or(0);
    let layer = manifest.get("layer").and_then(Value::as_str).unwrap_or("");
    let channel = manifest.get("channel").and_then(Value::as_str).unwrap_or("");
    let version = manifest.get("version").and_then(Value::as_str).unwrap_or("");
    if schema != 1 || layer != expected_layer || channel != expected_channel || version.is_empty() {
        return Err(UpdaterError::InvalidManifest("schema/layer/channel/version mismatch".into()));
    }
    let raw_files = manifest
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| UpdaterError::InvalidManifest("missing files array".into()))?;
    let mut files = Vec::with_capacity(raw_files.len());
    for f in raw_files {
        let p = f.get("path").and_then(Value::as_str).unwrap_or("").trim();
        let sz = f.get("size").and_then(Value::as_u64).unwrap_or(0);
        let sha = f.get("sha256").and_then(Value::as_str).unwrap_or("");
        if p.is_empty() || p.contains("..") || p.contains('\\') || sha.len() != 64 {
            return Err(UpdaterError::InvalidManifest(format!("invalid file entry: {p}")));
        }
        files.push(ManifestFileEntry {
            path: p.to_string(),
            size: sz,
            sha256: sha.to_ascii_lowercase(),
        });
    }
    if files.is_empty() {
        return Err(UpdaterError::InvalidManifest("empty files list".into()));
    }
    Ok(VerifiedManifest {
        layer: layer.to_string(),
        version: version.to_string(),
        channel: channel.to_string(),
        asset_base: manifest
            .get("assetBase")
            .and_then(Value::as_str)
            .unwrap_or("./")
            .to_string(),
        release_notes: manifest
            .get("releaseNotes")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        published_at: manifest
            .get("publishedAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        files,
    })
}

/// SemVer comparator (`X.Y.Z[-prerelease]`). Stable > prerelease for same core version.
pub fn compare_semver(a: &str, b: &str) -> Ordering {
    fn split(v: &str) -> ([u64; 3], Option<&str>) {
        let (core, pre) = match v.trim().split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (v.trim(), None),
        };
        let mut nums = [0u64; 3];
        for (i, part) in core.split('.').take(3).enumerate() {
            nums[i] = part.parse::<u64>().unwrap_or(0);
        }
        (nums, pre)
    }
    let (an, ap) = split(a);
    let (bn, bp) = split(b);
    match an.cmp(&bn) {
        Ordering::Equal => match (ap, bp) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(x), Some(y)) => {
                let xs: Vec<&str> = x.split('.').collect();
                let ys: Vec<&str> = y.split('.').collect();
                for i in 0..xs.len().max(ys.len()) {
                    match (xs.get(i), ys.get(i)) {
                        (None, Some(_)) => return Ordering::Less,
                        (Some(_), None) => return Ordering::Greater,
                        (Some(xi), Some(yi)) => {
                            if xi == yi {
                                continue;
                            }
                            return match (xi.parse::<u64>(), yi.parse::<u64>()) {
                                (Ok(xn), Ok(yn)) => xn.cmp(&yn),
                                (Ok(_), Err(_)) => Ordering::Less,
                                (Err(_), Ok(_)) => Ordering::Greater,
                                (Err(_), Err(_)) => xi.cmp(yi),
                            };
                        }
                        (None, None) => break,
                    }
                }
                Ordering::Equal
            }
        },
        other => other,
    }
}

/// Apply a verified WMDELTA1 binary delta patch in streaming 4 MiB chunks.
pub fn apply_wmdelta1(old_path: &Path, delta_path: &Path, out_path: &Path) -> Result<(u64, String), UpdaterError> {
    let mut old_f = File::open(old_path)?;
    let mut patch_f = File::open(delta_path)?;
    let mut out_f = File::create(out_path)?;

    let mut magic = [0u8; 8];
    patch_f.read_exact(&mut magic)?;
    if &magic != b"WMDELTA1" {
        return Err(UpdaterError::InvalidMagic);
    }

    let mut expected_sha = [0u8; 32];
    patch_f.read_exact(&mut expected_sha)?;

    let mut hdr = [0u8; 12];
    patch_f.read_exact(&mut hdr)?;
    let expected_size = u64::from_le_bytes(hdr[0..8].try_into().map_err(|_| UpdaterError::InvalidMagic)?);
    let op_count = u32::from_le_bytes(hdr[8..12].try_into().map_err(|_| UpdaterError::InvalidMagic)?);

    let mut hasher = Sha256::new();
    let mut written: u64 = 0;
    let mut buf = vec![0u8; 4 * 1024 * 1024];

    for _ in 0..op_count {
        let mut kind = [0u8; 1];
        patch_f.read_exact(&mut kind)?;
        if kind[0] == 0 {
            let mut copy_hdr = [0u8; 16];
            patch_f.read_exact(&mut copy_hdr)?;
            let off = u64::from_le_bytes(copy_hdr[0..8].try_into().map_err(|_| UpdaterError::InvalidMagic)?);
            let mut rem = u64::from_le_bytes(copy_hdr[8..16].try_into().map_err(|_| UpdaterError::InvalidMagic)?);
            old_f.seek(SeekFrom::Start(off))?;
            while rem > 0 {
                let want = (rem as usize).min(buf.len());
                old_f.read_exact(&mut buf[..want])?;
                out_f.write_all(&buf[..want])?;
                hasher.update(&buf[..want]);
                written += want as u64;
                rem -= want as u64;
            }
        } else {
            let mut lit_hdr = [0u8; 8];
            patch_f.read_exact(&mut lit_hdr)?;
            let mut rem = u64::from_le_bytes(lit_hdr);
            while rem > 0 {
                let want = (rem as usize).min(buf.len());
                patch_f.read_exact(&mut buf[..want])?;
                out_f.write_all(&buf[..want])?;
                hasher.update(&buf[..want]);
                written += want as u64;
                rem -= want as u64;
            }
        }
    }
    out_f.flush()?;

    let digest = hasher.finalize();
    if written != expected_size || digest.as_slice() != expected_sha {
        let _ = std::fs::remove_file(out_path);
        return Err(UpdaterError::IntegrityMismatch);
    }
    Ok((written, hex::encode(digest)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_wmdelta1_and_verifies_sha256() {
        let dir = std::env::temp_dir().join(format!("weft-delta-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let old_p = dir.join("old.bin");
        let delta_p = dir.join("patch.delta");
        let out_p = dir.join("new.bin");

        let old_data = b"HELLO_WEFT_OLD_PAYLOAD_1234567890";
        let expected = b"HELLO_WEFT_RUST_NEW_PAYLOAD_1234567890";
        std::fs::write(&old_p, old_data).unwrap();

        let digest = Sha256::digest(expected);
        let mut patch = Vec::new();
        patch.extend_from_slice(b"WMDELTA1");
        patch.extend_from_slice(&digest);
        patch.extend_from_slice(&(expected.len() as u64).to_le_bytes());
        patch.extend_from_slice(&3u32.to_le_bytes());
        // op 1: copy "HELLO_WEFT_" (0..11)
        patch.push(0);
        patch.extend_from_slice(&0u64.to_le_bytes());
        patch.extend_from_slice(&11u64.to_le_bytes());
        // op 2: literal "RUST_NEW" (8 bytes)
        patch.push(1);
        patch.extend_from_slice(&8u64.to_le_bytes());
        patch.extend_from_slice(b"RUST_NEW");
        // op 3: copy "_PAYLOAD_1234567890" (14..33)
        patch.push(0);
        patch.extend_from_slice(&14u64.to_le_bytes());
        patch.extend_from_slice(&19u64.to_le_bytes());
        std::fs::write(&delta_p, patch).unwrap();

        let (sz, sha) = apply_wmdelta1(&old_p, &delta_p, &out_p).unwrap();
        assert_eq!(sz as usize, expected.len());
        assert_eq!(sha, hex::encode(digest));
        assert_eq!(std::fs::read(&out_p).unwrap(), expected);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn canonical_json_and_semver_match_js_contract() {
        let val = serde_json::json!({
            "z": 1,
            "a": { "d": true, "b": "ok" },
            "signature": { "algorithm": "Ed25519", "keyId": "x", "value": "y" }
        });
        let bytes = String::from_utf8(manifest_signed_bytes(&val)).unwrap();
        assert_eq!(bytes, r#"{"a":{"b":"ok","d":true},"z":1}"#);
        assert_eq!(compare_semver("2.0.0", "1.3.1"), Ordering::Greater);
        assert_eq!(compare_semver("2.0.0", "2.0.0-preview.1"), Ordering::Greater);
        assert_eq!(compare_semver("2.0.0-preview.2", "2.0.0-preview.10"), Ordering::Less);
        assert_eq!(compare_semver("2.0.0", "2.0.0"), Ordering::Equal);
    }
}
