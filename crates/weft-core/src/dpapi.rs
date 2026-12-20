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

/// Unseal a secret previously encrypted by `protect_secret`, with legacy plaintext compatibility.
pub fn unprotect_secret(sealed: &str) -> Result<String, String> {
    if sealed.is_empty() {
        return Ok(String::new());
    }
    if let Some(b64) = sealed.strip_prefix(DPAPI_PREFIX) {
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{LocalFree, HLOCAL};
            use windows::Win32::Security::Cryptography::{
                CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
            };

            let mut cipher = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("dpapi base64 decode: {e}"))?;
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
                String::from_utf8(slice).map_err(|e| format!("dpapi utf8 decode: {e}"))
            }
        }
        #[cfg(not(windows))]
        {
            let _ = b64;
            Err("DPAPI blob cannot be decrypted on non-Windows host".to_string())
        }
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
}
