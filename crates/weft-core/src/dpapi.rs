//! Windows DPAPI credential sealing + atomic local credential store.
//! Replaces volatile in-memory Maps with OS-protected per-user encryption on Windows.

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const DPAPI_PREFIX: &str = "dpapi:v1:";
const FALLBACK_PREFIX: &str = "plain:v1:";

#[derive(Debug, Default, Serialize, Deserialize)]
struct VaultFile {
    version: u32,
    entries: BTreeMap<String, String>,
}

/// Seal a secret string using Windows CryptProtectData (user-scoped DPAPI).
pub fn protect_secret(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{LocalFree, HLOCAL};
        use windows::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let mut bytes = plaintext.as_bytes().to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptProtectData(
                &in_blob,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
            .map_err(|e| format!("CryptProtectData failed: {e}"))?;
            let slice =
                std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
            let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
            Ok(format!(
                "{DPAPI_PREFIX}{}",
                base64::engine::general_purpose::STANDARD.encode(slice)
            ))
        }
    }
    #[cfg(not(windows))]
    {
        Ok(format!(
            "{FALLBACK_PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode(plaintext.as_bytes())
        ))
    }
}

/// Unseal raw bytes encrypted by Windows CryptProtectData (user-scoped DPAPI).
pub fn unprotect_raw_bytes(cipher_bytes: &[u8]) -> Result<Vec<u8>, String> {
    if cipher_bytes.is_empty() {
        return Ok(Vec::new());
    }
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{LocalFree, HLOCAL};
        use windows::Win32::Security::Cryptography::{
            CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let mut cipher = cipher_bytes.to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: cipher.len() as u32,
            pbData: cipher.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptUnprotectData(
                &in_blob,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
            .map_err(|e| format!("CryptUnprotectData failed: {e}"))?;
            let slice =
                std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
            let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
            Ok(slice)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = cipher_bytes;
        Err("DPAPI blob cannot be decrypted on non-Windows host".to_string())
    }
}

/// Decrypt a Chromium/Electron `v10`/`v11` AES-256-GCM payload using a 32-byte key.
pub fn decrypt_v10_aes_gcm(key_32: &[u8; 32], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};

    if ciphertext.len() < 3 + 12 + 16 {
        return Err("v10 ciphertext too short".to_string());
    }
    let prefix = &ciphertext[..3];
    if prefix != b"v10" && prefix != b"v11" {
        return Err("not a v10/v11 Electron safeStorage blob".to_string());
    }
    let cipher = Aes256Gcm::new(key_32.into());
    let nonce = Nonce::from_slice(&ciphertext[3..15]);
    cipher
        .decrypt(nonce, &ciphertext[15..])
        .map_err(|_| "AES-256-GCM decryption failed".to_string())
}

/// Decrypt a legacy Electron `safeStorage.encryptString` file (e.g. `weftmate-model.enc`)
/// using Chromium's DPAPI-wrapped master key in `Local State` (`os_crypt.encrypted_key`).
/// Checks `data_dir/Local State` as well as `%APPDATA%\WeftMate\Local State` and `%APPDATA%\M-Weft\Local State`.
pub fn decrypt_electron_safe_storage(data_dir: &Path, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    if ciphertext.len() >= 3 + 12 + 16 && (&ciphertext[..3] == b"v10" || &ciphertext[..3] == b"v11") {
        let mut candidates = vec![data_dir.join("Local State")];
        if let Ok(appdata) = std::env::var("APPDATA") {
            let base = Path::new(&appdata);
            for folder in ["WeftMate", "M-Weft", "com.memoweft.weftmate"] {
                let cand = base.join(folder).join("Local State");
                if !candidates.contains(&cand) {
                    candidates.push(cand);
                }
            }
        }
        let mut last_err = "no Local State candidate found".to_string();
        for ls_path in candidates {
            let Ok(local_state_raw) = std::fs::read_to_string(&ls_path) else {
                continue;
            };
            let Ok(local_state) = serde_json::from_str::<serde_json::Value>(&local_state_raw) else {
                continue;
            };
            let Some(enc_b64) = local_state
                .pointer("/os_crypt/encrypted_key")
                .and_then(serde_json::Value::as_str)
            else {
                continue;
            };
            let Ok(enc_bytes) = base64::engine::general_purpose::STANDARD.decode(enc_b64.trim()) else {
                continue;
            };
            let Some(dpapi_blob) = enc_bytes.strip_prefix(b"DPAPI") else {
                continue;
            };
            match unprotect_raw_bytes(dpapi_blob) {
                Ok(raw_key) if raw_key.len() == 32 => {
                    let mut key_32 = [0u8; 32];
                    key_32.copy_from_slice(&raw_key);
                    match decrypt_v10_aes_gcm(&key_32, ciphertext) {
                        Ok(plain) => return Ok(plain),
                        Err(e) => last_err = e,
                    }
                }
                Ok(raw_key) => last_err = format!("unexpected os_crypt key length: {}", raw_key.len()),
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    } else {
        unprotect_raw_bytes(ciphertext)
    }
}

/// Unseal a secret previously encrypted by `protect_secret`, with legacy plaintext compatibility.
pub fn unprotect_secret(sealed: &str) -> Result<String, String> {
    if sealed.is_empty() {
        return Ok(String::new());
    }
    if let Some(b64) = sealed.strip_prefix(DPAPI_PREFIX) {
        let cipher = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("dpapi base64 decode: {e}"))?;
        let slice = unprotect_raw_bytes(&cipher)?;
        String::from_utf8(slice).map_err(|e| format!("dpapi utf8 decode: {e}"))
    } else if let Some(b64) = sealed.strip_prefix(FALLBACK_PREFIX) {
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("fallback base64 decode: {e}"))?;
        String::from_utf8(raw).map_err(|e| format!("fallback utf8 decode: {e}"))
    } else {
        Ok(sealed.to_string())
    }
}

/// Disk-backed credential map storing each secret sealed with DPAPI.
pub struct CredentialVault {
    path: PathBuf,
}

impl CredentialVault {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            path: data_dir.join("credentials.dpapi.json"),
        }
    }

    fn load(&self) -> VaultFile {
        std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|s| serde_json::from_str::<VaultFile>(&s).ok())
            .unwrap_or_else(|| VaultFile {
                version: 1,
                entries: BTreeMap::new(),
            })
    }

    fn save(&self, vault: &VaultFile) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(vault).map_err(|e| e.to_string())?;
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &self.path).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, String> {
        let vault = self.load();
        match vault.entries.get(key) {
            Some(sealed) => unprotect_secret(sealed).map(Some),
            None => Ok(None),
        }
    }

    pub fn set(&self, key: &str, plaintext: &str) -> Result<(), String> {
        let mut vault = self.load();
        vault.version = 1;
        vault
            .entries
            .insert(key.to_string(), protect_secret(plaintext)?);
        self.save(&vault)
    }

    pub fn remove(&self, key: &str) -> Result<bool, String> {
        let mut vault = self.load();
        let existed = vault.entries.remove(key).is_some();
        if existed {
            self.save(&vault)?;
        }
        Ok(existed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_round_trip_and_vault_persistence() {
        let secret = "sk-mweft-测试密钥-2026!@#";
        let sealed = protect_secret(secret).unwrap();
        assert_ne!(sealed, secret);
        assert_eq!(unprotect_secret(&sealed).unwrap(), secret);

        let dir = std::env::temp_dir().join(format!("mweft-dpapi-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let vault = CredentialVault::new(&dir);
        vault.set("api:deepseek", secret).unwrap();
        assert_eq!(vault.get("api:deepseek").unwrap().as_deref(), Some(secret));
        assert!(vault.remove("api:deepseek").unwrap());
        assert_eq!(vault.get("api:deepseek").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn electron_v10_aes_gcm_round_trip() {
        use aes_gcm::aead::{Aead, KeyInit};
        use aes_gcm::{Aes256Gcm, Nonce};
        let key = [7u8; 32];
        let nonce_bytes = [9u8; 12];
        let payload = br#"{"schemaVersion":2,"credentials":{"p1":"sk-test-123"}}"#;
        let cipher = Aes256Gcm::new((&key).into());
        let mut blob = b"v10".to_vec();
        blob.extend_from_slice(&nonce_bytes);
        blob.extend_from_slice(&cipher.encrypt(Nonce::from_slice(&nonce_bytes), payload.as_ref()).unwrap());
        let decrypted = decrypt_v10_aes_gcm(&key, &blob).unwrap();
        assert_eq!(decrypted, payload);
    }
}
