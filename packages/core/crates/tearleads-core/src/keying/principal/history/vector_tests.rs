//! The history port, held to what its TypeScript answered before the core
//! replaced it. A vector is replayed as a history verifier of
//! `@tearleads/crypto` drives the port: the state a page is accepted behind
//! is carried from page to page here, as that verifier carries it.

use core::cmp::Ordering;

use super::super::*;
use crate::canonical::compare_canonical_strings;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::limits::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES};
use crate::keying::principal::policy::PolicyChainPrincipal;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{
    Draft, JsRecord, JsValue, KeyingRefusal, KeyingResult, Obligations, SignatureObligation,
};
use crate::transparency::Digest;

pub(super) fn hex<'t>(digest: &Digest) -> Draft<'t> {
    encode_lower_hex(digest).into()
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

/// Stands in for the signature mathematics, as the vector test's stand-in
/// does: a signature or key of the wrong length is refused unasked, and
/// every other signature verifies or does not as `signatures_verify` says.
pub(super) fn discharge<'t>(
    obligations: &[SignatureObligation],
    signatures_verify: bool,
    asked: &mut Vec<Draft<'t>>,
) -> KeyingResult<()> {
    let checked: Vec<Draft<'t>> = obligations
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
    if !signatures_verify || checked.len() != obligations.len() {
        return Err(obligations.first().unwrap().failure.clone());
    }
    asked.extend(checked);
    Ok(())
}

/// A signer a verifier records: its user, device, key, and bundle.
type Signer<'t> = (&'t str, &'t str, &'t str, Option<String>);

fn signer_key(signer: &Signer<'_>) -> String {
    let (user, device, key, bundle) = signer;
    format!(
        "{user}\0{device}\0{key}\0{}",
        bundle.as_deref().unwrap_or("")
    )
}

/// What a history verifier holds between pages.
#[derive(Clone, Default)]
pub(super) struct Verifier<'t> {
    pub(super) previous: Option<JsValue<'t>>,
    pub(super) previous_projection: Vec<usize>,
    pub(super) latest_authority: Option<JsValue<'t>>,
    pub(super) index: HistoryIndex,
    signers: Vec<Signer<'t>>,
}

pub(super) fn state_of(entry: JsValue<'_>) -> JsRecord<'_> {
    entry.as_record().unwrap().get("state").as_record().unwrap()
}

impl<'t> Verifier<'t> {
    /// Takes in a run the port walked: `entries` as they were given.
    fn admit(&mut self, entries: &[JsValue<'t>], walk: &HistoryPageWalk) {
        if let Some(place) = walk.latest_authority_entry {
            self.latest_authority = Some(state_of(entries[place]).get("externalAuthority"));
        }
        for (entry, bundle) in entries.iter().zip(&walk.signer_bundles) {
            let state = state_of(*entry);
            let text = |field| state.get(field).well_formed_str().unwrap();
            self.signers.push((
                text("signerUserId"),
                text("signerDeviceId"),
                text("signerUserKeyFingerprint"),
                bundle.clone(),
            ));
        }
        self.previous = entries.last().copied();
        self.previous_projection = walk.orders.last().unwrap().0.clone();
    }

    /// `captureHistorySigners`: each signer once, in canonical order.
    fn signers(&self) -> Draft<'t> {
        let mut signers = self.signers.clone();
        signers.sort_by(|left, right| {
            compare_canonical_strings(&signer_key(left), &signer_key(right))
        });
        signers.dedup_by(|left, right| {
            compare_canonical_strings(&signer_key(left), &signer_key(right)) == Ordering::Equal
        });
        Draft::Array(
            signers
                .into_iter()
                .map(|(user, device, key, bundle)| {
                    Draft::object([
                        ("userId", user.into()),
                        ("signerDeviceId", device.into()),
                        ("signingKeyFingerprint", key.into()),
                        ("identityBundleFingerprint", bundle.into()),
                    ])
                })
                .collect(),
        )
    }

    /// `getLatestAcceptedProjection`.
    fn latest(&self) -> Draft<'t> {
        let Some(previous) = self.previous else {
            return Draft::null();
        };
        let state = state_of(previous);
        let members: Vec<JsValue<'t>> = previous
            .as_record()
            .unwrap()
            .get("projection")
            .as_array()
            .unwrap()
            .iter()
            .collect();
        Draft::object([
            ("version", state.get("version").into()),
            ("stateHash", state.get("stateHash").into()),
            (
                "projection",
                Draft::Array(
                    self.previous_projection
                        .iter()
                        .map(|place| members[*place].into())
                        .collect(),
                ),
            ),
        ])
    }
}

/// What a vector's verifier was made with, and each page's own evidence.
struct Page<'t, 'k> {
    input: JsRecord<'t>,
    given: JsRecord<'t>,
    keys: &'k [Vec<u8>],
}

impl<'t> Page<'t, '_> {
    fn run<'k>(
        &'k self,
        verifier: &Verifier<'t>,
        entries: &'k [JsValue<'t>],
        more: bool,
    ) -> HistoryPageInput<'t, 'k> {
        let checkpoint = self.input.get("localCheckpoint");
        HistoryPageInput {
            principal: PolicyChainPrincipal {
                principal_type: self.input.get("principalType").well_formed_str(),
                principal_id: self.input.get("principalId").well_formed_str(),
            },
            previous: verifier.previous,
            latest_authority: verifier.latest_authority,
            entries: Some(entries),
            signers: self.given.get("signerPublicKeys"),
            signer_public_keys: self.keys,
            detached_signer_keys: None,
            external_authority: self.given.get("externalAuthority"),
            references: self.input.get("retainedReferences"),
            checkpoint: checkpoint.is_truthy().then_some(checkpoint),
            index: Some(HistoryIndex::of(verifier.index.frontier().to_vec())),
            more,
        }
    }
}

/// What `append` returned for a page.
struct Appended {
    root: Digest,
    nodes: Vec<HistoryIndexNode>,
}

/// `append` of one page, in runs of `run_length` entries: the verifier
/// behind the page, or the page's refusal. The page's later runs are walked
/// before a refusal an earlier run held back is given, and no signature is
/// checked before every run has been walked.
fn append<'t>(
    verifier: &Verifier<'t>,
    page: &Page<'t, '_>,
    run_length: usize,
    signatures_verify: bool,
    asked: &mut Vec<Draft<'t>>,
) -> KeyingResult<(Verifier<'t>, Appended)> {
    let entries: Vec<JsValue<'t>> = page
        .given
        .get("entries")
        .as_array()
        .unwrap()
        .iter()
        .collect();
    let mut next = verifier.clone();
    let mut obligations: Vec<SignatureObligation> = Vec::new();
    let mut unsigned: Option<KeyingRefusal> = None;
    let mut after_signatures: Option<KeyingRefusal> = None;
    let mut nodes: Vec<HistoryIndexNode> = Vec::new();
    let mut root = None;
    let runs: Vec<&[JsValue<'t>]> = entries.chunks(run_length).collect();
    for (place, run) in runs.iter().enumerate() {
        let more = place + 1 < runs.len();
        let mut reached = Obligations::new();
        match verify_history_page(&page.run(&next, run, more), &mut reached) {
            Ok(accepted) => {
                next.admit(run, &accepted.walk);
                let index = accepted.index.unwrap();
                for node in index.nodes() {
                    if !nodes.iter().any(|held| held.hash == node.hash) {
                        nodes.push(*node);
                    }
                }
                assert_eq!(accepted.index_root.is_some(), !more);
                root = accepted.index_root;
                next.index = index;
                obligations.extend_from_slice(reached.as_slice());
            }
            Err(HistoryPageFailure::Refused(refused)) => {
                let HistoryPageRefusal {
                    refusal,
                    stage,
                    walk,
                } = *refused;
                match stage {
                    HistoryPageStage::Structure => {
                        assert_eq!((reached.as_slice().len(), walk.is_none()), (0, true));
                        return Err(refusal);
                    }
                    HistoryPageStage::Unsigned => {
                        assert_eq!(reached.as_slice().len(), 0);
                        unsigned.get_or_insert(refusal);
                    }
                    HistoryPageStage::AfterSignatures => {
                        assert_ne!(reached.as_slice().len(), 0);
                        obligations.extend_from_slice(reached.as_slice());
                        after_signatures.get_or_insert(refusal);
                    }
                }
                next.admit(run, &walk.unwrap());
            }
            Err(HistoryPageFailure::Malformed(what)) => panic!("{what:?}"),
        }
    }
    if let Some(refusal) = unsigned {
        return Err(refusal);
    }
    discharge(&obligations, signatures_verify, asked)?;
    if let Some(refusal) = after_signatures {
        return Err(refusal);
    }
    Ok((
        next,
        Appended {
            root: root.unwrap(),
            nodes,
        },
    ))
}

/// A verifier that has accepted every page of a vector, and what each
/// `append` returned.
pub(super) fn append_pages<'t>(
    args: Arguments<'t>,
    run_length: usize,
    signatures_verify: bool,
    asked: &mut Vec<Draft<'t>>,
) -> KeyingResult<(Verifier<'t>, Vec<Draft<'t>>)> {
    let input = args.record("input");
    let mut verifier = Verifier::default();
    let mut appended = Vec::new();
    for page in args.value("pages").as_array().unwrap().iter() {
        let page = page.as_record().unwrap();
        let keys = public_keys(page.get("signerPublicKeys"));
        let page = Page {
            input,
            given: page,
            keys: &keys,
        };
        let (next, answer) = append(&verifier, &page, run_length, signatures_verify, asked)?;
        verifier = next;
        appended.push(Draft::object([
            (
                "throughVersion",
                state_of(verifier.previous.unwrap()).get("version").into(),
            ),
            ("indexRootHash", hex(&answer.root)),
            (
                "indexNodes",
                Draft::Array(
                    answer
                        .nodes
                        .iter()
                        .map(|node| {
                            Draft::object([
                                ("hash", hex(&node.hash)),
                                ("leftHash", hex(&node.left)),
                                ("rightHash", hex(&node.right)),
                            ])
                        })
                        .collect(),
                ),
            ),
        ]));
    }
    Ok((verifier, appended))
}

fn append_history(
    args: Arguments<'_>,
    run_length: usize,
    signatures_verify: bool,
) -> KeyingResult<Draft<'_>> {
    let mut asked = Vec::new();
    let (verifier, appended) = append_pages(args, run_length, signatures_verify, &mut asked)?;
    Ok(Draft::object([
        ("appended", Draft::Array(appended)),
        ("authority", verifier.latest_authority.into()),
        ("latest", verifier.latest()),
        ("signers", verifier.signers()),
        ("asked", Draft::Array(asked)),
    ]))
}

fn run_append<'t>(run_length: usize) -> impl Fn(&str, Arguments<'t>) -> KeyingResult<Draft<'t>> {
    move |operation, args| match operation {
        "appendPrincipalPolicyHistory" => append_history(args, run_length, true),
        "appendPrincipalPolicyHistory.signatureRefused" => append_history(args, run_length, false),
        other => panic!("no operation {other}"),
    }
}

const CHAIN_PAGES: &str = include_str!("../../vectors/principal/history_chain_pages.jsonl");
const PAGES: &str = include_str!("../../vectors/principal/history_pages.jsonl");

#[test]
fn chains_appended_as_pages_answer_as_the_typescript_did() {
    let ran = replay(CHAIN_PAGES, |operation, args| {
        run_append(usize::MAX)(operation, args)
    });
    assert!(ran > 170, "{ran} vectors ran");
}

#[test]
fn history_pages_answer_as_the_typescript_did() {
    let ran = replay(PAGES, |operation, args| {
        run_append(usize::MAX)(operation, args)
    });
    assert!(ran > 100, "{ran} vectors ran");
}

#[test]
fn a_page_in_runs_answers_as_the_page_does_whole() {
    for run_length in [1, 2] {
        for file in [CHAIN_PAGES, PAGES] {
            replay(file, |operation, args| {
                run_append(run_length)(operation, args)
            });
        }
    }
}

fn verify_references<'t>(args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    let mut asked = Vec::new();
    let (mut verifier, _) = append_pages(args, usize::MAX, true, &mut asked).unwrap();
    let last = verifier.previous.unwrap();
    let index_root = verifier.index.root().unwrap();
    let selection = |items: &[JsValue<'t>]| {
        verify_history_references(&HistoryReferencesInput {
            index_root,
            tree_size: state_of(last).get("version").as_number().unwrap(),
            items,
        })
        .unwrap()
    };
    let mut items: Vec<JsValue<'t>> = args
        .value("references")
        .as_array()
        .unwrap()
        .iter()
        .collect();
    let checkpoint = args.value("checkpointReference");
    if !checkpoint.is_undefined() {
        items.push(checkpoint);
    }
    let orders = selection(&items)?;
    // The entries a verified history retains: those selected and its
    // current one, each version once, in order of version.
    let mut retained: Vec<(f64, JsValue<'t>, Vec<usize>, Vec<usize>)> = Vec::new();
    let mut retain = |entry: JsValue<'t>, order: (Vec<usize>, Vec<usize>)| {
        let version = state_of(entry).get("version").as_number().unwrap();
        retained.retain(|held| held.0.total_cmp(&version) != Ordering::Equal);
        retained.push((version, entry, order.0, order.1));
    };
    for (item, order) in items.iter().zip(orders) {
        retain(item.as_record().unwrap().get("entry"), order);
    }
    let current = selection(&[])?;
    assert_eq!(current.len(), 0);
    let grants = last.as_record().unwrap().get("grants").as_array().unwrap();
    retain(
        last,
        (
            verifier.previous_projection.clone(),
            (0..grants.len()).collect(),
        ),
    );
    retained.sort_by(|left, right| left.0.total_cmp(&right.0));
    let ordered = |items: JsValue<'t>, order: &[usize]| {
        let items: Vec<JsValue<'t>> = items.as_array().unwrap().iter().collect();
        Draft::Array(order.iter().map(|place| items[*place].into()).collect())
    };
    Ok(Draft::object([
        ("indexRootHash", hex(&index_root)),
        (
            "retained",
            Draft::Array(
                retained
                    .iter()
                    .map(|(_, entry, projection, grants)| {
                        let record = entry.as_record().unwrap();
                        Draft::object([
                            ("stateHash", state_of(*entry).get("stateHash").into()),
                            ("projection", ordered(record.get("projection"), projection)),
                            ("grants", ordered(record.get("grants"), grants)),
                        ])
                    })
                    .collect(),
            ),
        ),
    ]))
}

#[test]
fn history_references_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/principal/history_references.jsonl"),
        |operation, args| {
            assert_eq!(operation, "verifyPrincipalPolicyHistoryReferences");
            verify_references(args)
        },
    );
    assert!(ran > 20, "{ran} vectors ran");
}
