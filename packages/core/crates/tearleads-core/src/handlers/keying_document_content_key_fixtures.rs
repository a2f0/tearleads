//! What the document content-key handler tests are written from.

use tearleads_proto::v1 as proto;

use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, rpc_call};
use crate::hash::sha256_bytes;

pub(super) const SERVICE: &str = "tearleads.core.v1.DocumentKeyingService";
pub(super) const SIGNER_PUBLIC_KEY: &[u8] = b"a signer's public key";
pub(super) const COMMITMENT_1: &str =
    "1111111111111111111111111111111111111111111111111111111111111111";
pub(super) const COMMITMENT_2: &str =
    "2222222222222222222222222222222222222222222222222222222222222222";
pub(super) const MANIFEST: &str =
    "abababababababababababababababababababababababababababababababab";

pub(super) fn call<
    Request: tearleads_proto::Message,
    Response: tearleads_proto::Message + Default,
>(
    method: &str,
    request: &Request,
) -> Response {
    rpc_call(&format!("{SERVICE}/{method}"), request).unwrap()
}

/// `byte_length` zero bytes in canonical base64.
pub(super) fn zeros(byte_length: usize) -> String {
    let mut text = "A".repeat(byte_length / 3 * 4);
    text.push_str(match byte_length % 3 {
        0 => "",
        1 => "AA==",
        _ => "AAA=",
    });
    text
}

pub(super) fn bridge() -> String {
    format!(
        r#"{{"version":1,"wrappingSuite":"tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek","documentId":"document-1","predecessorEpoch":1,"predecessorCommitment":"{COMMITMENT_1}","successorEpoch":2,"successorCommitment":"{COMMITMENT_2}","iv":"{}","wrappedKey":"{}"}}"#,
        zeros(12),
        zeros(48)
    )
}

/// A keyring at `epoch` with `sealed` as its sealed text.
pub(super) fn keyring(epoch: u32, sealed: &str) -> String {
    format!(
        r#"{{"version":1,"sealingSuite":"tearleads.document.content-key-keyring.aes-256-gcm-current-dek","documentId":"document-1","contentKeyEpoch":{epoch},"contentKeyCommitment":"{COMMITMENT_2}","iv":"{}","sealed":"{sealed}"}}"#,
        zeros(12)
    )
}

pub(super) fn sealed_bytes(epoch: usize) -> usize {
    8 + (epoch - 1) * 64 + 16
}

pub(super) fn digest_of<Response>(
    outcome: Option<Response>,
    digest: impl Fn(Response) -> Option<Vec<u8>>,
) -> String {
    encode_lower_hex(&outcome.and_then(digest).expect("a digest"))
}

pub(super) fn bridge_hash() -> String {
    use proto::document_content_key_predecessor_bridge_hash_response::Outcome;
    let response: proto::DocumentContentKeyPredecessorBridgeHashResponse = call(
        "DocumentContentKeyPredecessorBridgeHash",
        &proto::DocumentContentKeyPredecessorBridgeHashRequest {
            bridge: Some(artifact(&bridge())),
        },
    );
    digest_of(response.outcome, |outcome| match outcome {
        Outcome::Digest(digest) => Some(digest),
        Outcome::Refusal(_) => None,
    })
}

pub(super) fn keyring_hash(keyring: &str) -> String {
    use proto::document_content_key_keyring_hash_response::Outcome;
    let response: proto::DocumentContentKeyKeyringHashResponse = call(
        "DocumentContentKeyKeyringHash",
        &proto::DocumentContentKeyKeyringHashRequest {
            keyring: Some(artifact(keyring)),
        },
    );
    digest_of(response.outcome, |outcome| match outcome {
        Outcome::Digest(digest) => Some(digest),
        Outcome::Refusal(_) => None,
    })
}

/// A signed bundle at epoch 2 that commits to [`bridge`] and to a keyring
/// with the hash `keyring_hash`. Its signature is zeros: the core checks none.
pub(super) fn bundle(keyring_hash: &str, authorizing: &str) -> String {
    format!(
        r#"{{"version":1,"documentId":"document-1","organizationId":"organization-1","linkSetManifestHash":"{MANIFEST}","openingContainerManifestHashes":["{MANIFEST}"],"authorizingManifestHashes":[{authorizing}],"contentKeyEpoch":2,"contentKeyCommitment":"{COMMITMENT_2}","predecessorBridgeHash":"{}","sealedKeyringHash":"{keyring_hash}","signerUserId":"user-1","signerDeviceId":"device-1","signerKeyFingerprint":"{}","signedAt":"2026-12-04T12:05:00.000Z","signature":"{}"}}"#,
        bridge_hash(),
        encode_lower_hex(&sha256_bytes(SIGNER_PUBLIC_KEY)),
        zeros(4627)
    )
}

pub(super) fn one_manifest() -> String {
    format!(r#""{MANIFEST}""#)
}

pub(super) const EXPECTED: &str = r#"{"expectedDocumentId":"document-1","expectedOrganizationId":"organization-1","expectedContentKeyCommitment":"2222222222222222222222222222222222222222222222222222222222222222"}"#;

pub(super) fn verify_request(
    bundle: &str,
    keyring: &str,
) -> proto::VerifyDocumentContentKeyBundleRequest {
    proto::VerifyDocumentContentKeyBundleRequest {
        bundle: Some(artifact(bundle)),
        signer_public_key: SIGNER_PUBLIC_KEY.to_vec(),
        expected: Some(artifact(EXPECTED)),
        expected_content_key_epoch: 2.0,
        predecessor_bridge: Some(artifact(&bridge())),
        sealed_keyring: Some(artifact(keyring)),
        sealed_in_parts: None,
    }
}

pub(super) fn verify(
    request: &proto::VerifyDocumentContentKeyBundleRequest,
) -> proto::VerifyDocumentContentKeyBundleResponse {
    call("VerifyDocumentContentKeyBundle", request)
}
