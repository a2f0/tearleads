//! The user device verifiers held to the TypeScript they replace: each test
//! replays a vector file `@tearleads/crypto` recorded from it.

use super::chain::{ChainMode, ChainRun, RootIdentity};
use super::state::UserDeviceState;
use super::transition::transition_mismatch;
use super::vector_chain::{progress_draft, trusted_chain, trusted_state};
use super::vector_scene::{bytes_of, count_or_zero, settle, spell_out};
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsValue, KeyingResult, Obligations};

pub(super) fn normalized_signed(state: JsValue<'_>) -> KeyingResult<Draft<'_>> {
    let (state, signature) = UserDeviceState::normalize_signed(state)?;
    let Draft::Object(mut fields) = state.draft() else {
        unreachable!("a state is drafted as an object");
    };
    fields.push(("signature".into(), Draft::Value(signature)));
    Ok(Draft::Object(fields))
}

#[test]
fn states_normalize_and_hash_as_the_typescript_did() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/state.jsonl")),
        |operation, args| {
            let state = args.value("state");
            match operation {
                "normalizeUnsignedUserDeviceState" => {
                    Ok(UserDeviceState::normalize(state)?.draft())
                }
                "normalizeSignedUserDeviceState" => normalized_signed(state),
                "computeUserDeviceStateHash" => {
                    Ok(encode_lower_hex(&UserDeviceState::normalize(state)?.hash()?).into())
                }
                other => panic!("no operation {other}"),
            }
        },
    );
    assert!(ran > 650, "{ran} vectors ran");
}

/// The pinned identity a vector spells: its user id and root keys.
pub(super) struct Pinned<'t> {
    user_id: &'t str,
    root_signing_public_key: Vec<u8>,
    root_recovery_public_key: Vec<u8>,
}

impl<'t> Pinned<'t> {
    pub(super) fn read(args: Arguments<'t>) -> Self {
        let identity = args.record("identity");
        Self {
            user_id: identity
                .get("userId")
                .as_string()
                .expect("a user id")
                .as_str(),
            root_signing_public_key: bytes_of(identity.get("rootSigningPublicKey")),
            root_recovery_public_key: bytes_of(identity.get("rootRecoveryPublicKey")),
        }
    }

    pub(super) fn identity(&self) -> RootIdentity<'_> {
        RootIdentity::new(
            self.user_id,
            &self.root_signing_public_key,
            &self.root_recovery_public_key,
        )
    }
}

/// Reads `links` against a vector's progress and answers the progress
/// `@tearleads/crypto` answers with, once every signature reached verifies.
fn run_links<'t>(
    args: Arguments<'t>,
    links: impl IntoIterator<Item = JsValue<'t>>,
    mode: ChainMode,
) -> KeyingResult<Draft<'t>> {
    let pinned = Pinned::read(args);
    let identity = pinned.identity();
    let progress = args.value("progress");
    let retired = count_or_zero(args, "retired");
    let mut obligations = Obligations::new();
    let advance =
        ChainRun::start(&identity, trusted_chain(progress, retired), mode).and_then(|mut run| {
            links
                .into_iter()
                .try_for_each(|link| run.advance(link, &mut obligations))?;
            run.finish()
        });
    Ok(progress_draft(
        progress,
        retired,
        settle(&obligations, advance)?,
    ))
}

fn signature_checked(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let mut obligations = Obligations::new();
    let checked =
        UserDeviceState::normalize_signed(args.value("state")).and_then(|(state, signature)| {
            state.require_signature(
                signature,
                &bytes_of(args.value("signerPublicKey")),
                &mut obligations,
            )
        });
    settle(&obligations, checked)?;
    Ok(Draft::null())
}

fn chain_operation<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "getUserDeviceStateTransitionMismatch" => {
            let previous = trusted_chain(args.value("previous"), count_or_zero(args, "retired"));
            let next = trusted_state(args.value("next"));
            Ok(transition_mismatch(previous.as_ref(), &next)
                .map_or_else(Draft::null, |mismatch| mismatch.as_str().into()))
        }
        "advanceUserDeviceChain" => run_links(args, [args.value("link")], ChainMode::Link),
        "verifyUserDeviceChain" => {
            let links = args.value("links").as_array().expect("links");
            run_links(args, links.iter(), ChainMode::Chain)
        }
        "assertUserDeviceStateSignature" => signature_checked(args),
        other => panic!("no operation {other}"),
    }
}

#[test]
fn a_state_follows_a_chain_as_the_typescript_decided() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/transition.jsonl")),
        chain_operation,
    );
    assert!(ran > 80, "{ran} vectors ran");
}

#[test]
fn a_link_extends_a_chain_as_the_typescript_decided() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/advance.jsonl")),
        chain_operation,
    );
    assert!(ran > 190, "{ran} vectors ran");
}

#[test]
fn a_chain_verifies_as_the_typescript_decided() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/chain.jsonl")),
        chain_operation,
    );
    assert!(ran > 20, "{ran} vectors ran");
}
