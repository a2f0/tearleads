//! The write header methods of `DocumentKeyingService`.

use tearleads_proto::v1::{
    ReadWriteHeaderRequest, ReadWriteHeaderResponse, VerifyWriteHeaderRequest,
    VerifyWriteHeaderResponse, WriteHeaderRead,
};

use crate::CoreError;
use crate::keying::document::header::{WriteHeader, WriteHeaderInput, verify_write_header};
use crate::keying::{Obligations, canonical_text, read_artifact, read_artifacts};

pub(super) fn read(request: &ReadWriteHeaderRequest) -> Result<ReadWriteHeaderResponse, CoreError> {
    use tearleads_proto::v1::read_write_header_response::Outcome;
    let answer = read_artifact(request.header.as_ref(), "header", |header| {
        if request.signed {
            let header = WriteHeader::normalize(header)?;
            return Ok(WriteHeaderRead {
                header_hash: header.hash()?.to_vec(),
                header: canonical_text(header.draft())?,
                signing_bytes: Vec::new(),
            });
        }
        let header = WriteHeader::normalize_unsigned(header)?;
        header.assert_nonce_domain_hash()?;
        Ok(WriteHeaderRead {
            signing_bytes: header.signing_bytes()?,
            header: canonical_text(header.unsigned_draft())?,
            header_hash: Vec::new(),
        })
    })?;
    Ok(ReadWriteHeaderResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify(
    request: &VerifyWriteHeaderRequest,
) -> Result<VerifyWriteHeaderResponse, CoreError> {
    use tearleads_proto::v1::verify_write_header_response::Outcome;
    // A request holds two artifacts, each within its own bound: together
    // they are what one verification carries. The longest header a
    // document's writer signs cites 6,400 manifests, and the paths that
    // authorize it hold as many.
    let mut obligations = Obligations::new();
    let answer = read_artifacts(
        [
            (request.header.as_ref(), "header"),
            (request.evidence.as_ref(), "evidence"),
        ],
        |[header, evidence]| {
            let verified = verify_write_header(
                &WriteHeaderInput {
                    header,
                    writer_public_key: &request.writer_public_key,
                    evidence,
                },
                &mut obligations,
            )?;
            Ok(WriteHeaderRead {
                header: canonical_text(verified.header.draft())?,
                signing_bytes: Vec::new(),
                header_hash: verified.header_hash.to_vec(),
            })
        },
    )?;
    Ok(match answer {
        Ok(value) => VerifyWriteHeaderResponse {
            obligations: obligations.into_wire(),
            outcome: Some(Outcome::Value(value)),
        },
        // The verifier refuses before it reaches the signature or not at
        // all, so a refusal is the whole answer.
        Err(refusal) => VerifyWriteHeaderResponse {
            obligations: Vec::new(),
            outcome: Some(Outcome::Refusal(refusal.into())),
        },
    })
}
