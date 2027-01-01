/// Pure decision functions for create adoption, link deltas, and system-slot folding.
pub mod adopt_decisions;
pub(in crate::sync) mod adopt_parse;
pub mod current_folder;
pub(in crate::sync) mod document_access_parse;
/// Local-first verified attribution ledger settlement and offline synthesis.
pub mod document_attribution;
pub(in crate::sync) mod document_heads_parse;
/// Document link-set mutations (`POST /documents/{id}/link` and `/unlink`) and placement replay.
pub mod document_link_set;
pub(in crate::sync) mod document_link_set_authority;
#[cfg(test)]
pub(in crate::sync) mod document_link_set_authority_tests;
pub(in crate::sync) mod document_link_set_blobs;
pub(in crate::sync) mod document_link_set_bundle;
pub(in crate::sync) mod document_link_set_helpers;
pub(in crate::sync) mod document_link_set_load;
pub(in crate::sync) mod document_link_set_parse;
pub(in crate::sync) mod document_link_set_wire;
/// Durable Loro crash-window tracking and single-update fault isolation.
pub mod document_loro_isolation;
#[cfg(test)]
pub(in crate::sync) mod document_loro_isolation_step_tests;
#[cfg(test)]
pub(in crate::sync) mod document_loro_isolation_tests;
pub(in crate::sync) mod document_loro_lifetime;
/// Batched & single document pull, committed-DEK decryption, void judgement, and materialization.
pub mod document_pull;
pub(in crate::sync) mod document_pull_judge;
pub(in crate::sync) mod document_pull_settle;
/// Outgoing queue push, settlement, and 409 conflict handling.
pub mod document_push;
pub(in crate::sync) mod document_push_seed;
pub(in crate::sync) mod document_push_settle;
pub(in crate::sync) mod document_queue_merge;
pub(in crate::sync) mod document_seal;
/// Stale document content-key bundle heal and automatic ancestor KEK repair push coordination.
pub(crate) mod document_stale_heal;
pub(in crate::sync) mod document_stale_heal_parse;
pub(in crate::sync) mod document_stale_heal_seal;
pub(in crate::sync) mod document_stale_heal_support;
pub(in crate::sync) mod document_sync_types;
/// Wire types and strict validators for document sync requests, responses, and 409 conflicts.
pub mod document_sync_wire;
/// `WriteHeader` ML-DSA-87 signing and `POST /documents` creation ack validation.
pub mod document_write;
pub(in crate::sync) mod document_write_http;
pub(in crate::sync) mod own_device_labels;
/// Cryptographic peer-key binding (`PeerClaim`) and HKDF peer IDs.
pub mod peer_claim;
#[cfg(test)]
mod peer_claim_tests;
/// 409 peer-refusal rebase and relay planner (`PeerOwnership.tla`).
pub mod peer_rebase;
pub(in crate::sync) mod record_writer;
#[cfg(test)]
pub(in crate::sync) mod served_organization_link_tests;
/// Document history reconstruction, deferred-tail CAS compaction, and 409 peer-refusal rebase.
pub mod tail_settlement;
