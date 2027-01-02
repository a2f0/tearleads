//! Reusable native Rust host runtime for Tearleads CLI, desktop, and
//! FUSE / `FileProvider` virtual-filesystem hosts.
//!
//! Provides production implementations of `tearleads-client` I/O ports
//! (`NativeHttpPort`, `NativeWebSocketPort`, `NativeClock`, `NativeRng`),
//! OS Keychain / Linux Secret Service multi-identity credential management
//! (`OsKeychain`, `MemoryKeychain`, `RecoveryKeyStore`), HKDF-derived local
//! `SQLite3MultipleCiphers` + encrypted HMAC-named disk blob stores
//! (`NativeAccountStore`, `DiskBlobStore`, `StoreLock`), and a mountable
//! virtual filesystem seam (`vfs` read projection, `vfs_write` sync-ready
//! in-place note updates and safe tree export).

/// Persistent and ephemeral encrypted SQLite + blob store composition.
pub mod account_store;
/// Native wall-clock (`ClockPort`) and OS CSPRNG (`RngPort`).
pub mod clock_rng;
/// Crash-safe POSIX HMAC-named disk [`tearleads_engine::blobs::BlobStorePort`].
pub mod disk_blobs;
mod disk_blobs_source;
/// Platform data-directory resolution, `0700` directories, inventory, and cleanup.
pub mod disk_paths;
/// Structured native host runtime errors.
pub mod error;
/// Native HTTP transport port (`ureq` + `rustls` + cross-origin auth guard).
pub mod http_port;
/// Multi-identity index codec, label validation, and HKDF storage key derivation.
pub mod identity_index;
/// Multi-identity Keychain recovery-key store.
pub mod identity_store;
/// Safe pure-Rust OS Keychain / Linux Secret Service / in-memory credential backends.
pub mod keychain;
/// OS Keychain [`tearleads_client::ports::WrappingKeyPort`] adapter.
pub mod keychain_wrapping;
/// Cross-process exclusive store lock compatible with `storageLock.ts`.
pub mod store_lock;
mod store_lock_sys;
/// Deployment targets, API origin validation, and signing fingerprint checks.
pub mod targets;
mod tls;
/// Mountable Virtual Filesystem read projection over SQLite + blobs + Loro.
pub mod vfs;
/// Virtual Filesystem sync-ready in-place note updates (`vfs_update_note`) and tree export.
pub mod vfs_write;
/// Native WebSocket transport port (`tungstenite` + `rustls` + non-blocking poll).
pub mod ws_port;

#[cfg(test)]
use loro as _;

#[cfg(test)]
mod disk_blobs_stream_tests;
#[cfg(test)]
mod host_tests;
#[cfg(test)]
mod store_lock_tests;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod transport_tests;
#[cfg(test)]
mod vfs_tests;
#[cfg(test)]
mod vfs_write_tests;
