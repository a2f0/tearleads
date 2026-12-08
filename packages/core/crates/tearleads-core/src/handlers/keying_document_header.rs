//! The write header methods of `DocumentKeyingService`.

use tearleads_proto::v1::{
    ReadWriteHeaderRequest, ReadWriteHeaderResponse, VerifyWriteHeaderRequest,
    VerifyWriteHeaderResponse, WriteHeaderRead,
};

use super::access::{absent, within_bound};
use crate::CoreError;
use crate::keying::document::header::{WriteHeader, WriteHeaderInput, verify_write_header};
use crate::keying::{JsValue, Obligations, canonical_text, read_artifact, read_artifacts};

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

/// `value[key]`, or `value` itself where it is no object: `undefined` for
/// paths that did not cross.
fn part<'t>(value: JsValue<'t>, key: &str) -> JsValue<'t> {
    value.as_record().map_or(value, |value| value.get(key))
}

pub(super) fn verify(
    request: &VerifyWriteHeaderRequest,
) -> Result<VerifyWriteHeaderResponse, CoreError> {
    use tearleads_proto::v1::verify_write_header_response::Outcome;
    within_bound([
        request.header.as_ref(),
        request.evidence.as_ref(),
        request.paths.as_ref(),
        request.path_hashes.as_ref(),
    ])?;
    let absent = absent();
    let mut obligations = Obligations::new();
    let answer = read_artifacts(
        [
            (request.header.as_ref(), "header"),
            (request.evidence.as_ref(), "evidence"),
            (Some(request.paths.as_ref().unwrap_or(&absent)), "paths"),
            (
                Some(request.path_hashes.as_ref().unwrap_or(&absent)),
                "path_hashes",
            ),
        ],
        |[header, evidence, paths, path_hashes]| {
            // The paths of a document's writer and of a blob's, each beside
            // its manifests' hashes: `undefined` for what did not cross.
            let both = |key| (part(paths, key), part(path_hashes, key));
            let verified = verify_write_header(
                &WriteHeaderInput {
                    header,
                    writer_public_key: &request.writer_public_key,
                    evidence,
                    paths: [both("document"), both("blob")],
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
