//! Property and fuzz test harnesses for `@tearleads/core`.
//!
//! All harnesses are compiled under `#[cfg(test)]` so they execute
//! automatically under `cargo test --workspace` (using `bolero`'s built-in
//! shrinking/corpus runner) and can also be driven by libFuzzer or Kani via
//! `cargo bolero test` without adding any dependencies or bytes to
//! `tearleads-wasm`.

#[cfg(test)]
mod backup;
#[cfg(test)]
mod canonical;
#[cfg(test)]
mod client_and_viewmodels;
#[cfg(test)]
mod crypto;
#[cfg(test)]
mod keying;
#[cfg(test)]
mod rpc_dispatch;
#[cfg(test)]
mod transparency;
