//! Access events and manifests: who changed what a container, document, or
//! blob grants, and the manifest each change left behind.
//!
//! This is `keying/access` of `@tearleads/crypto`. Container access, container
//! key state, document access, and principal policy history are all verified
//! against what is verified here:
//!
//! - [`verify_signed_access_event`] accepts a signed [`AccessEvent`] and its
//!   body, and leaves the signature as an obligation.
//! - [`AccessManifest::normalize`], [`hash_access_manifest`], and
//!   [`verify_access_manifest`] accept the manifest an event left behind.
//! - [`check_access_manifest_local_checkpoint`] holds a manifest to the last
//!   one a device accepted.
//! - [`normalize_referenced_principal_head`] and
//!   [`IdentityStateHead::normalize`] read the heads manifests and
//!   transparency leaves cite.
//!
//! What another verifier already accepted reaches these functions as a
//! [`Cited`] value: the TypeScript compares such a value by identity, and so
//! do they.

mod checkpoint;
mod cited;
mod event;
mod identity;
mod manifest;
mod principal;
pub(crate) mod wire;

#[cfg(test)]
mod tests;

#[doc(hidden)]
pub use self::checkpoint::check_normalized_access_manifest_local_checkpoint;
pub use self::checkpoint::{
    AccessManifestCheckpoint, AccessManifestCheckpointPath, AccessManifestLink, ChainResume,
    check_access_manifest_local_checkpoint,
};
pub use self::cited::Cited;
pub use self::event::{
    AccessEvent, AccessEventBody, UnsignedAccessEvent, VerifiedAccessEvent, access_event_body_hash,
    access_event_hash, access_event_signing_bytes, verify_signed_access_event,
};
pub use self::identity::{
    IdentityCheckpointStanding, IdentityStateCheckpoint, IdentityStateHead,
    identity_checkpoint_standing, verify_identity_state_checkpoint,
};
pub use self::manifest::{
    AccessEventEvidence, AccessManifest, AccessManifestExpectations, ExpectedAccessObject,
    HashedAccessManifest, hash_access_manifest, verify_access_manifest,
    verify_access_manifest_snapshot,
};
pub use self::principal::{
    ReferencedPrincipalHead, ReferencedPrincipalKey, normalize_referenced_principal_head,
    normalize_referenced_principal_heads, normalize_referenced_principal_heads_after,
};
