//! The history index walk, the current-policy verifiers, and a bundle held
//! to a history, each held to what its TypeScript answered before the core
//! replaced it. A vector is replayed as `@tearleads/crypto` drives the
//! port: what a verifier there holds is carried here as it carries it.

use super::super::super::policy::{
    CurrentMutation, ExpectedCurrent, PolicyChainEntryInput, PolicyChainPrincipal,
    PolicyCurrentArtifacts, PolicyCurrentInput, verify_policy_current,
};
use super::super::*;
use super::vector_tests::{Verifier, append_pages, discharge, hex, public_keys, state_of};
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{
    Draft, JsRecord, JsValue, KeyingResult, KeyingVerificationCode, Obligations, refuse,
};

fn ordered<'t>(items: JsValue<'t>, order: &[usize]) -> Draft<'t> {
    let items: Vec<JsValue<'t>> = items.as_array().unwrap().iter().collect();
    Draft::Array(order.iter().map(|place| items[*place].into()).collect())
}

/// An entry as a vector records one: its hash, and its projection and
/// grants in the order the port answers they stand.
fn recorded_entry<'t>(
    entry: PolicyChainEntryInput<'t>,
    order: &(Vec<usize>, Vec<usize>),
) -> Draft<'t> {
    Draft::object([
        (
            "stateHash",
            entry.state.as_record().unwrap().get("stateHash").into(),
        ),
        ("projection", ordered(entry.projection, &order.0)),
        ("grants", ordered(entry.grants, &order.1)),
    ])
}

/// The entry a bundle's or a current policy's artifacts hold.
fn current_entry(current: JsRecord<'_>) -> PolicyChainEntryInput<'_> {
    PolicyChainEntryInput {
        state: current.get("currentState"),
        projection: current.get("currentProjection"),
        grants: current.get("currentGrants"),
        detached_projection: None,
        detached_grants: None,
    }
}

fn artifacts(current: JsRecord<'_>) -> PolicyCurrentArtifacts<'_, '_> {
    let payload = current.get("currentPayload").as_record();
    PolicyCurrentArtifacts {
        payload_ciphertext: payload
            .and_then(|payload| payload.get("ciphertext").well_formed_str())
            .map(str::as_bytes),
        payload_ciphertext_hash: None,
        member_envelopes: current.get("currentMemberEnvelopes"),
    }
}

/// A verified current policy as a vector records it.
fn recorded_current<'t>(
    entry: PolicyChainEntryInput<'t>,
    order: &(Vec<usize>, Vec<usize>),
    retained: Vec<Draft<'t>>,
) -> Draft<'t> {
    let state = entry.state.as_record().unwrap();
    let field = |name| Draft::from(state.get(name));
    Draft::object([
        ("stateHash", field("stateHash")),
        ("version", field("version")),
        ("keyEpoch", field("keyEpoch")),
        (
            "checkpoint",
            Draft::object([
                ("principalType", field("principalType")),
                ("principalId", field("principalId")),
                ("version", field("version")),
                ("stateHash", field("stateHash")),
            ]),
        ),
        ("projection", ordered(entry.projection, &order.0)),
        ("grants", ordered(entry.grants, &order.1)),
        ("retained", Draft::Array(retained)),
    ])
}

/// The history a verifier issues for a vector's pages: the verifier, and
/// its last entry as the history's current one.
struct History<'t> {
    verifier: Verifier<'t>,
    last: PolicyChainEntryInput<'t>,
}

fn history_of(args: Arguments<'_>) -> History<'_> {
    let mut asked = Vec::new();
    let (verifier, _) = append_pages(args, usize::MAX, true, &mut asked).unwrap();
    let last = PolicyChainEntryInput::of(verifier.previous.unwrap()).unwrap();
    History { verifier, last }
}

impl<'t> History<'t> {
    fn expected(&self) -> ExpectedCurrent<'t> {
        ExpectedCurrent {
            head: self.last.state,
            signature: self.last.state.as_record().unwrap().get("signature"),
        }
    }

    /// `verifyPrincipalPolicyCurrent` of `current` against the history.
    fn current(&self, current: JsRecord<'t>) -> KeyingResult<(Vec<usize>, Vec<usize>)> {
        let input = PolicyCurrentInput {
            entry: current_entry(current),
            expected: Some(self.expected()),
            mutation: None,
            artifacts: artifacts(current),
        };
        let entry = verify_policy_current(&input).unwrap()?;
        Ok((entry.projection_order, entry.grant_order))
    }
}

fn verify_current(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let history = history_of(args);
    let current = args.record("current");
    let order = history.current(current)?;
    let entry = current_entry(current);
    Ok(recorded_current(
        entry,
        &order,
        vec![recorded_entry(entry, &order)],
    ))
}

/// `verifyPrincipalPolicyCurrentSuccessor`: the successor as a page of one
/// entry behind the current state, then its artifacts behind its signature.
fn verify_successor(args: Arguments<'_>, signatures_verify: bool) -> KeyingResult<Draft<'_>> {
    let history = history_of(args);
    let previous_order = history.current(args.record("current"))?;
    let successor = args.record("successor");
    let entry = current_entry(successor);
    let keys = public_keys(args.value("signerPublicKeys"));
    let state = state_of(history.verifier.previous.unwrap());
    let page = [args.value("successorEntry")];
    let input = HistoryPageInput {
        principal: PolicyChainPrincipal {
            principal_type: state.get("principalType").well_formed_str(),
            principal_id: state.get("principalId").well_formed_str(),
        },
        previous: history.verifier.previous,
        latest_authority: history.verifier.latest_authority,
        entries: Some(&page),
        signers: args.value("signerPublicKeys"),
        signer_public_keys: &keys,
        external_authority: args.value("externalAuthority"),
        references: args.value("noReferences"),
        checkpoint: None,
        index: None,
        more: false,
    };
    let mut obligations = Obligations::new();
    let order = match verify_history_page(&input, &mut obligations) {
        Ok(accepted) => accepted.walk.orders.into_iter().next().unwrap(),
        Err(HistoryPageFailure::Refused(refused)) => return Err(refused.refusal),
        Err(HistoryPageFailure::Malformed(what)) => panic!("{what:?}"),
    };
    let mut asked = Vec::new();
    discharge(obligations.as_slice(), signatures_verify, &mut asked)?;
    let input = PolicyCurrentInput {
        entry,
        expected: None,
        mutation: None,
        artifacts: artifacts(successor),
    };
    verify_policy_current(&input).unwrap()?;
    let retained = vec![
        recorded_entry(history.last, &previous_order),
        recorded_entry(entry, &order),
    ];
    let Draft::Object(mut fields) = recorded_current(entry, &order, retained) else {
        panic!("a recorded policy is an object");
    };
    fields.push(("asked".into(), Draft::Array(asked)));
    Ok(Draft::Object(fields))
}

fn verify_mutation(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let history = history_of(args);
    let current = args.record("current");
    let order = history.current(current)?;
    let artifacts_given = args.record("artifacts");
    let input = PolicyCurrentInput {
        entry: current_entry(artifacts_given),
        expected: Some(history.expected()),
        mutation: Some(CurrentMutation {
            signer_user_id: args.value("signerUserId"),
            external_authority: args.value("externalAuthority"),
            latest_authority: history.verifier.latest_authority,
        }),
        artifacts: artifacts(artifacts_given),
    };
    verify_policy_current(&input).unwrap()?;
    // A mutation answers the policy it was given.
    let entry = current_entry(current);
    Ok(recorded_current(
        entry,
        &order,
        vec![recorded_entry(entry, &order)],
    ))
}

fn verify_bundle(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let mut history = history_of(args);
    let bundle = args.record("bundle");
    let state = history.last.state.as_record().unwrap();
    let version = state.get("version").as_number().unwrap();
    // The adapter holds the bundle to the history's length before it
    // crosses any of it.
    let previous: Option<Vec<JsValue<'_>>> = bundle
        .get("previousStates")
        .as_array()
        .map(|entries| entries.iter().collect());
    let Some(mut entries) = previous.filter(|entries| {
        u32::try_from(entries.len())
            .is_ok_and(|held| (f64::from(held) + 1.0).total_cmp(&version).is_eq())
    }) else {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "principal bundle history is incomplete",
        );
    };
    let current_order = history.current(bundle)?;
    entries.push(args.value("currentEntry"));
    let input = BundleHistoryInput {
        principal: PolicyChainPrincipal {
            principal_type: state.get("principalType").well_formed_str(),
            principal_id: state.get("principalId").well_formed_str(),
        },
        first_version: 1.0,
        entries: &entries,
        index: HistoryIndex::default(),
        expected_root: history.verifier.index.root(),
    };
    let (orders, _) = verify_bundle_history(&input)?;
    let entry = current_entry(bundle);
    let Draft::Object(mut fields) = recorded_current(entry, &current_order, Vec::new()) else {
        panic!("a recorded policy is an object");
    };
    fields.retain(|(key, _)| key != "retained" && key != "keyEpoch");
    fields.push((
        "history".into(),
        Draft::Array(
            entries
                .iter()
                .zip(&orders)
                .map(|(entry, order)| {
                    recorded_entry(PolicyChainEntryInput::of(*entry).unwrap(), order)
                })
                .collect(),
        ),
    ));
    Ok(Draft::Object(fields))
}

#[test]
fn current_policies_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/principal/policy_current.jsonl"),
        |operation, args| match operation {
            "verifyPrincipalPolicyCurrent" => verify_current(args),
            "verifyPrincipalPolicyCurrentSuccessor" => verify_successor(args, true),
            "verifyPrincipalPolicyCurrentSuccessor.signatureRefused" => {
                verify_successor(args, false)
            }
            "verifyPrincipalPolicyCurrentMutation" => verify_mutation(args),
            "verifyPrincipalPolicyBundleAgainstHistory" => verify_bundle(args),
            other => panic!("no operation {other}"),
        },
    );
    assert!(ran > 50, "{ran} vectors ran");
}

/// `resolvePrincipalHistoryIndexProof` as its adapter walks a store: the
/// way down first, then a node a level, each by the hash the node above
/// names, until the store holds none or a node names no child.
fn resolve_proof(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let step = |nodes: Option<&[JsValue<'_>]>| {
        resolve_history_index_proof(&IndexProofInput {
            root_hash: args.value("rootHash"),
            tree_size: args.value("treeSize"),
            version: args.value("version"),
            nodes,
        })
        .unwrap()
    };
    let store: Vec<(JsValue<'_>, JsValue<'_>)> = args
        .value("store")
        .as_array()
        .unwrap()
        .iter()
        .map(|held| {
            let mut pair = held.as_array().unwrap().iter();
            (pair.next().unwrap(), pair.next().unwrap())
        })
        .collect();
    let mut asked: Vec<&str> = Vec::new();
    let mut nodes = Vec::new();
    let answer = match step(None)? {
        IndexProofStep::Path(path) => {
            let mut hash = args.value("rootHash").well_formed_str();
            for goes_right in path {
                let Some(wanted) = hash else { break };
                asked.push(wanted);
                let node = store
                    .iter()
                    .find(|(key, _)| key.well_formed_str() == Some(wanted))
                    .map_or(args.value("nothing"), |(_, node)| *node);
                nodes.push(node);
                let child = if goes_right { "rightHash" } else { "leftHash" };
                hash = node
                    .as_record()
                    .and_then(|node| node.get(child).well_formed_str());
            }
            step(Some(&nodes))?
        }
        proof @ IndexProofStep::Proof { .. } => proof,
    };
    let IndexProofStep::Proof { leaf, audit_path } = answer else {
        panic!("a walk with its nodes answers a proof");
    };
    let version = args.value("version").as_number().unwrap();
    Ok(Draft::object([
        ("leafHash", hex(&leaf)),
        (
            "proof",
            Draft::object([
                ("version", 1_u32.into()),
                ("treeSize", args.value("treeSize").into()),
                ("leafIndex", (version - 1.0).into()),
                (
                    "auditPath",
                    Draft::Array(audit_path.iter().map(hex).collect()),
                ),
            ]),
        ),
        (
            "asked",
            Draft::Array(asked.into_iter().map(Into::into).collect()),
        ),
    ]))
}

#[test]
fn the_history_index_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/principal/history_index.jsonl"),
        |operation, args| match operation {
            "resolvePrincipalHistoryIndexProof" => resolve_proof(args),
            "principalHistoryIndexRoot" => {
                let mut index = HistoryIndex::resume(args.value("frontier")).unwrap();
                Ok(Draft::object([(
                    "rootHash",
                    index.root().as_ref().map(hex).into(),
                )]))
            }
            other => panic!("no operation {other}"),
        },
    );
    assert!(ran > 55, "{ran} vectors ran");
}
