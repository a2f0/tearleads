//! `verifyDocumentContentKeyBundle`: a signed document content-key bundle
//! held to what its caller expects of it, to its signer's key, and to the
//! bridge and the keyring served with it.

use super::content_key_bridge::DocumentContentKeyPredecessorBridge;
use super::content_key_bundle::{BUNDLE, DocumentContentKeyBundle};
use super::content_key_keyring::{DocumentContentKeyKeyring, SealedText};
use super::js::{is_str, is_string, is_truthy, labeled, same_number};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::{
    JsRecord, JsString, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, refuse, refuse_error,
};

/// What a caller gives `verifyDocumentContentKeyBundle`.
#[derive(Debug, Clone, Copy)]
pub struct DocumentContentKeyBundleInput<'t, 'k> {
    /// The signed bundle.
    pub bundle: JsValue<'t>,
    /// The key the bundle's signer is said to hold.
    pub signer_public_key: &'k [u8],
    /// An object of the values the bundle is held to, by the names the
    /// TypeScript input gives them: `expectedDocumentId`,
    /// `expectedOrganizationId`, `expectedContentKeyCommitment`, and, each
    /// optional,
    /// `expectedLinkSetManifestHash`,
    /// `expectedOpeningContainerManifestHashes`,
    /// `expectedAuthorizingManifestHashes`, `expectedPredecessorCommitment`,
    /// `expectedSignerUserId`, and `expectedSignerDeviceId`.
    pub expected: JsValue<'t>,
    /// The epoch the bundle is held to: the caller's
    /// `expectedContentKeyEpoch`, or `NaN` if it is no number. It is not read
    /// from `expected`, where an infinity would read as `NaN`.
    pub expected_content_key_epoch: f64,
    /// The bridge served with the bundle, or `null`.
    pub predecessor_bridge: JsValue<'t>,
    /// The keyring served with the bundle, or `null`.
    pub sealed_keyring: JsValue<'t>,
    /// The caller's `requireSealedKeyring`: whether a bundle past epoch 1
    /// may be served without its keyring. `undefined` requires it.
    pub require_sealed_keyring: JsValue<'t>,
    /// How the keyring's sealed text crossed.
    pub sealed_text: SealedText,
}

/// A bundle the verifier accepted, once its signature holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDocumentContentKeyBundle<'t> {
    /// The normalized bundle.
    pub bundle: DocumentContentKeyBundle<'t>,
    /// The bundle's hash.
    pub bundle_hash: [u8; 32],
    /// The keyring whose hash is left to check: one whose sealed text
    /// crossed in parts. Its holder hashes it in pieces and refuses with
    /// [`sealed_keyring_hash_mismatch`] unless the hash is the bundle's
    /// `sealed_keyring_hash`.
    pub unhashed_sealed_keyring: Option<DocumentContentKeyKeyring<'t>>,
}

fn mismatch<T>(code: KeyingVerificationCode, what: &str) -> KeyingResult<T> {
    refuse(code, [BUNDLE, " ", what].concat())
}

/// The refusal of a keyring that is not the one the bundle commits to.
#[must_use]
pub fn sealed_keyring_hash_mismatch() -> KeyingRefusal {
    KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        labeled(BUNDLE, " sealedKeyringHash does not match sealed keyring"),
    )
}

/// `assertExpectedHashListMatches`: whether `expected`, once its repeats are
/// dropped and it is put in canonical order, is `actual`. An expectation
/// that is `undefined` holds the bundle to nothing.
fn hash_list_matches(actual: &[&str], expected: JsValue<'_>) -> bool {
    if expected.is_undefined() {
        return true;
    }
    let Some(items) = expected.as_array() else {
        return false;
    };
    // `actual` is distinct and in canonical order, so the two are one list
    // exactly when every expected item is one of `actual` and every one of
    // `actual` is expected. A value that is no string is no hash.
    let mut expected_at = vec![false; actual.len()];
    for item in items.iter() {
        let found = item
            .well_formed_str()
            .and_then(|hash| actual.binary_search(&hash).ok())
            .and_then(|index| expected_at.get_mut(index));
        match found {
            Some(seen) => *seen = true,
            None => return false,
        }
    }
    expected_at.into_iter().all(|seen| seen)
}

/// `assertExpectedBundleBindings`.
fn assert_expected_bindings(
    bundle: &DocumentContentKeyBundle<'_>,
    expected: JsRecord<'_>,
    expected_epoch: f64,
) -> KeyingResult<()> {
    use KeyingVerificationCode::{HashMismatch, ObjectMismatch, Rollback, SignerMismatch};
    let epoch = f64::from(bundle.content_key_epoch);
    let expected_link_set = expected.get("expectedLinkSetManifestHash");
    let expected_user = expected.get("expectedSignerUserId");
    let expected_device = expected.get("expectedSignerDeviceId");
    if !is_string(expected.get("expectedDocumentId"), bundle.document_id) {
        return mismatch(
            ObjectMismatch,
            "documentId does not match expected document",
        );
    }
    if !is_string(
        expected.get("expectedOrganizationId"),
        bundle.organization_id,
    ) {
        return mismatch(
            ObjectMismatch,
            "organizationId does not match expected organization",
        );
    }
    if epoch < expected_epoch {
        return mismatch(Rollback, "contentKeyEpoch regresses behind expected epoch");
    }
    if !same_number(epoch, expected_epoch) {
        return mismatch(
            ObjectMismatch,
            "contentKeyEpoch does not match expected epoch",
        );
    }
    if !is_str(
        expected.get("expectedContentKeyCommitment"),
        bundle.content_key_commitment,
    ) {
        return mismatch(
            HashMismatch,
            "contentKeyCommitment does not match expected epoch commitment",
        );
    }
    if !expected_link_set.is_undefined()
        && !is_str(expected_link_set, bundle.link_set_manifest_hash)
    {
        return mismatch(
            HashMismatch,
            "linkSetManifestHash does not match expected manifest",
        );
    }
    if !hash_list_matches(
        &bundle.opening_container_manifest_hashes,
        expected.get("expectedOpeningContainerManifestHashes"),
    ) {
        return mismatch(
            HashMismatch,
            "openingContainerManifestHashes do not match expected container manifests",
        );
    }
    if !hash_list_matches(
        &bundle.authorizing_manifest_hashes,
        expected.get("expectedAuthorizingManifestHashes"),
    ) {
        return mismatch(
            HashMismatch,
            "authorizingManifestHashes do not match expected authorizing container manifests",
        );
    }
    if !expected_user.is_undefined() && !is_string(expected_user, bundle.signer_user_id) {
        return mismatch(SignerMismatch, "signerUserId does not match expected user");
    }
    if !expected_device.is_undefined() && !is_str(expected_device, bundle.signer_device_id) {
        return mismatch(
            SignerMismatch,
            "signerDeviceId does not match expected device",
        );
    }
    Ok(())
}

/// `assertBundlePredecessorBridge`.
fn assert_predecessor_bridge(
    bundle: &DocumentContentKeyBundle<'_>,
    predecessor_bridge: JsValue<'_>,
    expected_predecessor_commitment: JsValue<'_>,
) -> KeyingResult<()> {
    use KeyingVerificationCode::{HashMismatch, InvalidShape, MissingDependency, ObjectMismatch};
    let Some(bridge_hash) = bundle.predecessor_bridge_hash else {
        if !predecessor_bridge.is_null() {
            return mismatch(
                InvalidShape,
                "at epoch 1 must not accompany a predecessor bridge",
            );
        }
        return Ok(());
    };
    if predecessor_bridge.is_null() {
        return mismatch(
            MissingDependency,
            "requires its committed predecessor bridge",
        );
    }
    let bridge = DocumentContentKeyPredecessorBridge::normalize(predecessor_bridge)?;
    if bridge.document_id != bundle.document_id
        || bridge.successor_epoch != bundle.content_key_epoch
        || bridge.successor_commitment != bundle.content_key_commitment
    {
        return mismatch(
            ObjectMismatch,
            "predecessor bridge does not match bundle epoch or commitment",
        );
    }
    if !expected_predecessor_commitment.is_undefined()
        && !expected_predecessor_commitment.is_null()
        && !is_str(
            expected_predecessor_commitment,
            bridge.predecessor_commitment,
        )
    {
        return mismatch(
            HashMismatch,
            "predecessor bridge does not match expected predecessor commitment",
        );
    }
    if encode_lower_hex(&bridge.hash()?) != bridge_hash {
        return mismatch(
            HashMismatch,
            "predecessorBridgeHash does not match predecessor bridge",
        );
    }
    Ok(())
}

/// `assertBundleSealedKeyring`. The keyring it returns is one whose hash is
/// left to check, because its sealed text crossed in parts.
fn assert_sealed_keyring<'t>(
    bundle: &DocumentContentKeyBundle<'_>,
    input: &DocumentContentKeyBundleInput<'t, '_>,
) -> KeyingResult<Option<DocumentContentKeyKeyring<'t>>> {
    use KeyingVerificationCode::{InvalidShape, MissingDependency, ObjectMismatch};
    let Some(keyring_hash) = bundle.sealed_keyring_hash else {
        if !input.sealed_keyring.is_null() {
            return mismatch(
                InvalidShape,
                "at epoch 1 must not accompany a sealed keyring",
            );
        }
        return Ok(None);
    };
    if input.sealed_keyring.is_null() {
        // `requireSealedKeyring ?? true`.
        let required = input.require_sealed_keyring.is_undefined()
            || input.require_sealed_keyring.is_null()
            || is_truthy(input.require_sealed_keyring);
        if !required {
            return Ok(None);
        }
        return mismatch(MissingDependency, "requires its committed sealed keyring");
    }
    let keyring = DocumentContentKeyKeyring::normalize(input.sealed_keyring, input.sealed_text)?;
    if keyring.document_id != bundle.document_id
        || keyring.content_key_epoch != bundle.content_key_epoch
        || keyring.content_key_commitment != bundle.content_key_commitment
    {
        return mismatch(
            ObjectMismatch,
            "sealed keyring does not match bundle epoch or commitment",
        );
    }
    // `assertSealedDocumentContentKeyKeyringLength` holds here: the keyring
    // was normalized at this epoch, which checked its length.
    match keyring.hash()? {
        Some(hash) if encode_lower_hex(&hash) == keyring_hash => Ok(None),
        Some(_) => Err(sealed_keyring_hash_mismatch()),
        None => Ok(Some(keyring)),
    }
}

/// `verifyDocumentContentKeyBundle`.
///
/// The bundle's signature is not checked here: where the TypeScript checks
/// it, it is recorded in `obligations`, and the verifier goes on as if it
/// held. A refusal with no obligation recorded was reached before the
/// signature; one with it recorded is about the bridge or the keyring, and
/// stands only if the signature holds.
///
/// # Errors
///
/// The refusal the TypeScript verifier gives, in the order it checks: the
/// bundle's shape, the signer key's fingerprint, the caller's expectations,
/// the signature's encoding, then, behind the signature, the bridge and the
/// keyring.
pub fn verify_document_content_key_bundle<'t>(
    input: &DocumentContentKeyBundleInput<'t, '_>,
    obligations: &mut Obligations,
) -> KeyingResult<VerifiedDocumentContentKeyBundle<'t>> {
    use KeyingVerificationCode::{SignatureMismatch, SignerMismatch};
    let bundle = DocumentContentKeyBundle::normalize_signed(input.bundle)?;
    let fingerprint = encode_lower_hex(&sha256_bytes(input.signer_public_key));
    if fingerprint != bundle.signer_key_fingerprint {
        return mismatch(
            SignerMismatch,
            "signer fingerprint does not match signer public key",
        );
    }
    let Some(expected) = input.expected.as_record() else {
        return refuse_error(labeled(BUNDLE, " expectations must be an object"));
    };
    assert_expected_bindings(&bundle, expected, input.expected_content_key_epoch)?;
    let signature = bundle
        .signature
        .and_then(JsString::well_formed)
        .and_then(decode_canonical_signature);
    let Some(signature) = signature else {
        return mismatch(SignatureMismatch, "signature is invalid");
    };
    obligations.require(
        signature,
        bundle.signing_bytes()?,
        input.signer_public_key,
        KeyingRefusal::verification(
            SignatureMismatch,
            labeled(BUNDLE, " signature verification failed"),
        ),
    );
    assert_predecessor_bridge(
        &bundle,
        input.predecessor_bridge,
        expected.get("expectedPredecessorCommitment"),
    )?;
    let unhashed_sealed_keyring = assert_sealed_keyring(&bundle, input)?;
    Ok(VerifiedDocumentContentKeyBundle {
        bundle_hash: bundle.hash()?,
        bundle,
        unhashed_sealed_keyring,
    })
}
