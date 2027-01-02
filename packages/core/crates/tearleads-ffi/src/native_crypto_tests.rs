use tearleads_client::backup::header::{
    BACKUP_FLAG_ENCRYPTED, BACKUP_FORMAT_VERSION, encode_backup_chunk_header,
    encode_backup_file_header,
};
use tearleads_client::ports::{BulkCryptoPort, PortError};

use crate::native_crypto::NativeBulkCrypto;

#[test]
fn native_bulk_crypto_seals_opens_and_authenticates_backup_chunks() {
    let crypto = NativeBulkCrypto::new();
    let key = [0x5a_u8; 32];
    let salt = [0x3c_u8; 16];
    let base_iv = [0x17_u8; 12];

    let file_header = encode_backup_file_header(true, Some(100_000.0), &salt, &base_iv).unwrap();
    assert_eq!(file_header.len(), 56);
    assert_eq!(
        u16::from_be_bytes([file_header[12], file_header[13]]),
        BACKUP_FORMAT_VERSION
    );
    assert_eq!(
        u16::from_be_bytes([file_header[14], file_header[15]]),
        BACKUP_FLAG_ENCRYPTED
    );

    let plaintext = b"native sqlite backup chunk payload";
    let ciphertext_len = f64::from(u32::try_from(plaintext.len() + 16).unwrap());
    let chunk_header = encode_backup_chunk_header(0.0, 1, true, ciphertext_len).unwrap();
    let sealed = crypto
        .seal_backup_chunk(&key, &base_iv, 0, &file_header, &chunk_header, plaintext)
        .unwrap();
    let opened = crypto
        .open_backup_chunk(&key, &base_iv, 0, &file_header, &chunk_header, &sealed)
        .unwrap();
    assert_eq!(opened.as_slice(), plaintext);

    // Tampering with ciphertext or chunk index must fail authentication.
    let mut tampered = sealed.clone();
    tampered[0] ^= 0xff;
    assert!(matches!(
        crypto.open_backup_chunk(&key, &base_iv, 0, &file_header, &chunk_header, &tampered),
        Err(PortError::CryptoFailed(_))
    ));
    assert!(matches!(
        crypto.open_backup_chunk(&key, &base_iv, 1, &file_header, &chunk_header, &sealed),
        Err(PortError::CryptoFailed(_))
    ));
    assert!(matches!(
        crypto.aes_256_gcm_seal(&[0_u8; 16], &base_iv, &[], plaintext),
        Err(PortError::InvalidInput(_))
    ));
    assert!(matches!(
        crypto.aes_256_gcm_open(&key, &[0_u8; 8], &[], &sealed),
        Err(PortError::InvalidInput(_))
    ));
    assert_eq!(crypto.sha256(b"").len(), 32);
}
