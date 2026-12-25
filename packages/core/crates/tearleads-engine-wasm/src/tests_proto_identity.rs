//! `EngineIdentityService` over Protobuf, as the worker calls it before it opens a
//! database. The database of these tests has no tables, so a call that read or wrote
//! any would fail.

use tearleads_core::hash::sha256_bytes;
use tearleads_proto::Message;

use super::*;
use crate::tests_proto_dispatch::{ProtoHarness, call_proto};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn call<Req: Message, Resp: Message + Default>(
    harness: &mut ProtoHarness,
    name: &str,
    request: &Req,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let method = format!("tearleads.engine.v1.EngineIdentityService/{name}");
    call_proto(&harness.host, &mut harness.state, &method, request)
}

fn create(
    harness: &mut ProtoHarness,
) -> Result<CreateIdentityResponse, Box<dyn std::error::Error>> {
    call(harness, "CreateIdentity", &CreateIdentityRequest {})
}

#[test]
fn a_created_identity_is_new_and_is_the_one_that_its_phrase_derives() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let first = create(&mut harness)?;
    let second = create(&mut harness)?;
    assert_ne!(first.seed_phrase, second.seed_phrase);
    assert_ne!(first.signing_fingerprint, second.signing_fingerprint);

    let derived: DeriveIdentityResponse = call(
        &mut harness,
        "DeriveIdentity",
        &DeriveIdentityRequest {
            seed_phrase: format!(" {} ", first.seed_phrase.to_uppercase()),
            public_only: false,
        },
    )?;
    assert_eq!(derived.status, i32::from(SeedPhraseStatus::Valid));
    assert_eq!(derived.seed_phrase, first.seed_phrase);
    assert_eq!(derived.key_pairs, first.key_pairs);
    assert_eq!(derived.signing_fingerprint, first.signing_fingerprint);
    let keys = first.key_pairs.as_ref().ok_or("no keys")?;
    assert_eq!(
        first.signing_fingerprint,
        hex_lower(&sha256_bytes(&keys.signing_public_key))
    );
    assert!(!keys.signing_secret_key.is_empty() && !keys.encapsulation_secret_key.is_empty());
    Ok(())
}

#[test]
fn a_recovery_gets_the_public_keys_and_nothing_secret() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let created = create(&mut harness)?;
    let derived: DeriveIdentityResponse = call(
        &mut harness,
        "DeriveIdentity",
        &DeriveIdentityRequest {
            seed_phrase: created.seed_phrase.clone(),
            public_only: true,
        },
    )?;
    let created_keys = created.key_pairs.as_ref().ok_or("no keys")?;
    assert_eq!(derived.seed_phrase, "");
    assert_eq!(derived.signing_fingerprint, created.signing_fingerprint);
    assert_eq!(
        derived.key_pairs,
        Some(ProtoKeyPairs {
            signing_public_key: created_keys.signing_public_key.clone(),
            signing_secret_key: Vec::new(),
            encapsulation_public_key: created_keys.encapsulation_public_key.clone(),
            encapsulation_secret_key: Vec::new(),
        })
    );
    Ok(())
}

#[test]
fn a_phrase_that_cannot_be_read_derives_nothing_and_says_why() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let cases = [
        ("abandon".to_owned(), SeedPhraseStatus::WrongWordCount),
        ("tearleads ".repeat(24), SeedPhraseStatus::UnknownWord),
        ("abandon ".repeat(24), SeedPhraseStatus::InvalidChecksum),
    ];
    for (seed_phrase, status) in cases {
        let derived: DeriveIdentityResponse = call(
            &mut harness,
            "DeriveIdentity",
            &DeriveIdentityRequest {
                seed_phrase,
                public_only: false,
            },
        )?;
        let nothing = DeriveIdentityResponse {
            status: status.into(),
            seed_phrase: String::new(),
            key_pairs: None,
            signing_fingerprint: String::new(),
        };
        assert_eq!(derived, nothing);
    }
    Ok(())
}

#[test]
fn a_check_says_which_part_of_a_saved_identity_does_not_fit() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let saved = create(&mut harness)?;
    let other = create(&mut harness)?;
    let saved_keys = saved.key_pairs.as_ref().ok_or("no keys")?;
    let other_keys = other.key_pairs.as_ref().ok_or("no keys")?;
    let with = |change: &dyn Fn(&mut ProtoKeyPairs)| {
        let mut keys = saved_keys.clone();
        change(&mut keys);
        keys
    };
    let phrase = Some(saved.seed_phrase.clone());
    let cases = [
        (saved_keys.clone(), None, IdentityCheckStatus::Valid),
        (
            saved_keys.clone(),
            phrase.clone(),
            IdentityCheckStatus::Valid,
        ),
        (
            with(&|keys| keys.signing_secret_key.clear()),
            phrase.clone(),
            IdentityCheckStatus::SigningKeyUnusable,
        ),
        (
            with(&|keys| {
                keys.signing_secret_key
                    .clone_from(&other_keys.signing_secret_key);
            }),
            phrase.clone(),
            IdentityCheckStatus::SigningKeysDiffer,
        ),
        (
            with(&|keys| {
                keys.encapsulation_secret_key
                    .clone_from(&other_keys.encapsulation_secret_key);
            }),
            phrase,
            IdentityCheckStatus::EncapsulationKeysDiffer,
        ),
        (
            saved_keys.clone(),
            Some("abandon".to_owned()),
            IdentityCheckStatus::SeedPhraseInvalid,
        ),
        (
            saved_keys.clone(),
            Some(other.seed_phrase.clone()),
            IdentityCheckStatus::SeedPhraseDiffers,
        ),
    ];
    for (keys, seed_phrase, status) in cases {
        let request = CheckIdentityRequest {
            key_pairs: Some(keys),
            seed_phrase: seed_phrase.clone(),
        };
        let checked: CheckIdentityResponse = call(&mut harness, "CheckIdentity", &request)?;
        assert_eq!(checked.status, i32::from(status), "{status:?}");
        assert_eq!(checked.signing_fingerprint, saved.signing_fingerprint);
        let kept = (status == IdentityCheckStatus::Valid)
            .then_some(seed_phrase)
            .flatten();
        assert_eq!(checked.seed_phrase, kept, "{status:?}");
    }
    Ok(())
}

#[test]
fn a_check_without_keys_is_no_valid_request() -> TestResult {
    let mut harness = ProtoHarness::open()?;
    let checked: Result<CheckIdentityResponse, _> = call(
        &mut harness,
        "CheckIdentity",
        &CheckIdentityRequest::default(),
    );
    let message = checked
        .err()
        .ok_or("a check without keys passed")?
        .to_string();
    assert!(message.contains("keyPairs"), "{message}");
    Ok(())
}
