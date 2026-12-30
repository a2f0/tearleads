//! `DocumentKeyingService`: write headers, document content-key bundles, and
//! document link sets.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    CheckDocumentContentKeyKeyringEntryRequest, CheckDocumentContentKeyKeyringEntryResponse,
    CheckDocumentContentKeyPredecessorBridgeBindingRequest,
    CheckDocumentContentKeyPredecessorBridgeBindingResponse,
    CheckSealedDocumentContentKeyKeyringLengthRequest,
    CheckSealedDocumentContentKeyKeyringLengthResponse, ContentRecordNonceDomainHashRequest,
    ContentRecordNonceDomainHashResponse, DeriveDocumentLinkSetManifestRequest,
    DeriveDocumentLinkSetManifestResponse, DocumentContentKeyBundleHashRequest,
    DocumentContentKeyBundleHashResponse, DocumentContentKeyBundleSigningInputRequest,
    DocumentContentKeyBundleSigningInputResponse, DocumentContentKeyKeyringHashRequest,
    DocumentContentKeyKeyringHashResponse, DocumentContentKeyPredecessorBridgeHashRequest,
    DocumentContentKeyPredecessorBridgeHashResponse, DocumentKeyingServiceHandler,
    ExpectedSealedDocumentContentKeyKeyringBytesRequest,
    ExpectedSealedDocumentContentKeyKeyringBytesResponse,
    MeasureSealedDocumentContentKeyKeyringPartRequest,
    MeasureSealedDocumentContentKeyKeyringPartResponse, NormalizeDocumentAccessBodyRequest,
    NormalizeDocumentAccessBodyResponse, NormalizeDocumentContentKeyBundleRequest,
    NormalizeDocumentContentKeyBundleResponse, NormalizeDocumentContentKeyKeyringRequest,
    NormalizeDocumentContentKeyKeyringResponse,
    NormalizeDocumentContentKeyPredecessorBridgeRequest,
    NormalizeDocumentContentKeyPredecessorBridgeResponse, VerifyAttachmentEventRequest,
    VerifyAttachmentEventResponse, VerifyDocumentContentKeyBundleRequest,
    VerifyDocumentContentKeyBundleResponse, VerifyDocumentLinkSetManifestRequest,
    VerifyDocumentLinkSetManifestResponse, VerifyDocumentLinkSetSnapshotRequest,
    VerifyDocumentLinkSetSnapshotResponse, VerifyDocumentPurgeEventRequest,
    VerifyDocumentPurgeEventResponse, content_record_nonce_domain_hash_response,
};

use crate::CoreError;
use crate::keying::{document, read_artifact};

pub(super) struct DocumentKeyingHandler;

impl DocumentKeyingServiceHandler for DocumentKeyingHandler {
    type Error = CoreError;

    fn content_record_nonce_domain_hash(
        &self,
        request: ContentRecordNonceDomainHashRequest,
    ) -> Result<ContentRecordNonceDomainHashResponse, Self::Error> {
        use content_record_nonce_domain_hash_response::Outcome;
        let answer = read_artifact(
            request.domain.as_ref(),
            "domain",
            document::content_record_nonce_domain_hash,
        )?;
        Ok(ContentRecordNonceDomainHashResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_document_content_key_bundle(
        &self,
        request: NormalizeDocumentContentKeyBundleRequest,
    ) -> Result<NormalizeDocumentContentKeyBundleResponse, Self::Error> {
        content_key::normalize_bundle(&request)
    }

    fn document_content_key_bundle_hash(
        &self,
        request: DocumentContentKeyBundleHashRequest,
    ) -> Result<DocumentContentKeyBundleHashResponse, Self::Error> {
        content_key::bundle_hash(&request)
    }

    fn document_content_key_bundle_signing_input(
        &self,
        request: DocumentContentKeyBundleSigningInputRequest,
    ) -> Result<DocumentContentKeyBundleSigningInputResponse, Self::Error> {
        content_key::bundle_signing_input(&request)
    }

    fn verify_document_content_key_bundle(
        &self,
        request: VerifyDocumentContentKeyBundleRequest,
    ) -> Result<VerifyDocumentContentKeyBundleResponse, Self::Error> {
        content_key::verify_bundle(&request)
    }

    fn normalize_document_content_key_keyring(
        &self,
        request: NormalizeDocumentContentKeyKeyringRequest,
    ) -> Result<NormalizeDocumentContentKeyKeyringResponse, Self::Error> {
        content_key::normalize_keyring(&request)
    }

    fn document_content_key_keyring_hash(
        &self,
        request: DocumentContentKeyKeyringHashRequest,
    ) -> Result<DocumentContentKeyKeyringHashResponse, Self::Error> {
        content_key::keyring_hash(&request)
    }

    fn check_sealed_document_content_key_keyring_length(
        &self,
        request: CheckSealedDocumentContentKeyKeyringLengthRequest,
    ) -> Result<CheckSealedDocumentContentKeyKeyringLengthResponse, Self::Error> {
        content_key::check_sealed_keyring_length(&request)
    }

    fn expected_sealed_document_content_key_keyring_bytes(
        &self,
        request: ExpectedSealedDocumentContentKeyKeyringBytesRequest,
    ) -> Result<ExpectedSealedDocumentContentKeyKeyringBytesResponse, Self::Error> {
        Ok(content_key::expected_sealed_keyring_bytes(
            request.content_key_epoch,
        ))
    }

    fn measure_sealed_document_content_key_keyring_part(
        &self,
        request: MeasureSealedDocumentContentKeyKeyringPartRequest,
    ) -> Result<MeasureSealedDocumentContentKeyKeyringPartResponse, Self::Error> {
        content_key::measure_sealed_keyring_part(&request)
    }

    fn check_document_content_key_keyring_entry(
        &self,
        request: CheckDocumentContentKeyKeyringEntryRequest,
    ) -> Result<CheckDocumentContentKeyKeyringEntryResponse, Self::Error> {
        content_key::check_keyring_entry(&request)
    }

    fn normalize_document_content_key_predecessor_bridge(
        &self,
        request: NormalizeDocumentContentKeyPredecessorBridgeRequest,
    ) -> Result<NormalizeDocumentContentKeyPredecessorBridgeResponse, Self::Error> {
        content_key::normalize_bridge(&request)
    }

    fn document_content_key_predecessor_bridge_hash(
        &self,
        request: DocumentContentKeyPredecessorBridgeHashRequest,
    ) -> Result<DocumentContentKeyPredecessorBridgeHashResponse, Self::Error> {
        content_key::bridge_hash(&request)
    }

    fn check_document_content_key_predecessor_bridge_binding(
        &self,
        request: CheckDocumentContentKeyPredecessorBridgeBindingRequest,
    ) -> Result<CheckDocumentContentKeyPredecessorBridgeBindingResponse, Self::Error> {
        content_key::check_bridge_binding(&request)
    }

    fn normalize_document_access_body(
        &self,
        request: NormalizeDocumentAccessBodyRequest,
    ) -> Result<NormalizeDocumentAccessBodyResponse, Self::Error> {
        access::normalize_body(&request)
    }

    fn derive_document_link_set_manifest(
        &self,
        request: DeriveDocumentLinkSetManifestRequest,
    ) -> Result<DeriveDocumentLinkSetManifestResponse, Self::Error> {
        access::derive_manifest(&request)
    }

    fn verify_document_link_set_manifest(
        &self,
        request: VerifyDocumentLinkSetManifestRequest,
    ) -> Result<VerifyDocumentLinkSetManifestResponse, Self::Error> {
        access::verify_manifest(&request)
    }

    fn verify_document_link_set_snapshot(
        &self,
        request: VerifyDocumentLinkSetSnapshotRequest,
    ) -> Result<VerifyDocumentLinkSetSnapshotResponse, Self::Error> {
        access::verify_snapshot(&request)
    }

    fn verify_attachment_event(
        &self,
        request: VerifyAttachmentEventRequest,
    ) -> Result<VerifyAttachmentEventResponse, Self::Error> {
        access::verify_attachment_event(&request)
    }

    fn verify_document_purge_event(
        &self,
        request: VerifyDocumentPurgeEventRequest,
    ) -> Result<VerifyDocumentPurgeEventResponse, Self::Error> {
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
