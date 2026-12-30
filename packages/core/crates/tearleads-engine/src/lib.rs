//! Target-neutral Tearleads client engine runtime uniting native/`wasm32`
//! Loro CRDT documents, all 26 document projectors, transactional SQLite
//! materialization over [`tearleads_client::ports::StoragePort`], encrypted
//! blob v2 streaming, and `.tbu` v19 backup export/restore pipelines.

/// Organization administration and Root administration imperative workflows.
pub mod admin;
/// User registration, device enrollment/management, multi-device pairing, 2FA,
/// and active session workflows over `tearleads-client` ports.
pub mod auth;
/// End-to-end `.tbu` v19 local backup codec, export, and verified restore.
pub mod backup;
/// Encrypted Blob Store v2 chunked AES-256-GCM streaming and PBKDF2-SHA256.
pub mod blobs;
/// Native and `wasm32` Loro CRDT runtime and structured document shape helpers.
pub mod crdt;
/// Interactive CRDT document editing sessions, history timeline replay & blame,
/// bounded FTS5/calendar/container backfill, and device-first local projections.
pub mod editing;
/// Compact, infallible `serde_json::Value` object/array builders for WASM size.
pub mod json_build;
/// Local keyring persistence, HKDF purpose derivation, and PIN double-wrapping.
pub mod keyring;
/// Transactional SQLite projection materializer over `StoragePort`.
pub mod materializer;
/// All 26 Tearleads document projectors (titles, validation, search, calendar,
/// and `contact_projection` row extraction).
pub mod projectors;
/// Offline `.tlproof` v1 provenance bundle export and verification.
pub mod provenance;
/// Continuity & demo dataset seeding, deterministic derivations, `verify-seed`,
/// and `seed-sync-refusals` fixture generation.
pub mod seed;
/// Target-neutral imperative sync transport, PQC/AEAD/HKDF crypto codecs,
/// authentication/device-chain verification, and principal policy sync.
pub mod sync;
/// Atomic Gate 3 transparency-log proof verification, dual-pin CAS, freshness,
/// and durable `security_incidents` enforcement over `StoragePort`.
pub(crate) mod transparency;
/// Target-neutral mountable Virtual Filesystem (VFS) projection and sync-ready
/// in-place note editing over `StoragePort` + `BlobStorePort` + `RngPort`.
pub mod vfs;

#[cfg(test)]
mod materializer_avatar_tests;
#[cfg(test)]
mod materializer_calendar_tests;
#[cfg(test)]
mod materializer_tests;
#[cfg(test)]
mod redaction_tests;
#[cfg(test)]
mod storage_full_tests;
#[cfg(test)]
mod test_support;
