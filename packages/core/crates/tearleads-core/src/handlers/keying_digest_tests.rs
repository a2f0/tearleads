//! The methods that answer one artifact with its digest.

use tearleads_proto::v1::{
    self as proto, ArtifactJson, ErrorResponse, JsValueKind, KeyingRefusal, KeyingVerificationCode,
};

use super::testing::{
    artifact, assert_reads_an_artifact, assert_verification_refusal, noted_artifact, rpc_call,
};
use crate::encode_lower_hex;

/// The digest or the refusal a method answers an artifact with.
type Answer = Result<Result<Vec<u8>, KeyingRefusal>, ErrorResponse>;

struct DigestMethod {
    call: fn(Option<ArtifactJson>) -> Answer,
    /// The request field the artifact is in.
    field: &'static str,
    /// An artifact the TypeScript accepted, and the digest it gave it.
    accepted: &'static str,
    digest: &'static str,
    /// A text of the artifact, another for it, and the refusal of that one.
    refused: [&'static str; 3],
    noted: Noted,
}

/// A value that JSON text cannot say.
struct Noted {
    /// A text of the accepted artifact, and the one that holds the stand-in.
    stand_in: [&'static str; 2],
    key: &'static str,
    kind: JsValueKind,
    utf16: fn() -> Vec<u16>,
    refusal: &'static str,
}

macro_rules! digest_call {
    ($method:literal, $request:ident { $field:ident }, $response:ident, $outcome:ident $(,)?) => {
        |$field| {
            use proto::$outcome::Outcome;
            let response: proto::$response = rpc_call($method, &proto::$request { $field })?;
            Ok(match response.outcome.unwrap() {
                Outcome::Digest(digest) => Ok(digest),
                Outcome::Refusal(refusal) => Err(refusal),
            })
        }
    };
}

/// What a container access manifest says of its container.
const CONTAINER_STRUCTURE: DigestMethod = DigestMethod {
    call: digest_call!(
        "tearleads.core.v1.ContainerKeyingService/ContainerAccessStructuralHash",
        ContainerAccessStructuralHashRequest { structural },
        ContainerAccessStructuralHashResponse,
        container_access_structural_hash_response
    ),
    field: "structural",
    accepted: r#"{"parentContainerId":"container-parent","parentManifestHash":"abababababababababababababababababababababababababababababababab","systemSlot":"sys_v1_A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0abc","metadataDocumentId":"document-metadata"}"#,
    digest: "14cd9098e943def7c4817d7ff9d896668fb4c46146f68cc8d3f5f5dc3394150c",
    refused: [
        r#""sys_v1_A"#,
        r#""sys_v2_A"#,
        "container system slot is invalid",
    ],
    noted: Noted {
        stand_in: [r#""document-metadata""#, "null"],
        key: "metadataDocumentId",
        kind: JsValueKind::Undefined,
        utf16: Vec::new,
        refusal: "container access metadata state.metadataDocumentId must be a string",
    },
};

/// The domain of a content record's nonce.
const NONCE_DOMAIN: DigestMethod = DigestMethod {
    call: digest_call!(
        "tearleads.core.v1.DocumentKeyingService/ContentRecordNonceDomainHash",
        ContentRecordNonceDomainHashRequest { domain },
        ContentRecordNonceDomainHashResponse,
        content_record_nonce_domain_hash_response
    ),
    field: "domain",
    accepted: r#"{"version":1,"organizationId":"organization-1","objectKind":"document","objectId":"document-1","contentKeyEpoch":3,"encryptionSuite":"aes-256-gcm-hkdf-sha256-record-key","contentRecordId":"123e4567-e89b-42d3-a456-426614174000"}"#,
    digest: "3525525510c4eee473e4a72bd25b1842d23731d918fff60185e8d3df36feaf4e",
    refused: [
        r#""contentKeyEpoch":3"#,
        r#""contentKeyEpoch":0"#,
        "content record nonce domain.contentKeyEpoch must be a positive integer",
    ],
    noted: Noted {
        stand_in: [r#""organization-1""#, r#""organization-\ufffd""#],
        key: "organizationId",
        kind: JsValueKind::IllFormedString,
        // The id the stand-in is of: its last code unit is a lone surrogate.
        utf16: || "organization-".encode_utf16().chain([0xd800]).collect(),
        refusal: "payload.payload.organizationId must be well-formed Unicode",
    },
};

/// A principal's state as a leaf of its history index.
const HISTORY_LEAF: DigestMethod = DigestMethod {
    call: digest_call!(
        "tearleads.core.v1.PrincipalKeyingService/PrincipalHistoryIndexLeaf",
        PrincipalHistoryIndexLeafRequest { state },
        PrincipalHistoryIndexLeafResponse,
        principal_history_index_leaf_response
    ),
    field: "state",
    accepted: r#"{"principalType":"group","principalId":"group-1","version":7,"keyEpoch":2,"keyFingerprint":"abababababababababababababababababababababababababababababababab","stateHash":"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","signature":"c2lnbmF0dXJl"}"#,
    digest: "745f5076aae5e66034268bdd7b306492321c1da9d3918cf31fe3567ffc6659d1",
    refused: [
        r#""principalId":"group-1","#,
        "",
        "payload.payload.principalId is undefined",
    ],
    noted: Noted {
        stand_in: [r#""version":7"#, r#""version":0"#],
        key: "version",
        kind: JsValueKind::NegativeZero,
        utf16: Vec::new,
        refusal: "payload.payload.version contains negative zero",
    },
};

/// What a new device commits to when it asks to be paired.
const PAIRING_COMMITMENT: DigestMethod = DigestMethod {
    call: digest_call!(
        "tearleads.core.v1.UserDeviceStateService/DevicePairingCommitment",
        DevicePairingCommitmentRequest { pairing },
        DevicePairingCommitmentResponse,
        device_pairing_commitment_response
    ),
    field: "pairing",
    accepted: r#"{"pairingId":"pairing-1","deviceId":"123e4567-e89b-42d3-a456-426614174000","signingPublicKey":"c2lnbmluZw==","encapsulationPublicKey":"ZW5jYXBzdWxhdGlvbg=="}"#,
    digest: "e775a688366223dfc97060a56c0f16198fda37720d9a9b2f0af98776a136c85a",
    refused: [
        r#""pairingId":"pairing-1","#,
        "",
        "payload.payload.pairingId is undefined",
    ],
    noted: Noted {
        stand_in: [r#""c2lnbmluZw==""#, "null"],
        key: "signingPublicKey",
        kind: JsValueKind::NonFiniteNumber,
        utf16: Vec::new,
        refusal: "payload.payload.signingPublicKey contains a non-finite number",
    },
};

const METHODS: [DigestMethod; 4] = [
    CONTAINER_STRUCTURE,
    NONCE_DOMAIN,
    HISTORY_LEAF,
    PAIRING_COMMITMENT,
];

impl DigestMethod {
    /// Asserts `changed`, which is not the accepted artifact, is refused.
    fn assert_refuses(&self, changed: ArtifactJson, message: &str) {
        let field = self.field;
        assert_ne!(changed.json, self.accepted, "{field}");
        let answer = (self.call)(Some(changed));
        let Ok(Err(refusal)) = answer else {
            panic!("{field}: expected a refusal, got {answer:?}");
        };
        assert_verification_refusal(&refusal, KeyingVerificationCode::InvalidShape, message);
    }
}

#[test]
fn an_accepted_artifact_is_answered_with_its_digest() {
    for method in METHODS {
        let digest = (method.call)(Some(artifact(method.accepted)));
        let digest = encode_lower_hex(&digest.unwrap().unwrap());
        assert_eq!(digest, method.digest, "{}", method.field);
    }
}

#[test]
fn a_refused_artifact_is_answered_with_its_refusal_and_not_an_rpc_error() {
    for method in METHODS {
        let [text, other, message] = method.refused;
        let changed = method.accepted.replace(text, other);
        method.assert_refuses(artifact(&changed), message);
    }
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    for method in METHODS {
        let noted = &method.noted;
        let [text, stand_in] = noted.stand_in;
        let json = method.accepted.replace(text, stand_in);
        let changed = noted_artifact(&json, &[noted.key], noted.kind, &(noted.utf16)());
        method.assert_refuses(changed, noted.refusal);
    }
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    for method in METHODS {
        assert_reads_an_artifact(method.call, method.field, method.accepted);
    }
}
