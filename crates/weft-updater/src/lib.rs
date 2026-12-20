//! Ed25519 manifest signature verifier and WMDELTA1 streaming binary delta patcher.
//! Wire-compatible with weftmate.com update feeds and signed manifests.

use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use thiserror::Error;
use weft_core::crypto::verify_ed25519_pem;

pub const DEFAULT_TRUSTED_KEY_ID: &str = "155196140f611dc8eab281601506c5d3";
pub const DEFAULT_TRUSTED_PUBLIC_PEM: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAx9STi0CUrB7PDaDMDHKuwbOIl17SoWoVFsEZdLMHZQY=\n-----END PUBLIC KEY-----\n";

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
}

pub fn verify_update_signature(payload: &[u8], sig_base64: &str) -> Result<(), UpdaterError> {
    verify_ed25519_pem(DEFAULT_TRUSTED_PUBLIC_PEM, payload, sig_base64)
        .map_err(|e| UpdaterError::SignatureFailed(e.to_string()))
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
}
