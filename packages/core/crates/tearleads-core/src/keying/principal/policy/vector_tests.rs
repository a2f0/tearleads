//! The principal policy port, held to what its TypeScript answered before
//! the core replaced it.

use super::super::*;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::limits::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES};
use crate::keying::principal::{PrincipalContainerGrant, PrincipalProjectionMember};
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsValue, KeyingResult, Obligations, refuse_error};

fn member<'t>(member: &PrincipalProjectionMember<'t>) -> Draft<'t> {
    Draft::object([
        ("userId", member.user_id.into()),
        ("role", member.role.into()),
        (
            "identityBundleFingerprint",
            member.identity_bundle_fingerprint.into(),
        ),
    ])
}

fn grant<'t>(grant: &PrincipalContainerGrant<'t>) -> Draft<'t> {
    Draft::object([
        ("containerId", grant.container_id.into()),
        ("accessLevel", grant.access_level.into()),
    ])
}

fn projection<'t>(entry: &PolicyChainEntry<'t>) -> Draft<'t> {
    let EntryProjection::Inline { members, .. } = &entry.projection else {
        panic!("expected inline projection");
    };
    Draft::Array(members.iter().map(member).collect())
}

fn grants<'t>(entry: &PolicyChainEntry<'t>) -> Draft<'t> {
    let EntryGrants::Inline { grants, .. } = &entry.grants else {
        panic!("expected inline grants");
    };
    Draft::Array(grants.iter().map(grant).collect())
}

/// Stands in for the signature mathematics, as the vector test's stand-in
/// does: a signature or key of the wrong length is refused unasked, and
/// every other signature verifies or does not as `signatures_verify` says.
fn discharge<'t>(obligations: &Obligations, signatures_verify: bool) -> KeyingResult<Draft<'t>> {
    let obligations = obligations.as_slice();
    let asked: Vec<Draft<'t>> = obligations
        .iter()
        .filter(|obligation| {
            obligation.signature.len() == ML_DSA87_SIGNATURE_BYTES
                && obligation.public_key.len() == ML_DSA87_PUBLIC_KEY_BYTES
        })
        .map(|obligation| {
            Draft::object([
                (
                    "messageHash",
                    encode_lower_hex(&sha256_bytes(&obligation.message)).into(),
                ),
                (
                    "signatureBytes",
                    u32::try_from(obligation.signature.len()).unwrap().into(),
                ),
                (
                    "publicKeyBytes",
                    u32::try_from(obligation.public_key.len()).unwrap().into(),
                ),
            ])
        })
        .collect();
    if !signatures_verify || asked.len() != obligations.len() {
        return Err(obligations.first().unwrap().failure.clone());
    }
    Ok(Draft::Array(asked))
}

/// The keys a vector spells as a length and the byte it is filled with.
pub(super) fn public_keys(signers: JsValue<'_>) -> Vec<Vec<u8>> {
    signers
        .as_array()
        .unwrap()
        .iter()
        .map(|signer| {
            let signer = signer.as_record().unwrap();
            let number = |field| format!("{}", signer.get(field).as_number().unwrap());
            vec![
                number("publicKeyFill").parse().unwrap();
                number("publicKeyBytes").parse().unwrap()
            ]
        })
        .collect()
}

/// What a vector's arguments give the verifier: `get` reads an argument,
/// and `policy` names the bundle or snapshot among them.
pub(super) fn chain_input<'t: 'k, 'k>(
    get: impl Fn(&str) -> JsValue<'t>,
    policy: &str,
    keys: &'k [Vec<u8>],
) -> PolicyChainInput<'t, 'k> {
    let policy = get(policy).as_record().unwrap();
    let payload = policy.get("currentPayload").as_record().map(|payload| {
        payload
            .get("ciphertext")
            .well_formed_str()
            .unwrap()
            .as_bytes()
    });
    PolicyChainInput {
        previous_states: policy.get("previousStates"),
        current: PolicyChainEntryInput::inline(
            policy.get("currentState"),
            policy.get("currentProjection"),
            policy.get("currentGrants"),
        ),
        signers: get("signerPublicKeys"),
        signer_public_keys: keys,
        detached_signer_keys: None,
        external_authority: get("externalAuthority"),
        expected_reference: get("expectedReference"),
        local_checkpoint: get("localCheckpoint"),
        current_artifacts: payload.map(|payload| PolicyCurrentArtifacts {
            payload_ciphertext: Some(payload),
            detached_payload_hash: None,
            member_envelopes: policy.get("currentMemberEnvelopes"),
        }),
    }
}

fn verify<'t>(
    args: Arguments<'t>,
    policy: &str,
    signatures_verify: bool,
) -> KeyingResult<Draft<'t>> {
    let keys = public_keys(args.value("signerPublicKeys"));
    let input = chain_input(|name| args.value(name), policy, &keys);
    let mut obligations = Obligations::new();
    let outcome = verify_principal_policy(&input, &mut obligations);
    let asked = if obligations.as_slice().is_empty() {
        Draft::Array(Vec::new())
    } else {
        discharge(&obligations, signatures_verify)?
    };
    let chain = outcome?.entries;
    let current = chain.last().unwrap();
    let state = &current.state;
    Ok(Draft::object([
        ("principalType", state.principal_type.into()),
        ("principalId", state.principal_id.into()),
        ("version", state.version.into()),
        ("keyEpoch", state.key_epoch.into()),
        ("stateHash", current.state_hash.into()),
        (
            "checkpoint",
            Draft::object([
                ("principalType", state.principal_type.into()),
                ("principalId", state.principal_id.into()),
                ("version", state.version.into()),
                ("stateHash", current.state_hash.into()),
            ]),
        ),
        ("projection", projection(current)),
        ("grants", grants(current)),
        (
            "history",
            Draft::Array(
                chain
                    .iter()
                    .map(|entry| {
                        Draft::object([
                            ("stateHash", entry.state_hash.into()),
                            ("projection", projection(entry)),
                            ("grants", grants(entry)),
                        ])
                    })
                    .collect(),
            ),
        ),
        ("asked", asked),
    ]))
}

fn run_verifier<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "verifyPrincipalPolicySnapshot" => verify(args, "snapshot", true),
        "verifyPrincipalPolicySnapshot.signatureRefused" => verify(args, "snapshot", false),
        "verifyPrincipalPolicyBundle" => verify(args, "bundle", true),
        "verifyPrincipalPolicyBundle.signatureRefused" => verify(args, "bundle", false),
        other => panic!("no operation {other}"),
    }
}

#[test]
fn policy_chains_are_refused_as_the_typescript_refused_them() {
    let ran = replay(
        include_str!("../../vectors/principal/policy_chain.jsonl"),
        run_verifier,
    );
    assert!(ran > 75, "{ran} vectors ran");
}

#[test]
fn policy_chain_signatures_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/principal/policy_signatures.jsonl"),
        run_verifier,
    );
    assert!(ran >= 40, "{ran} vectors ran");
}

#[test]
fn policy_bundles_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/principal/policy_bundle.jsonl"),
        run_verifier,
    );
    assert!(ran > 35, "{ran} vectors ran");
}

fn entry(value: JsValue<'_>) -> KeyingResult<PolicyChainEntry<'_>> {
    normalize_policy_chain_entry(PolicyChainEntryInput::of(value)?)
}

fn head(value: JsValue<'_>) -> PolicyHead<'_> {
    let record = value.as_record().unwrap();
    let text = |field| record.get(field).well_formed_str().unwrap();
    let number = |field| record.get(field).as_number().unwrap();
    PolicyHead {
        principal_type: text("principalType"),
        principal_id: text("principalId"),
        version: number("version"),
        key_epoch: number("keyEpoch"),
        state_hash: text("stateHash"),
        key_fingerprint: text("keyFingerprint"),
    }
}

fn checkpoint(value: JsValue<'_>) -> PolicyCheckpoint<'_> {
    let record = value.as_record().unwrap();
    PolicyCheckpoint {
        principal_type: record.get("principalType").well_formed_str().unwrap(),
        principal_id: record.get("principalId").well_formed_str().unwrap(),
        version: record.get("version").as_number().unwrap(),
        state_hash: record.get("stateHash").well_formed_str().unwrap(),
    }
}

fn entry_for_reference(args: Arguments<'_>) -> Draft<'_> {
    let policy = args.record("policy");
    let key_fingerprint = policy
        .get("state")
        .as_record()
        .unwrap()
        .get("keyFingerprint")
        .well_formed_str()
        .unwrap();
    let text = |field| policy.get(field).well_formed_str().unwrap();
    let current = PolicyHead {
        principal_type: text("principalType"),
        principal_id: text("principalId"),
        version: policy.get("version").as_number().unwrap(),
        key_epoch: policy.get("keyEpoch").as_number().unwrap(),
        state_hash: text("stateHash"),
        key_fingerprint,
    };
    // A policy with retained history is read by it, and any other by its
    // full history.
    let read = if policy.own_keys().contains(&"retainedHistory") {
        policy.get("retainedHistory")
    } else {
        policy.get("history")
    };
    let history: Vec<PolicyHead<'_>> = read
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .map(|entry| head(entry.as_record().unwrap().get("state")))
                .collect()
        })
        .unwrap_or_default();
    let found =
        principal_policy_entry_for_reference(&current, &history, &head(args.value("reference")));
    Draft::object([(
        "entry",
        match found {
            Some(ReferencedPolicyEntry::Current) => "current".into(),
            Some(ReferencedPolicyEntry::History(place)) => u32::try_from(place).unwrap().into(),
            None => Draft::null(),
        },
    )])
}

fn checked_checkpoint(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let chain: Vec<(f64, &str)> = args
        .value("chain")
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            let state = entry.as_record().unwrap().get("state").as_record().unwrap();
            (
                state.get("version").as_number().unwrap(),
                state.get("stateHash").well_formed_str().unwrap(),
            )
        })
        .collect();
    let local = args.value("localCheckpoint");
    let local = local.is_truthy().then(|| checkpoint(local));
    verify_principal_policy_checkpoint(
        chain,
        &checkpoint(args.value("currentState")),
        local.as_ref(),
    )
    .map(|()| Draft::null())
}

#[test]
fn policy_helpers_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/principal/policy_helpers.jsonl"),
        |operation, args| match operation {
            "normalizePrincipalPolicyStateChainEntry" => {
                let entry = entry(args.value("entry"))?;
                Ok(Draft::object([
                    ("stateHash", entry.state_hash.into()),
                    ("projection", projection(&entry)),
                    ("grants", grants(&entry)),
                ]))
            }
            "getPrincipalPolicyTransitionMismatch" => {
                let (Ok(previous), Ok(current)) =
                    (entry(args.value("previous")), entry(args.value("current")))
                else {
                    return refuse_error("a transition vector holds two entries");
                };
                Ok(
                    match principal_policy_transition_mismatch(&previous, &current) {
                        Some(mismatch) => Draft::object([
                            ("code", mismatch.as_str().into()),
                            ("message", mismatch.message().into()),
                        ]),
                        None => Draft::null(),
                    },
                )
            }
            "verifyPrincipalPolicyCheckpoint" => checked_checkpoint(args),
            "principalPolicyEntryForReference" => Ok(entry_for_reference(args)),
            "principalPolicyStateMatchesReference" => Ok(head(args.value("state"))
                .matches(&head(args.value("reference")))
                .into()),
            other => panic!("no operation {other}"),
        },
    );
    assert!(ran > 100, "{ran} vectors ran");
}
