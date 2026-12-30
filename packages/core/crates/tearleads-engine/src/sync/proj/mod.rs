#[cfg(test)]
pub(in crate::sync) mod projection_cache_stale_tests;
#[cfg(test)]
pub(in crate::sync) mod projection_verify_doc_chain_tests;
pub(in crate::sync) mod projections_citations;
/// Wrap-backstop historical KEK/DEK recovery from keyrings, bridges, and retained wraps.
pub mod projections_logs;
/// Cryptographic verification of container/document manifest and content-key bundles.
pub(crate) mod projections_verify;
/// Wire bundle completion, citation digests, held-citation cache, and batch decoders.
pub mod projections_wire;
