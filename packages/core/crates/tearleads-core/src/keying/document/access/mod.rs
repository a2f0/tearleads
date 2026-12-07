//! Document access: which containers a document is in, and the events that
//! link it into one, unlink it, bind and detach its attachments, and purge
//! it. This is `keying/documentAccess` of `@tearleads/crypto`.
//!
//! - [`DocumentAccessEventBody::normalize`],
//!   [`AttachmentAccessEventBody::normalize`], and
//!   [`DocumentPurgeAccessEventBody::normalize`] read what an event says it
//!   does.
//! - [`DocumentLinkSetManifestState::normalize`] reads a link set's state,
//!   and [`DocumentLinkSetManifestState::derive`] the hashes its access
//!   manifest commits to.
//! - [`verify_document_link_set_manifest`] reads a link-set event's body,
//!   derives the state the event leaves the link set in, and holds the
//!   manifest of that state to its expected hash, in one pass.
//! - [`verify_attachment_event`] and [`verify_document_purge_event`] hold an
//!   attachment event and a purge to the document's link set.
//! - [`assert_document_citation_scope`] and [`require_event_dependency`] are
//!   what those share with the verifiers of content keys and write headers.
//!
//! What other verifiers accepted reaches these functions as evidence
//! `@tearleads/crypto` wrote, read as the JavaScript values it held, so that
//! each is compared as the TypeScript compared it. A container path is read
//! as [`ContainerPath::read`](crate::keying::container::grants::ContainerPath::read)
//! reads one, and holds for each principal a container cites whether the
//! event's signer is a member of it: the principal policies answer that, and
//! are not in the core yet.

mod attachment;
mod authority;
mod body;
mod evidence;
mod link_set;
mod purge;
mod rewrap;
mod scope;
mod verify;

#[cfg(test)]
mod tests;

pub use self::attachment::{
    AttachmentAccessEventBody, AttachmentEventInput, VerifiedAttachmentEvent,
    verify_attachment_event,
};
pub use self::authority::{
    CommittedTarget, require_write_access_through_committed_blob_target,
    require_write_access_through_committed_document_target,
};
pub use self::body::DocumentAccessEventBody;
pub use self::evidence::{AuthorizingPath, LinkSetEvidence, read_container_paths};
pub use self::link_set::{
    DerivedDocumentLinkSetManifest, DocumentLinkSetManifestState, document_link_set_grant_root,
    document_link_set_key_target_hash, document_link_set_structural_hash,
};
pub use self::purge::{DocumentPurgeAccessEventBody, verify_document_purge_event};
pub use self::rewrap::{
    BlobRewrapTarget, DocumentBlobRewrap, assert_document_blob_rewrap_scope, blob_rewraps_draft,
    normalize_document_blob_rewraps,
};
pub use self::scope::{
    CitationScope, PathReader, SignedContainer, assert_document_citation_scope,
    require_any_document_linked_container_write_access,
    require_document_container_path_write_access, require_event_dependency,
};
pub use self::verify::{
    DocumentLinkSetManifestInput, ReceivedManifest, VerifiedDocumentLinkSetManifest,
    derive_document_link_set_snapshot, verify_document_link_set_manifest,
};
