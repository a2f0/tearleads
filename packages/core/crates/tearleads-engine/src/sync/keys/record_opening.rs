//! Opening an encrypted record, and telling a record that does not open from a
//! crypto backend that is broken. Matches `aesGcmRecordOpening.ts`.

use tearleads_client::ports::{BulkCryptoPort, PortError};
use zeroize::Zeroizing;

use crate::sync::SyncError;

const AES_GCM_TAG_BYTES: usize = 16;

/// Outcome of opening an AES-256-GCM record with bracketed canary verification.
pub(super) enum AeadRecordOpening {
    /// AEAD tag verified and plaintext opened.
    Opened(Zeroizing<Vec<u8>>),
    /// Two AES-GCM refusals bracketed by record-sized canaries under the same
    /// key and AAD (`ContentKeyCommitment.tla` / `aesGcmRecordOpening.ts`).
    ConfirmedRefused(String),
}

fn canary_plaintext(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| u8::try_from((i.wrapping_mul(31).wrapping_add(7)) & 0xff).unwrap_or(0))
        .collect()
}

fn round_trip_canary<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rec_key: &[u8; 32],
    aad: &[u8],
    canary_iv: &[u8; 12],
    expected: &[u8],
) -> Result<(), SyncError> {
    let sealed = crypto.aes_256_gcm_seal(rec_key, canary_iv, aad, expected)?;
    let opened = crypto.aes_256_gcm_open(rec_key, canary_iv, aad, &sealed)?;
    if opened.as_slice() != expected {
        return Err(SyncError::Port(PortError::CryptoFailed(
            "AES-GCM canary did not round-trip".to_owned(),
        )));
    }
    Ok(())
}

/// Opens an AES-256-GCM record matching `aesGcmRecordOpening.ts`:
/// on the first `PortError::CryptoFailed`, requires a record-sized canary
/// round-trip before and after a second refusal before blaming the record
/// (`ConfirmedRefused`). Any canary failure or non-auth port error propagates
/// as a non-void runtime error (`decrypt_runtime`).
pub(super) fn open_aes_gcm_record_with_canary<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rec_key: &[u8; 32],
    iv: &[u8; 12],
    aad: &[u8],
    ct: &[u8],
) -> Result<AeadRecordOpening, SyncError> {
    let first_err = match crypto.aes_256_gcm_open(rec_key, iv, aad, ct) {
        Ok(pt) => return Ok(AeadRecordOpening::Opened(Zeroizing::new(pt))),
        Err(PortError::CryptoFailed(msg)) => msg,
        Err(err) => return Err(SyncError::Port(err)),
    };
    let mut canary_iv_1 = *iv;
    let mut canary_iv_2 = *iv;
    for b in &mut canary_iv_1 {
        *b ^= 0xa5;
    }
    for b in &mut canary_iv_2 {
        *b ^= 0x5a;
    }
    let canary = canary_plaintext(ct.len().saturating_sub(AES_GCM_TAG_BYTES));
    round_trip_canary(crypto, rec_key, aad, &canary_iv_1, &canary)?;
    match crypto.aes_256_gcm_open(rec_key, iv, aad, ct) {
        Ok(pt) => return Ok(AeadRecordOpening::Opened(Zeroizing::new(pt))),
        Err(PortError::CryptoFailed(_)) => {}
        Err(err) => return Err(SyncError::Port(err)),
    }
    round_trip_canary(crypto, rec_key, aad, &canary_iv_2, &canary)?;
    Ok(AeadRecordOpening::ConfirmedRefused(first_err))
}
