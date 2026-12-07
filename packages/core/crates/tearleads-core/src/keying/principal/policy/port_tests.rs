//! What the principal policy port answers where its vectors cannot say.
//!
//! The TypeScript read whatever its callers handed it, so a value of the
//! wrong type either threw the engine's `TypeError` or compared unequal. The
//! port reads each value as the type it is declared to be. These tests pin
//! those answers, and what the port records for the signatures of a chain.
//! Each starts from the arguments of a recorded vector.

use tearleads_proto::v1 as proto;

use super::super::*;
use super::vector_tests::{chain_input, public_keys};
use crate::canonical::parse_canonical_json;
use crate::keying::limits::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES};
use crate::keying::{
    JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations, read_artifact,
};

const SIGNATURES: &str = include_str!("../../vectors/principal/policy_signatures.jsonl");
const BUNDLES: &str = include_str!("../../vectors/principal/policy_bundle.jsonl");

/// The arguments of the vector of `file` named `name`, as JSON text.
fn arguments(file: &str, name: &str) -> String {
    file.lines()
        .filter(|line| !line.starts_with('#'))
        .find_map(|line| {
            let parsed = parse_canonical_json(line).unwrap();
            let vector = parsed.as_object().unwrap();
            (vector.get("name").unwrap().as_str() == Some(name))
                .then(|| vector.get("args").unwrap().to_canonical_string())
        })
        .unwrap_or_else(|| panic!("no vector {name}"))
}

/// Two states of one admin: a member added.
fn member_added() -> String {
    arguments(
        SIGNATURES,
        "verifyPrincipalPolicySnapshot of a member added",
    )
}

/// A bundle of one state.
fn first_state_bundle() -> String {
    arguments(BUNDLES, "verifyPrincipalPolicyBundle of a first state")
}

fn read<T>(
    json: &str,
    verify: impl for<'t> FnOnce(JsValue<'t>) -> KeyingResult<T>,
) -> KeyingResult<T> {
    let artifact = proto::ArtifactJson {
        json: json.to_owned(),
        notes: Vec::new(),
    };
    read_artifact(Some(&artifact), "args", verify).unwrap()
}

/// What the verifier answers for `args`, and the signatures it recorded.
/// `keys` replaces the keys the arguments spell, when it is given.
fn verified(
    args: &str,
    policy: &str,
    keys: Option<Vec<Vec<u8>>>,
) -> (KeyingResult<usize>, Obligations) {
    let mut obligations = Obligations::new();
    let answer = read(args, |args| {
        let args = args.as_record().unwrap();
        let keys = keys.unwrap_or_else(|| public_keys(args.get("signerPublicKeys")));
        let input = chain_input(|name| args.get(name), policy, &keys);
        verify_principal_policy(&input, &mut obligations).map(|chain| chain.entries.len())
    });
    (answer, obligations)
}

fn snapshot(args: &str) -> (KeyingResult<usize>, Obligations) {
    verified(args, "snapshot", None)
}

fn refusal(code: KeyingVerificationCode, message: &str) -> KeyingRefusal {
    KeyingRefusal::verification(code, message)
}

fn invalid_shape(message: &str) -> KeyingRefusal {
    refusal(KeyingVerificationCode::InvalidShape, message)
}

/// `args` with `replacement` in place of the text `field`.
fn with(args: &str, field: &str, replacement: &str) -> String {
    assert!(args.contains(field), "{field} is not in the arguments");
    args.replacen(field, replacement, 1)
}

#[test]
fn an_accepted_chain_records_the_signature_of_each_state_in_order() {
    let (answer, obligations) = snapshot(&member_added());
    assert_eq!(answer, Ok(2));
    let recorded = obligations.as_slice();
    assert_eq!(recorded.len(), 2);
    for (obligation, version) in recorded.iter().zip(["\"version\":1,", "\"version\":2,"]) {
        assert_eq!(obligation.signature.len(), ML_DSA87_SIGNATURE_BYTES);
        assert_eq!(obligation.public_key, vec![9; ML_DSA87_PUBLIC_KEY_BYTES]);
        let frame = String::from_utf8(obligation.message.clone()).unwrap();
        assert!(frame.starts_with(r#"{"domain":"tearleads.principal-state","#));
        assert!(frame.contains(version), "{frame}");
        assert_eq!(
            obligation.failure,
            refusal(
                KeyingVerificationCode::SignatureMismatch,
                "principal policy state signature verification failed",
            )
        );
    }
}

#[test]
fn a_refusal_before_the_signatures_records_none() {
    let broken = with(&member_added(), r#""memberCount":2"#, r#""memberCount":3"#);
    let (answer, obligations) = snapshot(&broken);
    assert_eq!(
        answer.unwrap_err().verification_code(),
        Some(KeyingVerificationCode::HashMismatch)
    );
    assert_eq!(obligations.as_slice().len(), 0);
}

#[test]
fn a_refusal_after_the_signatures_keeps_them() {
    let referenced = with(
        &member_added(),
        r#"{"signerPublicKeys""#,
        r#"{"expectedReference":{"principalType":"group","principalId":"group-2"},"signerPublicKeys""#,
    );
    let (answer, obligations) = snapshot(&referenced);
    assert_eq!(
        answer,
        Err(refusal(
            KeyingVerificationCode::ObjectMismatch,
            "principal policy bundle does not match referenced principal",
        ))
    );
    assert_eq!(obligations.as_slice().len(), 2);
}

#[test]
fn a_state_whose_signature_cannot_be_checked_is_recorded_with_none_and_ends_the_record() {
    // No key for the signer of either state: one obligation, with no key.
    let (answer, obligations) = verified(
        &with(
            &member_added(),
            r#""signerPublicKeys":[{"#,
            r#""signerPublicKeys":[],"unused":[{"#,
        ),
        "snapshot",
        None,
    );
    assert_eq!(answer, Ok(2));
    let [unsigned] = obligations.as_slice() else {
        panic!(
            "expected one obligation, got {}",
            obligations.as_slice().len()
        );
    };
    assert_eq!(
        (unsigned.signature.len(), unsigned.public_key.len()),
        (0, 0)
    );
    assert_eq!(
        unsigned.failure,
        refusal(
            KeyingVerificationCode::MissingDependency,
            "principal policy signer public key is unavailable",
        )
    );

    // The second state's signature is no signature: the first state's is
    // recorded, then the second's with none, under its signer's key.
    let args = member_added();
    // The current state is written ahead of the states before it.
    let second_signature = args.find(r#""signature":""#).unwrap();
    let mut unsigned_second = args.clone();
    unsigned_second.insert(second_signature + r#""signature":""#.len(), '!');
    let (answer, obligations) = snapshot(&unsigned_second);
    assert_eq!(answer, Ok(2));
    let [first, second] = obligations.as_slice() else {
        panic!(
            "expected two obligations, got {}",
            obligations.as_slice().len()
        );
    };
    assert_eq!(first.signature.len(), ML_DSA87_SIGNATURE_BYTES);
    assert_eq!(second.signature.len(), 0);
    assert_eq!(second.public_key.len(), ML_DSA87_PUBLIC_KEY_BYTES);
    assert_eq!(
        second.failure.verification_code(),
        Some(KeyingVerificationCode::SignatureMismatch)
    );
}

#[test]
fn signers_that_are_not_signers_are_refused() {
    let args = member_added();
    let signers = r#""signerPublicKeys":[{"#;
    for (given, message) in [
        (
            r#""signerPublicKeys":7,"unused":[{"#,
            "principal policy signer keys must be an array",
        ),
        (
            r#""signerPublicKeys":[7],"unused":[{"#,
            "principal policy signer key must be an object",
        ),
        (
            r#""signerPublicKeys":[{"userId":7}],"unused":[{"#,
            "principal policy signer user must be a string",
        ),
    ] {
        let keys = vec![
            vec![9; ML_DSA87_PUBLIC_KEY_BYTES];
            usize::from(given.contains("[7]") || given.contains("userId"))
        ];
        let (answer, obligations) = verified(&with(&args, signers, given), "snapshot", Some(keys));
        assert_eq!(answer, Err(invalid_shape(message)), "{given}");
        assert_eq!(obligations.as_slice().len(), 0);
    }
    // Signers and keys that do not pair are a fault of the caller's, refused.
    let (answer, _) = verified(&args, "snapshot", Some(Vec::new()));
    assert_eq!(
        answer,
        Err(invalid_shape(
            "principal policy signers do not pair with their public keys"
        ))
    );
}

#[test]
fn a_chain_that_is_not_one_is_refused() {
    let args = member_added();
    let (answer, _) = snapshot(&with(
        &args,
        r#""previousStates":["#,
        r#""previousStates":7,"unused":["#,
    ));
    assert_eq!(
        answer,
        Err(invalid_shape(
            "principal policy previous states must be an array"
        ))
    );
    // An entry that is truthy and no object, where the TypeScript read
    // properties of a number.
    let previous = args.find(r#""previousStates":["#).unwrap() + r#""previousStates":["#.len();
    let mut number = args.clone();
    number.insert_str(previous, "7,");
    let number = with(&number, r#""version":2}"#, r#""version":3}"#);
    let (answer, _) = snapshot(&number);
    assert_eq!(
        answer,
        Err(invalid_shape(
            "principal policy chain entry must be an object"
        ))
    );
}

#[test]
fn evidence_that_is_no_external_authority_is_refused_and_a_falsy_one_is_none() {
    let args = member_added();
    let given = |authority: &str| {
        with(
            &args,
            r#"{"signerPublicKeys""#,
            &format!(r#"{{"externalAuthority":{authority},"signerPublicKeys""#),
        )
    };
    for falsy in ["null", "0", "false", r#""""#] {
        assert_eq!(snapshot(&given(falsy)).0, Ok(2), "{falsy}");
    }
    let head = r#"{"principalType":"group","principalId":"admins","version":1,"keyEpoch":1,"stateHash":"h","keyFingerprint":"f"}"#;
    for malformed in [
        "7".to_owned(),
        r#"{"currentHead":7,"states":[]}"#.to_owned(),
        format!(r#"{{"currentHead":{head},"states":7}}"#),
        format!(r#"{{"currentHead":{head},"states":[7]}}"#),
        format!(r#"{{"currentHead":{head},"states":[{{"head":{head},"projection":7}}]}}"#),
        format!(r#"{{"currentHead":{head},"states":[{{"head":{head},"projection":[7]}}]}}"#),
        format!(
            r#"{{"currentHead":{head},"states":[{{"head":{head},"projection":[{{"userId":7,"role":"admin"}}]}}]}}"#
        ),
        format!(
            r#"{{"currentHead":{head},"states":[{{"head":{},"projection":[]}}]}}"#,
            head.replace(r#""version":1"#, r#""version":"1""#)
        ),
    ] {
        assert_eq!(
            snapshot(&given(&malformed)).0,
            Err(invalid_shape(
                "principal policy external authority is invalid"
            )),
            "{malformed}"
        );
    }
    // An authority that is one, and that no state cites, changes nothing.
    let unused =
        format!(r#"{{"currentHead":{head},"states":[{{"head":{head},"projection":[]}}]}}"#);
    assert_eq!(snapshot(&given(&unused)).0, Ok(2));
}

#[test]
fn a_checkpoint_whose_version_is_no_number_is_not_in_the_chain() {
    let args = first_state_bundle();
    let checkpoint = |version: &str| {
        with(
            &args,
            r#"{"bundle""#,
            &format!(
                r#"{{"localCheckpoint":{{"principalType":"group","principalId":"group-1","version":{version},"stateHash":"h"}},"bundle""#
            ),
        )
    };
    for version in [r#""1""#, r#""5""#, "null", "true", "[1]"] {
        let (answer, obligations) = verified(&checkpoint(version), "bundle", None);
        assert_eq!(
            answer,
            Err(refusal(
                KeyingVerificationCode::StalePredecessor,
                "principal policy chain does not extend the local checkpoint",
            )),
            "{version}"
        );
        assert_eq!(obligations.as_slice().len(), 1);
    }
}

#[test]
fn current_artifacts_that_are_not_what_they_are_declared_are_refused() {
    let args = first_state_bundle();
    let run = |args: &str, payload: Option<&[u8]>| {
        let mut obligations = Obligations::new();
        read(args, |args| {
            let args = args.as_record().unwrap();
            let keys = public_keys(args.get("signerPublicKeys"));
            let mut input = chain_input(|name| args.get(name), "bundle", &keys);
            if let Some(artifacts) = input.current_artifacts.as_mut() {
                artifacts.payload_ciphertext = payload;
            }
            verify_principal_policy(&input, &mut obligations).map(|chain| chain.entries.len())
        })
    };
    assert_eq!(run(&args, Some(b"payload")), Ok(1));
    assert_eq!(
        run(&args, None),
        Err(invalid_shape(
            "principal policy payload ciphertext must be a string"
        ))
    );
    let no_envelopes = with(
        &args,
        r#""currentMemberEnvelopes":{"#,
        r#""currentMemberEnvelopes":7,"unused":{"#,
    );
    assert_eq!(
        run(&no_envelopes, Some(b"payload")),
        Err(invalid_shape(
            "principal policy member envelopes must be an object"
        ))
    );
}

#[test]
fn a_transition_names_its_code_message_and_refusal() {
    use TransitionMismatchCode as Code;
    let all = [
        Code::EpochAdvanceWithoutKeyMaterial,
        Code::GrantRemovalWithoutKeyRotation,
        Code::KeyChangeWithoutEpoch,
        Code::KeyEpochDecrease,
        Code::KeyEpochJump,
        Code::MemberIdentityChanged,
        Code::PreviousHashMismatch,
        Code::PrincipalMismatch,
        Code::ShrinkWithoutKeyRotation,
        Code::VersionNotContiguous,
    ];
    for code in all {
        let refusal = code.refusal();
        assert_eq!(refusal.message, code.message());
        let expected = match code {
            Code::MemberIdentityChanged => KeyingVerificationCode::HashMismatch,
            Code::PreviousHashMismatch => KeyingVerificationCode::StalePredecessor,
            Code::PrincipalMismatch | Code::VersionNotContiguous => {
                KeyingVerificationCode::InvalidShape
            }
            _ => KeyingVerificationCode::KeyEpochReuse,
        };
        assert_eq!(
            refusal.verification_code(),
            Some(expected),
            "{}",
            code.as_str()
        );
    }
}

#[test]
fn a_signer_is_found_by_its_user_and_its_fingerprint_and_not_by_their_text() {
    let key = vec![vec![9; ML_DSA87_PUBLIC_KEY_BYTES]];
    let fingerprint =
        crate::encode_lower_hex(&crate::hash::sha256_bytes(&[9; ML_DSA87_PUBLIC_KEY_BYTES]));
    let signers = format!(r#"[{{"userId":"user:x","signingKeyFingerprint":"{fingerprint}"}}]"#);
    let found = read(&signers, |signers| {
        let keys = PolicySignerKeys::read(signers, &key)?;
        Ok((
            keys.key_for("user:x", &fingerprint).is_some(),
            // `user:x:<hex>` is also what `user` and `x:<hex>` spell.
            keys.key_for("user", &format!("x:{fingerprint}")).is_some(),
            keys.key_for("user:x", "").is_some(),
        ))
    });
    assert_eq!(found, Ok((true, false, false)));
}

#[test]
fn an_external_authority_head_is_its_fields_and_not_their_text() {
    use crate::keying::principal::PrincipalStateExternalAuthority;
    let hash = "ab".repeat(32);
    // `group:org:2:1:1:<hash>:f` is what both of these heads spell when
    // their fields are joined with colons.
    let held = format!(
        r#"{{"principalType":"group","principalId":"org:2","version":1,"keyEpoch":1,"stateHash":"{hash}","keyFingerprint":"f"}}"#
    );
    let authority = format!(
        r#"{{"currentHead":{held},"states":[{{"head":{held},"projection":[{{"userId":"user","role":"admin"}}]}}]}}"#
    );
    let shifted_hash = format!("1:{hash}");
    let cited = |principal_id, version, state_hash| PrincipalStateExternalAuthority {
        principal_id,
        version,
        key_epoch: 1.0,
        state_hash,
        key_fingerprint: "f",
    };
    let found = read(&authority, |value| {
        let authority = ExternalAuthority::read(value)?;
        Ok((
            authority.includes_admin_signer(Some(&cited("org:2", 1.0, &hash)), "user"),
            authority.includes_admin_signer(Some(&cited("org", 2.0, &shifted_hash)), "user"),
        ))
    });
    assert_eq!(found, Ok((true, false)));

    // Two citations at one version that differ only across a colon are two
    // heads, so the second goes back on the first.
    let mut progress = ExternalAuthorityProgress::default();
    assert_eq!(progress.admit(Some(cited("org", 2.0, "1:h"))), Ok(()));
    let mut other = cited("org", 2.0, "1");
    other.key_fingerprint = "h:f";
    let mut first = cited("org", 2.0, "1:h");
    first.key_fingerprint = "f";
    let mut progress = ExternalAuthorityProgress::default();
    assert_eq!(progress.admit(Some(first)), Ok(()));
    assert_eq!(
        progress.admit(Some(other)),
        Err(refusal(
            KeyingVerificationCode::Rollback,
            "principal policy external authority head rolled back",
        ))
    );
}
