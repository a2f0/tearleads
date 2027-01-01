//! `DocumentKeyingService`: write headers, document content-key bundles, and
//! document link sets.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{self as proto, DocumentKeyingServiceHandler};

use crate::CoreError;
use crate::handlers::answer::respond;
use crate::keying::{document, read_artifact};

pub(super) struct DocumentKeyingHandler;

impl DocumentKeyingServiceHandler for DocumentKeyingHandler {
    type Error = CoreError;

    fn content_record_nonce_domain_hash(
        &self,
        request: proto::ContentRecordNonceDomainHashRequest,
    ) -> Result<proto::ContentRecordNonceDomainHashResponse, Self::Error> {
        read_artifact(
            request.domain.as_ref(),
            "domain",
            document::content_record_nonce_domain_hash,
        )
        .map(respond)
    }

    fn normalize_document_content_key_bundle(
        &self,
        request: proto::NormalizeDocumentContentKeyBundleRequest,
    ) -> Result<proto::NormalizeDocumentContentKeyBundleResponse, Self::Error> {
        content_key::normalize_bundle(&request)
    }

    fn document_content_key_bundle_hash(
        &self,
        request: proto::DocumentContentKeyBundleHashRequest,
    ) -> Result<proto::DocumentContentKeyBundleHashResponse, Self::Error> {
        content_key::bundle_hash(&request)
    }

    fn document_content_key_bundle_signing_input(
        &self,
        request: proto::DocumentContentKeyBundleSigningInputRequest,
    ) -> Result<proto::DocumentContentKeyBundleSigningInputResponse, Self::Error> {
        content_key::bundle_signing_input(&request)
    }

    fn verify_document_content_key_bundle(
        &self,
        request: proto::VerifyDocumentContentKeyBundleRequest,
    ) -> Result<proto::VerifyDocumentContentKeyBundleResponse, Self::Error> {
        content_key::verify_bundle(&request)
    }

    fn normalize_document_content_key_keyring(
        &self,
        request: proto::NormalizeDocumentContentKeyKeyringRequest,
    ) -> Result<proto::NormalizeDocumentContentKeyKeyringResponse, Self::Error> {
        content_key::normalize_keyring(&request)
    }

    fn document_content_key_keyring_hash(
        &self,
        request: proto::DocumentContentKeyKeyringHashRequest,
    ) -> Result<proto::DocumentContentKeyKeyringHashResponse, Self::Error> {
        content_key::keyring_hash(&request)
    }

    fn check_sealed_document_content_key_keyring_length(
        &self,
        request: proto::CheckSealedDocumentContentKeyKeyringLengthRequest,
    ) -> Result<proto::CheckSealedDocumentContentKeyKeyringLengthResponse, Self::Error> {
        content_key::check_sealed_keyring_length(&request)
    }

    fn expected_sealed_document_content_key_keyring_bytes(
        &self,
        request: proto::ExpectedSealedDocumentContentKeyKeyringBytesRequest,
    ) -> Result<proto::ExpectedSealedDocumentContentKeyKeyringBytesResponse, Self::Error> {
        Ok(content_key::expected_sealed_keyring_bytes(
            request.content_key_epoch,
        ))
    }

    fn measure_sealed_document_content_key_keyring_part(
        &self,
        request: proto::MeasureSealedDocumentContentKeyKeyringPartRequest,
    ) -> Result<proto::MeasureSealedDocumentContentKeyKeyringPartResponse, Self::Error> {
        content_key::measure_sealed_keyring_part(&request)
    }

    fn check_document_content_key_keyring_entry(
        &self,
        request: proto::CheckDocumentContentKeyKeyringEntryRequest,
    ) -> Result<proto::CheckDocumentContentKeyKeyringEntryResponse, Self::Error> {
        content_key::check_keyring_entry(&request)
    }

    fn normalize_document_content_key_predecessor_bridge(
        &self,
        request: proto::NormalizeDocumentContentKeyPredecessorBridgeRequest,
    ) -> Result<proto::NormalizeDocumentContentKeyPredecessorBridgeResponse, Self::Error> {
        content_key::normalize_bridge(&request)
    }

    fn document_content_key_predecessor_bridge_hash(
        &self,
        request: proto::DocumentContentKeyPredecessorBridgeHashRequest,
    ) -> Result<proto::DocumentContentKeyPredecessorBridgeHashResponse, Self::Error> {
        content_key::bridge_hash(&request)
    }

    fn check_document_content_key_predecessor_bridge_binding(
        &self,
        request: proto::CheckDocumentContentKeyPredecessorBridgeBindingRequest,
    ) -> Result<proto::CheckDocumentContentKeyPredecessorBridgeBindingResponse, Self::Error> {
        content_key::check_bridge_binding(&request)
    }

    fn normalize_document_access_body(
        &self,
        request: proto::NormalizeDocumentAccessBodyRequest,
    ) -> Result<proto::NormalizeDocumentAccessBodyResponse, Self::Error> {
        access::normalize_body(&request)
    }

    fn derive_document_link_set_manifest(
        &self,
        request: proto::DeriveDocumentLinkSetManifestRequest,
    ) -> Result<proto::DeriveDocumentLinkSetManifestResponse, Self::Error> {
        access::derive_manifest(&request)
    }

    fn verify_document_link_set_manifest(
        &self,
        request: proto::VerifyDocumentLinkSetManifestRequest,
    ) -> Result<proto::VerifyDocumentLinkSetManifestResponse, Self::Error> {
        access::verify_manifest(&request)
    }

    fn verify_document_link_set_snapshot(
        &self,
        request: proto::VerifyDocumentLinkSetSnapshotRequest,
    ) -> Result<proto::VerifyDocumentLinkSetSnapshotResponse, Self::Error> {
        access::verify_snapshot(&request)
    }

    fn verify_attachment_event(
        &self,
        request: proto::VerifyAttachmentEventRequest,
    ) -> Result<proto::VerifyAttachmentEventResponse, Self::Error> {
        access::verify_attachment_event(&request)
    }

    fn verify_document_purge_event(
        &self,
        request: proto::VerifyDocumentPurgeEventRequest,
    ) -> Result<proto::VerifyDocumentPurgeEventResponse, Self::Error> {
        access::verify_purge_event(&request)
    }

    fn read_write_header(
        &self,
        request: tearleads_proto::v1::ReadWriteHeaderRequest,
    ) -> Result<tearleads_proto::v1::ReadWriteHeaderResponse, Self::Error> {
        header::read(&request)
    }

    fn verify_write_header(
        &self,
        request: tearleads_proto::v1::VerifyWriteHeaderRequest,
    ) -> Result<tearleads_proto::v1::VerifyWriteHeaderResponse, Self::Error> {
        header::verify(&request)
    }

    fn judge_document_peer_spans(
        &self,
        request: tearleads_proto::v1::JudgeDocumentPeerSpansRequest,
    ) -> Result<tearleads_proto::v1::JudgeDocumentPeerSpansResponse, Self::Error> {
        peers::judge(&request)
    }
}

// Directory names take no underscore here, so this handler's other files sit
// beside it: the document access and content-key methods, and the tests.
#[path = "keying_document_access.rs"]
mod access;
#[cfg(test)]
#[path = "keying_document_access_tests.rs"]
mod access_tests;
#[path = "keying_document_content_key.rs"]
mod content_key;
#[cfg(test)]
#[path = "keying_document_content_key_fixtures.rs"]
mod content_key_fixtures;
#[cfg(test)]
#[path = "keying_document_content_key_tests.rs"]
mod content_key_tests;
#[path = "keying_document_header.rs"]
mod header;
#[cfg(test)]
#[path = "keying_document_header_tests.rs"]
mod header_tests;
#[path = "keying_document_peers.rs"]
mod peers;
#[cfg(test)]
#[path = "keying_document_tests.rs"]
mod tests;
