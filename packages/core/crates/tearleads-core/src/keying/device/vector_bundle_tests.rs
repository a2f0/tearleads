//! The envelope, keyring, and bundle verifiers held to the TypeScript they
//! replace: each test replays a vector file `@tearleads/crypto` recorded.

use super::bundle::{assert_bundle_shape, head_artifacts, normalize_bundle};
use super::chain::{ChainMode, ChainRun};
use super::envelopes::{
    UserKeyEnvelope, normalize_user_key_envelopes, user_key_envelopes_hash,
    user_key_envelopes_matching_state,
};
use super::keyring::SealedUserKeyring;
use super::state::UserDeviceState;
use super::vector_chain::{progress_draft, trusted_chain, trusted_state};
use super::vector_scene::{settle, spell_out};
use super::vector_tests::Pinned;
use crate::canonical::parse_canonical_json;
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsValue, KeyingResult, Obligations};

/// `draft` as a value of its own, for an answer that outlives what the
/// draft borrows. A test may keep its text for good.
fn detached<'t>(draft: Draft<'_>) -> Draft<'t> {
    let text = draft
        .guard("payload")
        .expect("canonical")
        .to_canonical_string();
    let kept: &'static str = Box::leak(text.into_boxed_str());
    Draft::Json(parse_canonical_json(kept).expect("canonical"))
}

fn envelopes_draft<'t>(envelopes: &[UserKeyEnvelope]) -> Draft<'t> {
    detached(Draft::Array(
        envelopes.iter().map(UserKeyEnvelope::draft).collect(),
    ))
}

fn keyring_draft<'t>(keyring: Option<&SealedUserKeyring>) -> Draft<'t> {
    detached(keyring.map_or_else(Draft::null, SealedUserKeyring::draft))
}

/// The parts of a bundle a vector holds, each `undefined` if the bundle is
/// no object: its link, its key envelopes, and its sealed keyring.
fn bundle_parts(args: Arguments<'_>) -> [JsValue<'_>; 3] {
    let part = |key: &str| match args.value("bundle").as_record() {
        Some(bundle) => bundle.get(key),
        None => args.value("no such argument"),
    };
    [
        part("link"),
        part("keyEnvelopes"),
        part("sealedUserKeyring"),
    ]
}

fn head_of(progress: JsValue<'_>) -> UserDeviceState {
    let progress = progress.as_record().expect("progress must be an object");
    trusted_state(progress.get("head"))
}

fn verified_bundle(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let pinned = Pinned::read(args);
    let identity = pinned.identity();
    let progress = args.value("progress");
    let [link, envelopes, keyring] = bundle_parts(args);
    let mut obligations = Obligations::new();
    let verified = assert_bundle_shape(args.value("bundle")).and_then(|()| {
        let mut run = ChainRun::start(&identity, trusted_chain(progress, 0), ChainMode::Link)?;
        run.advance(link, &mut obligations)?;
        let advance = run.finish()?;
        let head = advance.head.clone().expect("a link was read");
        Ok((advance, head_artifacts(&head, envelopes, keyring)?))
    });
    let (advance, artifacts) = settle(&obligations, verified)?;
    Ok(Draft::object([
        ("progress", progress_draft(progress, 0, advance)),
        ("keyEnvelopes", envelopes_draft(&artifacts.key_envelopes)),
        (
            "sealedUserKeyring",
            keyring_draft(artifacts.sealed_user_keyring.as_ref()),
        ),
    ]))
}

fn normalized_bundle(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let [link, envelopes, keyring] = bundle_parts(args);
    let listed = link
        .as_record()
        .and_then(|link| link.get("addedDeviceKeys").as_array());
    let (link, artifacts) = normalize_bundle(args.value("bundle"), link, envelopes, keyring)?;
    let listed: Vec<JsValue<'_>> = listed.expect("a link lists its keys").iter().collect();
    let Draft::Object(mut state) = link.state.draft() else {
        unreachable!("a state is drafted as an object");
    };
    state.push(("signature".into(), Draft::Value(link.signature)));
    let added = link.added_device_keys.iter().map(|keys| {
        // What the TypeScript answers with is the entry the link listed.
        Draft::Value(listed[keys.listed_at])
    });
    Ok(Draft::object([
        (
            "link",
            Draft::object([
                ("state", Draft::Object(state)),
                ("addedDeviceKeys", Draft::Array(added.collect())),
                (
                    "userEncryptionPublicKey",
                    Draft::Value(link.user_encryption_public_key),
                ),
            ]),
        ),
        ("keyEnvelopes", envelopes_draft(&artifacts.key_envelopes)),
        (
            "sealedUserKeyring",
            keyring_draft(artifacts.sealed_user_keyring.as_ref()),
        ),
    ]))
}

fn artifact_operation<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    let value = args.value("value");
    match operation {
        "normalizeUserKeyEnvelopes" => Ok(envelopes_draft(&normalize_user_key_envelopes(value)?)),
        "computeUserKeyEnvelopesHash" => {
            let envelopes = normalize_user_key_envelopes(value)?;
            Ok(encode_lower_hex(&user_key_envelopes_hash(&envelopes)?).into())
        }
        "assertUserKeyEnvelopesMatchState" => {
            let state = trusted_state(args.value("state"));
            Ok(envelopes_draft(&user_key_envelopes_matching_state(
                &state, value,
            )?))
        }
        "normalizeSealedUserKeyring" => {
            Ok(keyring_draft(Some(&SealedUserKeyring::normalize(value)?)))
        }
        "computeSealedUserKeyringHash" => {
            Ok(encode_lower_hex(&SealedUserKeyring::normalize(value)?.hash()?).into())
        }
        "verifyUserDeviceHeadArtifacts" => {
            let artifacts = head_artifacts(
                &head_of(args.value("progress")),
                args.value("keyEnvelopes"),
                args.value("sealedUserKeyring"),
            )?;
            Ok(Draft::object([
                ("keyEnvelopes", envelopes_draft(&artifacts.key_envelopes)),
                (
                    "sealedUserKeyring",
                    keyring_draft(artifacts.sealed_user_keyring.as_ref()),
                ),
            ]))
        }
        "verifyUserDeviceStateBundle" => verified_bundle(args),
        "normalizeUserDeviceStateBundle" => normalized_bundle(args),
        other => panic!("no operation {other}"),
    }
}

#[test]
fn envelopes_and_keyrings_answer_as_the_typescript_did() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/artifacts.jsonl")),
        artifact_operation,
    );
    assert!(ran > 330, "{ran} vectors ran");
}

#[test]
fn bundles_verify_and_normalize_as_the_typescript_did() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/bundle.jsonl")),
        artifact_operation,
    );
    assert!(ran > 230, "{ran} vectors ran");
}
