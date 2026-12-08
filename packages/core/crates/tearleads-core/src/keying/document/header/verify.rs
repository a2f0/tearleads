//! `verifyWriteHeader` of `@tearleads/crypto`: a signed header held to its
//! own nonce domain, its writer's key, what its caller expects, and the
//! committed key targets and container paths that authorize its writer.

use super::write_header::WriteHeader;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::document::access::{
    AuthorizingPaths, CommittedTarget, LinkSetEvidence, PathReader,
    require_write_access_through_committed_blob_target,
    require_write_access_through_committed_document_target,
};
use crate::keying::document::js::{Held, ValueSet, is_str, is_string, strictly_equal};
use crate::keying::enums::ContentObjectKind;
use crate::keying::{
    JsString, JsType, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, refuse, refuse_error,
};

/// A signed header and what its verifier is handed.
#[derive(Debug, Clone, Copy)]
pub struct WriteHeaderInput<'a, 't> {
    /// The signed header.
    pub header: JsValue<'t>,
    /// The key the header names as its writer's.
    pub writer_public_key: &'a [u8],
    /// `{ expectedAccessManifestHash, expectedTargetHash, expectedObject,
    /// historical, documentAuthorization, blobAuthorization }`: what the
    /// caller expects of the header, whether the authorizing paths are read
    /// as of the states they cite, and for a document or a blob the verified
    /// key targets and the paths that authorize the writer, as
    /// [`AuthorizingPaths::read`] reads paths.
    pub evidence: JsValue<'t>,
    /// The paths that authorize the writer of a document and of a blob, as
    /// [`AuthorizingPaths::read`] reads them, each beside the hashes of its
    /// manifests where those cross apart (`undefined` otherwise).
    pub paths: [(JsValue<'t>, JsValue<'t>); 2],
}

/// A write header that verified, once its signature holds.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedWriteHeader<'t> {
    /// The header.
    pub header: WriteHeader<'t>,
    /// The header's hash.
    pub header_hash: [u8; 32],
}

fn of<'t>(value: JsValue<'t>, key: &str) -> KeyingResult<JsValue<'t>> {
    value.as_record().map_or_else(
        || refuse_error("write header evidence is not an object"),
        |record| Ok(record.get(key)),
    )
}

fn mismatch<T>(code: KeyingVerificationCode, message: &str) -> KeyingResult<T> {
    refuse(code, message)
}

/// What the caller expects of the header. A value it did not give is
/// `undefined` and expects nothing.
fn assert_expected(header: &WriteHeader<'_>, evidence: JsValue<'_>) -> KeyingResult<()> {
    let differs =
        |expected: JsValue<'_>, held: &str| !expected.is_undefined() && !is_str(expected, held);
    if differs(
        of(evidence, "expectedAccessManifestHash")?,
        header.access_manifest_hash,
    ) {
        return mismatch(
            KeyingVerificationCode::HashMismatch,
            "write header access manifest hash does not match expected hash",
        );
    }
    if differs(of(evidence, "expectedTargetHash")?, header.target_hash) {
        return mismatch(
            KeyingVerificationCode::HashMismatch,
            "write header target hash does not match expected hash",
        );
    }
    let object = of(evidence, "expectedObject")?;
    if object.is_truthy() {
        let organization_id = of(object, "organizationId")?;
        if !is_str(of(object, "objectKind")?, header.object_kind.as_str())
            || !is_string(of(object, "objectId")?, header.object_id)
            || (!organization_id.is_undefined()
                && !is_string(organization_id, header.organization_id))
        {
            return mismatch(
                KeyingVerificationCode::ObjectMismatch,
                "write header object does not match expected object",
            );
        }
    }
    Ok(())
}

/// `assertWriteHeaderPathCitations`: the header cites exactly the manifests
/// of its authorizing paths.
fn assert_path_citations(
    header: &WriteHeader<'_>,
    paths: &AuthorizingPaths<'_>,
) -> KeyingResult<()> {
    let cited = ValueSet::of(
        header
            .dependency_manifest_hashes
            .iter()
            .map(|hash| Held::from(*hash)),
    );
    let heads = || paths.heads();
    let named = ValueSet::of(heads().map(|head| head.manifest_hash.into()));
    // The header's citations are distinct, so the two are the same set if
    // they are as many and the header cites each of the paths'.
    if named.is_empty()
        || named.len() != header.dependency_manifest_hashes.len()
        || heads().any(|head| !cited.has(head.manifest_hash))
    {
        return mismatch(
            KeyingVerificationCode::HashMismatch,
            "write header does not cite its complete authorizing container paths",
        );
    }
    Ok(())
}

/// `assertDocumentWriteHeaderAuthorization`.
fn assert_document_authorization<'t>(
    header: &WriteHeader<'t>,
    authorization: JsValue<'t>,
    (paths, path_hashes): (JsValue<'t>, JsValue<'t>),
    reader: PathReader<'t>,
) -> KeyingResult<()> {
    if header.object_kind != ContentObjectKind::Document {
        return mismatch(
            KeyingVerificationCode::ObjectMismatch,
            "document write authorization requires a document write header",
        );
    }
    let document = LinkSetEvidence::read(of(authorization, "documentManifest")?)?;
    if !is_string(document.document_id, header.object_id)
        || !is_string(document.organization_id, header.organization_id)
        || !is_str(document.manifest_hash, header.access_manifest_hash)
    {
        return mismatch(
            KeyingVerificationCode::ObjectMismatch,
            "write header does not match the committed document access manifest",
        );
    }
    let key_targets = of(authorization, "documentKekTargets")?;
    if !is_string(of(key_targets, "documentId")?, header.object_id)
        || !strictly_equal(
            of(key_targets, "linkSetManifestHash")?,
            document.manifest_hash,
        )
        || !is_str(
            of(key_targets, "documentKeyTargetHash")?,
            header.target_hash,
        )
    {
        return mismatch(
            KeyingVerificationCode::HashMismatch,
            "write header target hash does not match the verified document KEK targets",
        );
    }
    let targets = CommittedTarget::read_all(of(key_targets, "targets")?)?;
    let linked = ValueSet::of_array(document.linked()?);
    let target_ids = ValueSet::of(targets.iter().map(|target| target.container_id.into()));
    if target_ids.len() != linked.len()
        || targets
            .iter()
            .any(|target| !linked.has(target.container_id))
    {
        return mismatch(
            KeyingVerificationCode::HashMismatch,
            "verified document KEK targets do not cover the committed linked containers",
        );
    }
    let paths = AuthorizingPaths::read(paths, path_hashes)?;
    assert_path_citations(header, &paths)?;
    require_write_access_through_committed_document_target(
        "write header",
        &targets,
        &linked,
        document.organization_id.into(),
        &paths,
        reader,
    )
}

/// `assertBlobWriteHeaderAuthorization`.
fn assert_blob_authorization<'t>(
    header: &WriteHeader<'t>,
    authorization: JsValue<'t>,
    (paths, path_hashes): (JsValue<'t>, JsValue<'t>),
    reader: PathReader<'t>,
) -> KeyingResult<()> {
    if header.object_kind != ContentObjectKind::Blob {
        return mismatch(
            KeyingVerificationCode::ObjectMismatch,
            "blob write authorization requires a blob write header",
        );
    }
    let key_targets = of(authorization, "blobKekTargets")?;
    if !is_string(of(key_targets, "blobId")?, header.object_id)
        || !is_string(of(key_targets, "organizationId")?, header.organization_id)
        || !is_str(
            of(key_targets, "blobAccessManifestHash")?,
            header.access_manifest_hash,
        )
    {
        return mismatch(
            KeyingVerificationCode::ObjectMismatch,
            "write header does not match the committed blob access manifest",
        );
    }
    if !is_str(of(key_targets, "blobKeyTargetHash")?, header.target_hash) {
        return mismatch(
            KeyingVerificationCode::HashMismatch,
            "write header target hash does not match the verified blob KEK targets",
        );
    }
    let targets = CommittedTarget::read_all(of(key_targets, "targets")?)?;
    // How many bindings the verified targets cover. Evidence that does not
    // say is no acceptance: the TypeScript threw reading the list's length.
    let Some(bindings) = of(key_targets, "activeBindings")?
        .as_number()
        .filter(|count| count.is_finite() && count.fract() == 0.0 && *count >= 0.0)
    else {
        return refuse_error("write header evidence does not count its active bindings");
    };
    let no_binding = bindings == 0.0;
    if no_binding || targets.is_empty() {
        return mismatch(
            KeyingVerificationCode::MissingDependency,
            "verified blob KEK targets do not cover an active attachment binding",
        );
    }
    let paths = AuthorizingPaths::read(paths, path_hashes)?;
    assert_path_citations(header, &paths)?;
    require_write_access_through_committed_blob_target(
        "write header",
        &targets,
        header.organization_id.into(),
        &paths,
        reader,
    )
}

/// `verifyWriteHeader`: accepts a signed header.
///
/// Everything but the signature is checked first, as the TypeScript checks
/// it: the header's fields, its nonce domain, its writer's fingerprint, what
/// its caller expects, and its writer's authorization. The signature is not
/// checked here: it is recorded in `obligations`, and the answer holds only
/// if it verifies.
///
/// # Errors
///
/// The refusal the TypeScript gives before it checks the signature.
pub fn verify_write_header<'t>(
    input: &WriteHeaderInput<'_, 't>,
    obligations: &mut Obligations,
) -> KeyingResult<VerifiedWriteHeader<'t>> {
    let header = WriteHeader::normalize(input.header)?;
    header.assert_nonce_domain_hash()?;
    if encode_lower_hex(&sha256_bytes(input.writer_public_key)) != header.writer_key_fingerprint {
        return mismatch(
            KeyingVerificationCode::SignerMismatch,
            "write header writer fingerprint does not match writer public key",
        );
    }
    let evidence = input.evidence;
    assert_expected(&header, evidence)?;
    let reader = PathReader {
        // The writer as the header names it: its normalizer returned it.
        user_id: of(input.header, "writerUserId")?,
        historical: matches!(of(evidence, "historical")?.classify(), JsType::Bool(true)),
    };
    let [document_paths, blob_paths] = input.paths;
    let document = of(evidence, "documentAuthorization")?;
    if document.is_truthy() {
        assert_document_authorization(&header, document, document_paths, reader)?;
    }
    let blob = of(evidence, "blobAuthorization")?;
    if blob.is_truthy() {
        assert_blob_authorization(&header, blob, blob_paths, reader)?;
    }
    // A signature is its bytes in canonical base64 and nothing more. The
    // decoder forgives whitespace, which would let a header that verifies
    // carry any amount of it.
    let Some(signature) = header
        .signature
        .and_then(JsString::well_formed)
        .and_then(decode_canonical_signature)
    else {
        return mismatch(
            KeyingVerificationCode::SignatureMismatch,
            "write header signature invalid",
        );
    };
    obligations.require(
        signature,
        header.signing_bytes()?,
        input.writer_public_key,
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            "write header signature verification failed",
        ),
    );
    let header_hash = header.hash()?;
    Ok(VerifiedWriteHeader {
        header,
        header_hash,
    })
}
