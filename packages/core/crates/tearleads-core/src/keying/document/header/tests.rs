//! The write header verifier held to the TypeScript it replaces: a replay of
//! the vectors `@tearleads/crypto` recorded from `keying/writeHeader` before
//! this module replaced it.

use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsType, KeyingResult, Obligations};

/// An authorization of a vector's `crossing`, or `undefined` for none.
fn authorization<'t>(args: Arguments<'t>, key: &str) -> crate::keying::JsValue<'t> {
    args.record("crossing").get(key)
}

/// `verifyWriteHeader` for a vector, with every signature said to verify or
/// said not to, as the vector says.
fn verify(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let key = vec![u8::try_from(args.count("writerPublicKeyFill")).unwrap(); 2592];
    let mut obligations = Obligations::new();
    let answer = verify_write_header(
        &WriteHeaderInput {
            header: args.record("input").get("header"),
            writer_public_key: &key,
            evidence: args.value("crossing"),
            // The paths cross inside each authorization here, and whole.
            paths: [
                (authorization(args, "documentAuthorization"), args.value("")),
                (authorization(args, "blobAuthorization"), args.value("")),
            ],
        },
        &mut obligations,
    );
    let signatures_hold = matches!(args.value("signatures").classify(), JsType::Bool(true));
    if let (false, Some(obligation)) = (signatures_hold, obligations.as_slice().first()) {
        assert_eq!(obligation.public_key, key);
        return Err(obligation.failure.clone());
    }
    let VerifiedWriteHeader {
        header,
        header_hash,
    } = answer?;
    assert_eq!(obligations.as_slice().len(), 1);
    let nonce_domain = Draft::object([
        ("version", 1_u32.into()),
        ("organizationId", header.organization_id.into()),
        ("objectKind", header.object_kind.as_str().into()),
        ("objectId", header.object_id.into()),
        ("contentKeyEpoch", header.content_key_epoch.into()),
        ("encryptionSuite", header.encryption_suite.into()),
        ("contentRecordId", header.content_record_id.clone().into()),
    ]);
    Ok(Draft::object([
        ("header", header.draft()),
        ("headerHash", encode_lower_hex(&header_hash).into()),
        ("nonceDomain", nonce_domain),
        ("nonceDomainHash", header.nonce_domain_hash.into()),
    ]))
}

#[test]
fn write_headers_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/document/write_header.jsonl"),
        |operation, args| match operation {
            "writeHeaderSigningInput" => {
                let header = WriteHeader::normalize_unsigned(args.value("header"))?;
                header.assert_nonce_domain_hash()?;
                let frame = String::from_utf8(header.signing_bytes()?).unwrap();
                Ok(Draft::object([
                    ("header", header.unsigned_draft()),
                    ("frame", frame.into()),
                ]))
            }
            "computeWriteHeaderHash" => WriteHeader::normalize(args.value("header"))?
                .hash()
                .map(|hash| encode_lower_hex(&hash).into()),
            "verifyWriteHeader" => verify(args),
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 890, "{ran} vectors ran");
}
