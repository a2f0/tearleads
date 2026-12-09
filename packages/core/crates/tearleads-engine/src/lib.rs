//! Target-neutral Tearleads client engine runtime uniting native/`wasm32`
//! Loro CRDT documents, all 26 document projectors, transactional SQLite
//! materialization over [`tearleads_client::ports::StoragePort`], encrypted
//! blob v2 streaming, and `.tbu` v19 backup export/restore pipelines.

/// End-to-end `.tbu` v19 local backup codec, export, and verified restore.
pub mod backup;
/// Encrypted Blob Store v2 chunked AES-256-GCM streaming and PBKDF2-SHA256.
pub mod blobs;
/// Native and `wasm32` Loro CRDT runtime and structured document shape helpers.
pub mod crdt;
/// Transactional SQLite projection materializer over `StoragePort`.
pub mod materializer;
/// All 26 Tearleads document projectors (titles, validation, search, calendar,
/// and `contact_projection` row extraction).
pub mod projectors;

#[cfg(test)]
mod backup_e2e_tests;
#[cfg(test)]
mod backup_refusal_tests;
#[cfg(test)]
mod backup_tests;
#[cfg(test)]
mod blobs_tests;
#[cfg(test)]
mod crdt_interop_tests;
#[cfg(test)]
mod materializer_tests;
#[cfg(test)]
mod projector_parity_tests;
#[cfg(test)]
mod redaction_tests;
#[cfg(test)]
mod test_support;
