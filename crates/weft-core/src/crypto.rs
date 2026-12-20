use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use ed25519_dalek::pkcs8::DecodePublicKey;
use rand::RngCore;
use sha2::{Digest, Sha256};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("invalid public key PEM")]
    InvalidPublicKey,
    #[error("invalid signature encoding")]
    InvalidSignatureEncoding,
    #[error("signature verification failed")]
    SignatureMismatch,
    #[error("encryption failed")]
    EncryptFailed,
    #[error("decryption failed")]
    DecryptFailed,
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub fn verify_ed25519_pem(public_pem: &str, payload: &[u8], sig_base64: &str) -> Result<(), CryptoError> {
    let vk = VerifyingKey::from_public_key_pem(public_pem).map_err(|_| CryptoError::InvalidPublicKey)?;
    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(sig_base64.trim())
        .map_err(|_| CryptoError::InvalidSignatureEncoding)?;
    let sig = Signature::from_slice(&sig_bytes).map_err(|_| CryptoError::InvalidSignatureEncoding)?;
    vk.verify(payload, &sig).map_err(|_| CryptoError::SignatureMismatch)
}

pub fn generate_key_32() -> [u8; 32] {
    let mut key = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut key);
    key
}

pub fn seal_secret_b64(key_32: &[u8; 32], plaintext: &[u8]) -> Result<String, CryptoError> {
    let boxed = seal_secret_box(key_32, plaintext)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(boxed))
}

pub fn open_secret_b64(key_32: &[u8; 32], encoded: &str) -> Result<Vec<u8>, CryptoError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|_| CryptoError::DecryptFailed)?;
    open_secret_box(key_32, &bytes)
}

pub fn seal_secret_box(key_32: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key_32.into());
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let mut ct = cipher
        .encrypt(nonce, plaintext)
        .map_err(|_| CryptoError::EncryptFailed)?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.append(&mut ct);
    Ok(out)
}

pub fn open_secret_box(key_32: &[u8; 32], sealed: &[u8]) -> Result<Vec<u8>, CryptoError> {
    if sealed.len() < 12 + 16 {
        return Err(CryptoError::DecryptFailed);
    }
    let cipher = ChaCha20Poly1305::new(key_32.into());
    let nonce = Nonce::from_slice(&sealed[..12]);
    cipher
        .decrypt(nonce, &sealed[12..])
        .map_err(|_| CryptoError::DecryptFailed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_and_open_round_trip() {
        let key = [42u8; 32];
        let msg = b"M-Weft Rust E2EE secret payload";
        let boxed = seal_secret_box(&key, msg).unwrap();
        assert_ne!(&boxed[12..], msg);
        let opened = open_secret_box(&key, &boxed).unwrap();
        assert_eq!(opened, msg);
    }
}
