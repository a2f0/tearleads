#[cfg(test)]
pub(in crate::sync) mod content_key_authority_tests;
#[cfg(test)]
pub(in crate::sync) mod content_key_rotation_tests;
#[cfg(test)]
pub(in crate::sync) mod content_key_signer_device;
#[cfg(test)]
pub(in crate::sync) mod content_key_signer_fixture;
#[cfg(test)]
pub(in crate::sync) mod content_key_signer_folder;
#[cfg(test)]
pub(in crate::sync) mod content_key_signer_tests;
/// Auth challenge signing and user key-epoch / sealed-user-keyring crypto.
pub mod crypto;
/// Attachment blob v2 chunked AEAD framing and RFC 1321 MD5 (`Content-MD5`).
pub mod crypto_blobs;
/// Document DEK commitments, sealed DEK keyrings, and DEK predecessor bridges.
pub mod crypto_dek;
/// Document DEK keyring and predecessor bridge sealing.
pub(crate) mod crypto_dek_seal;
/// Document DEK ML-KEM wrapping, writer-signed bundle authoring, and canonical hashing.
pub mod crypto_dek_wrap;
/// Container KEK ML-KEM wrapping, sealed KEK keyrings, and predecessor bridges.
pub mod crypto_kek;
/// Container KEK keyring & bridge sealing and `keyringEntriesOverride` lineage validation.
pub(crate) mod crypto_kek_seal;
/// Container KEK recipient wrapping/unwrapping and canonical KEK part hashing.
pub mod crypto_kek_wrap;
/// Document Loro update record AEAD encryption and decryption.
pub mod crypto_records;
/// Explicit wire-JSON artifact canonical hashing and signing boundary.
pub(crate) mod crypto_wire;
#[cfg(test)]
mod crypto_wire_tests;
/// Keyrings and predecessor bridges of documents and containers.
pub(crate) mod epoch_keys;
/// Opening an encrypted record, with a check of the crypto backend if it refuses.
mod record_opening;
/// Steps that sealing and opening user, container and document keys share.
pub(crate) mod sealing;
#[cfg(test)]
mod sealing_tests;
