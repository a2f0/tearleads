//! Property and fuzz test harnesses for `@tearleads/core`.
//!
//! Harnesses live under `#[cfg(test)]` modules here (rather than separate
//! `tests/*.rs` binaries) so `[workspace.lints.rust]`'s
//! `unused_crate_dependencies` check passes cleanly across `[dev-dependencies]`
//! in a single test compilation unit. They execute automatically under
//! `cargo test --workspace` (using `bolero`'s built-in shrinking/corpus runner)
//! and can also be driven by libFuzzer via `cargo bolero test --engine
//! libfuzzer` without adding any dependencies or bytes to `tearleads-wasm`.

#[cfg(test)]
mod attachments;
#[cfg(test)]
mod backup;
#[cfg(test)]
mod canonical;
#[cfg(test)]
mod client_and_viewmodels;
#[cfg(test)]
mod crypto;
#[cfg(test)]
mod engine;
#[cfg(test)]
mod kani_proofs;
#[cfg(test)]
mod keying;
#[cfg(test)]
mod lean_backup_vectors;
#[cfg(test)]
mod repos;
#[cfg(test)]
mod rpc_dispatch;
#[cfg(test)]
mod schema;
#[cfg(test)]
mod storage_session;
#[cfg(test)]
mod transparency;
