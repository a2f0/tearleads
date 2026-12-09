//! Target-neutral Tearleads client engine runtime uniting native/`wasm32`
//! Loro CRDT documents, all 26 document projectors, and transactional SQLite
//! materialization over [`tearleads_client::ports::StoragePort`].

/// Native and `wasm32` Loro CRDT runtime and structured document shape helpers.
pub mod crdt;
/// Transactional SQLite projection materializer over `StoragePort`.
pub mod materializer;
/// All 26 Tearleads document projectors (titles, validation, search, calendar,
/// and `contact_projection` row extraction).
pub mod projectors;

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
