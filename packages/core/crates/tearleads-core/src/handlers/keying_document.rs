//! `DocumentKeyingService`: write headers, document content-key bundles, and
//! document link sets.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`](crate::keying::read_artifact). A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{self as proto, DocumentKeyingServiceHandler};

use crate::CoreError;
use crate::handlers::methods::methods;
use crate::keying::document;

pub(super) struct DocumentKeyingHandler;

impl DocumentKeyingServiceHandler for DocumentKeyingHandler {
    type Error = CoreError;

    methods! {
        content_record_nonce_domain_hash(ContentRecordNonceDomainHashRequest { domain })
            -> ContentRecordNonceDomainHashResponse = document::content_record_nonce_domain_hash;
        normalize_document_content_key_bundle(NormalizeDocumentContentKeyBundleRequest)
            -> NormalizeDocumentContentKeyBundleResponse = content_key::normalize_bundle;
        document_content_key_bundle_hash(DocumentContentKeyBundleHashRequest { bundle })
            -> DocumentContentKeyBundleHashResponse = document::document_content_key_bundle_hash;
        document_content_key_bundle_signing_input(DocumentContentKeyBundleSigningInputRequest)
            -> DocumentContentKeyBundleSigningInputResponse = content_key::bundle_signing_input;
        verify_document_content_key_bundle(VerifyDocumentContentKeyBundleRequest)
            -> VerifyDocumentContentKeyBundleResponse = content_key::verify_bundle;
        normalize_document_content_key_keyring(NormalizeDocumentContentKeyKeyringRequest)
            -> NormalizeDocumentContentKeyKeyringResponse = content_key::normalize_keyring;
        document_content_key_keyring_hash(DocumentContentKeyKeyringHashRequest { keyring })
            -> DocumentContentKeyKeyringHashResponse = document::document_content_key_keyring_hash;
        check_sealed_document_content_key_keyring_length(CheckSealedDocumentContentKeyKeyringLengthRequest)
            -> CheckSealedDocumentContentKeyKeyringLengthResponse = content_key::check_sealed_keyring_length;
        measure_sealed_document_content_key_keyring_part(MeasureSealedDocumentContentKeyKeyringPartRequest)
            -> MeasureSealedDocumentContentKeyKeyringPartResponse = content_key::measure_sealed_keyring_part;
        check_document_content_key_keyring_entry(CheckDocumentContentKeyKeyringEntryRequest)
            -> CheckDocumentContentKeyKeyringEntryResponse = content_key::check_keyring_entry;
        normalize_document_content_key_predecessor_bridge(NormalizeDocumentContentKeyPredecessorBridgeRequest)
            -> NormalizeDocumentContentKeyPredecessorBridgeResponse = content_key::normalize_bridge;
        document_content_key_predecessor_bridge_hash(DocumentContentKeyPredecessorBridgeHashRequest { bridge })
            -> DocumentContentKeyPredecessorBridgeHashResponse = document::document_content_key_predecessor_bridge_hash;
        check_document_content_key_predecessor_bridge_binding(CheckDocumentContentKeyPredecessorBridgeBindingRequest)
            -> CheckDocumentContentKeyPredecessorBridgeBindingResponse = content_key::check_bridge_binding;
        normalize_document_access_body(NormalizeDocumentAccessBodyRequest)
            -> NormalizeDocumentAccessBodyResponse = access::normalize_body;
        derive_document_link_set_manifest(DeriveDocumentLinkSetManifestRequest)
            -> DeriveDocumentLinkSetManifestResponse = access::derive_manifest;
        verify_document_link_set_manifest(VerifyDocumentLinkSetManifestRequest)
            -> VerifyDocumentLinkSetManifestResponse = access::verify_manifest;
        verify_attachment_event(VerifyAttachmentEventRequest)
            -> VerifyAttachmentEventResponse = access::verify_attachment_event;
        verify_document_purge_event(VerifyDocumentPurgeEventRequest)
            -> VerifyDocumentPurgeEventResponse = access::verify_purge_event;
        read_write_header(ReadWriteHeaderRequest)
            -> ReadWriteHeaderResponse = header::read;
        verify_write_header(VerifyWriteHeaderRequest)
            -> VerifyWriteHeaderResponse = header::verify;
        judge_document_peer_spans(JudgeDocumentPeerSpansRequest)
            -> JudgeDocumentPeerSpansResponse = peers::judge;
    }

    fn expected_sealed_document_content_key_keyring_bytes(
        &self,
        request: proto::ExpectedSealedDocumentContentKeyKeyringBytesRequest,
    ) -> Result<proto::ExpectedSealedDocumentContentKeyKeyringBytesResponse, Self::Error> {
        Ok(content_key::expected_sealed_keyring_bytes(
            request.content_key_epoch,
        ))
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
