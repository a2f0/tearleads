//! Cryptographic verification of `SignedDocumentContentKeyBundle` epochs and
//! unwrapped 32-byte document DEK commitments inside `.tlproof` v1 bundles.

use std::collections::{BTreeMap, BTreeSet};

use zeroize::Zeroizing;

use super::verify_artifacts::{extract_signer_triplet, inv_shape};
use super::verify_identities::{
    VerifiedSignerIndex, artifact, derive_document_content_key_commitment, read_core_err,
    verify_obligations,
};
use crate::canonical::parse_canonical_json_within;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::base64::decode_canonical_base64_of_length;
use crate::keying::document::DocumentContentKeyBundle;
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{
    JsString, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, read_artifact, refuse,
};
use crate::transparency::{DocumentContentKeyBundleLeaf, TransparencyLeaf};

pub(super) struct VerifiedContentKeyEpoch {
    pub(super) content_key_epoch: u64,
    pub(super) content_key_commitment: String,
    pub(super) link_set_manifest_hash: String,
    pub(super) bundle_hash: String,
    pub(super) dek: Option<Zeroizing<[u8; 32]>>,
}

pub(super) struct ContentKeyVerifyContext<'a> {
    pub(super) content_keys: &'a BTreeMap<u64, Zeroizing<String>>,
    pub(super) expected_org_id: &'a str,
    pub(super) expected_doc_id: &'a str,
    pub(super) index: &'a VerifiedSignerIndex,
    pub(super) container_manifest_hashes: &'a BTreeSet<String>,
    pub(super) document_manifest_hashes: &'a BTreeSet<String>,
}

fn decode_verified_epoch_dek(
    content_keys: &BTreeMap<u64, Zeroizing<String>>,
    expected_doc_id: &str,
    epoch: u64,
    expected_commitment: &str,
) -> KeyingResult<Option<Zeroizing<[u8; 32]>>> {
    let Some(dek_b64) = content_keys.get(&epoch) else {
        return Ok(None);
    };
    let dek_vec = decode_canonical_base64_of_length(dek_b64, 32).ok_or_else(|| {
        inv_shape("provenance bundle contentKey must be 32-byte canonical base64")
    })?;
    let dek_arr: [u8; 32] = dek_vec
        .try_into()
        .map_err(|_| inv_shape("provenance bundle contentKey must be 32 bytes"))?;
    let dek = Zeroizing::new(dek_arr);
    if derive_document_content_key_commitment(expected_doc_id, epoch, &dek)? != expected_commitment
    {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "provenance bundle contentKey does not match signed contentKeyCommitment",
        );
    }
    Ok(Some(dek))
}

fn verify_one_content_key_bundle(
    raw: &str,
    ctx: &ContentKeyVerifyContext<'_>,
) -> KeyingResult<VerifiedContentKeyEpoch> {
    let parsed = parse_canonical_json_within(raw, MAX_KEYING_ARTIFACT_VALUES)?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| inv_shape("contentKeyBundle must be an object"))?;
    let (signer_uid, signer_dev, signer_fp) = extract_signer_triplet(obj, "contentKeyBundle")?;
    let signer = ctx
        .index
        .resolve_authorized_signer(&signer_uid, &signer_dev, &signer_fp)?;

    let art = artifact(raw);
    let mut obligations = Obligations::new();
    let entry = read_artifact(Some(&art), "contentKeyBundle", |val| {
        let b = DocumentContentKeyBundle::normalize_signed(val)?;
        if b.organization_id.as_str() != ctx.expected_org_id
            || b.document_id.as_str() != ctx.expected_doc_id
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "contentKeyBundle scope does not match provenance bundle document",
            );
        }
        if !ctx
            .document_manifest_hashes
            .contains(b.link_set_manifest_hash)
        {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "contentKeyBundle cites a linkSetManifestHash absent from verified documentManifests",
            );
        }
        for hash in &b.authorizing_manifest_hashes {
            if !ctx.container_manifest_hashes.contains(*hash) {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    "contentKeyBundle cites an authorizingManifestHash absent from verified containerManifests",
                );
            }
        }
        for hash in &b.opening_container_manifest_hashes {
            if !ctx.container_manifest_hashes.contains(*hash) {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    "contentKeyBundle cites an openingContainerManifestHash absent from verified containerManifests",
                );
            }
        }
        if encode_lower_hex(&sha256_bytes(&signer.signing_public_key)) != b.signer_key_fingerprint {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "contentKeyBundle signerKeyFingerprint mismatch",
            );
        }
        let sig = b
            .signature
            .and_then(JsString::well_formed)
            .and_then(decode_canonical_signature)
            .ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::SignatureMismatch,
                    "contentKeyBundle signature invalid",
                )
            })?;
        obligations.require(
            sig,
            b.signing_bytes()?,
            &signer.signing_public_key,
            KeyingRefusal::verification(
                KeyingVerificationCode::SignatureMismatch,
                "contentKeyBundle signature verification failed",
            ),
        );
        let ep = u64::from(b.content_key_epoch);
        let dek = decode_verified_epoch_dek(
            ctx.content_keys,
            ctx.expected_doc_id,
            ep,
            b.content_key_commitment,
        )?;
        Ok(VerifiedContentKeyEpoch {
            content_key_epoch: ep,
            content_key_commitment: b.content_key_commitment.to_owned(),
            link_set_manifest_hash: b.link_set_manifest_hash.to_owned(),
            bundle_hash: encode_lower_hex(&b.hash()?),
            dek,
        })
    })
    .map_err(|err| read_core_err(&err))??;
    verify_obligations(&obligations)?;
    Ok(entry)
}

pub(super) fn verify_content_key_bundles(
    bundles: &[String],
    ctx: &ContentKeyVerifyContext<'_>,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<BTreeMap<u64, VerifiedContentKeyEpoch>> {
    let mut epochs = BTreeMap::new();
    for raw in bundles {
        let entry = verify_one_content_key_bundle(raw, ctx)?;
        if epochs.insert(entry.content_key_epoch, entry).is_some() {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "duplicate contentKeyBundle epoch in provenance bundle",
            );
        }
    }
    let mut prev_bundle_hash: Option<String> = None;
    let mut expected_epoch: u64 = 1;
    for entry in epochs.values() {
        if entry.content_key_epoch != expected_epoch {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "contentKeyBundles must form a contiguous 1..=N epoch chain with no gaps",
            );
        }
        leaves.push(TransparencyLeaf::DocumentContentKeyBundle(
            DocumentContentKeyBundleLeaf {
                document_id: ctx.expected_doc_id.to_owned(),
                organization_id: ctx.expected_org_id.to_owned(),
                content_key_epoch: entry.content_key_epoch,
                prev_hash: prev_bundle_hash.clone(),
                bundle_hash: entry.bundle_hash.clone(),
                link_set_manifest_hash: entry.link_set_manifest_hash.clone(),
                content_key_commitment: entry.content_key_commitment.clone(),
            },
        ));
        prev_bundle_hash = Some(entry.bundle_hash.clone());
        expected_epoch = expected_epoch.saturating_add(1);
    }
    Ok(epochs)
}
