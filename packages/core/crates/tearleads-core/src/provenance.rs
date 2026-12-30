//! Pure Sans-I/O `.tlproof` v1 offline provenance bundle schema, codec, and
//! cryptographic + strict-witnessed transparency verification (`#4643` Phase 5).

mod bundle;
mod encode;
mod parse;
mod verify;
mod verify_artifacts;
mod verify_ckb;
mod verify_identities;

pub use bundle::{
    MAX_PROVENANCE_BUNDLE_BYTES, MAX_PROVENANCE_INCLUSIONS, MAX_PROVENANCE_UPDATES,
    PROVENANCE_BUNDLE_FORMAT, PROVENANCE_BUNDLE_VERSION, ProvenanceBundle, ProvenanceContentHead,
    ProvenanceHistoricalCheckpoint, ProvenancePrincipalPolicy, ProvenanceUpdateEntry,
    ProvenanceUserIdentity, ProvenanceVerifyOptions, VerifiedCoreProvenance,
    VerifiedHistoricalCheckpoint, VerifiedProvenanceLogSummary, VerifiedProvenanceSigner,
    VerifiedUpdateCrypto,
};
pub use encode::serialize_provenance_bundle;
pub use parse::parse_provenance_bundle;
pub use verify::verify_provenance_bundle_crypto;
