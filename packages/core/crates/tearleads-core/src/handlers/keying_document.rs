//! `DocumentKeyingService`: write headers, document content-key bundles, and
//! document link sets.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    ContentRecordNonceDomainHashRequest, ContentRecordNonceDomainHashResponse,
    DocumentKeyingServiceHandler, content_record_nonce_domain_hash_response,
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
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_document_tests.rs"]
mod tests;
