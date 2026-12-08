//! One page of a principal's history: the next states of its chain, checked
//! against the state before them and against what the verifier retains.

use super::super::policy::{
    ExternalAuthority, PolicyChainEntry, PolicyChainEntryInput, PolicyChainPrincipal,
    PolicyChainWalk, PolicySignerKeys, as_verifier_refusal, normalize_policy_chain_entry,
    require_policy_chain_signatures,
};
use super::super::{PrincipalStateExternalAuthority, history_index_leaf};
use super::index::HistoryIndex;
use super::{MalformedHistory, RetainedCheckpoint, RetainedHead};
use crate::keying::{
    JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations, refuse,
};
use crate::transparency::Digest;

/// What a history verifier gives for one run of a page: what it holds, and
/// the run's entries.
#[derive(Debug, Clone)]
pub struct HistoryPageInput<'t, 'k> {
    /// The principal the verifier is of: `principalType` and `principalId`.
    pub principal: PolicyChainPrincipal<'t>,
    /// The entry accepted last, or `None` before the first.
    pub previous: Option<JsValue<'t>>,
    /// The head the last entry that cited an external authority cited.
    pub latest_authority: Option<JsValue<'t>>,
    /// The run's entries, oldest first, or `None` for a page whose entries
    /// are no array.
    pub entries: Option<&'k [JsValue<'t>]>,
    /// The signers: an array of `{ userId, signingKeyFingerprint }`.
    pub signers: JsValue<'t>,
    /// Each signer's public key, at its signer's place.
    pub signer_public_keys: &'k [Vec<u8>],
    /// Detached signer-keys handle from `StepPrincipalPolicy`, mutually
    /// exclusive with `signer_public_keys`.
    pub detached_signer_keys: Option<JsValue<'t>>,
    /// `externalAuthority`.
    pub external_authority: JsValue<'t>,
    /// The heads the verifier retains, as it normalized them: an array, or
    /// `undefined` for none.
    pub references: JsValue<'t>,
    /// The verifier's local checkpoint.
    pub checkpoint: Option<JsValue<'t>>,
    /// The history index before the run, for a verifier that keeps one.
    pub index: Option<HistoryIndex>,
    /// Whether another run of the page follows.
    pub more: bool,
}

/// What the walk of a run found.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryPageWalk {
    /// For each entry, where its members and its grants stood as they were
    /// given, in canonical order.
    pub orders: Vec<(Vec<usize>, Vec<usize>)>,
    /// The place of the last entry that cites an external authority.
    pub latest_authority_entry: Option<usize>,
    /// `recordAcceptedSigners`: for each entry, the identity bundle the
    /// entry before it committed for its signer, or else its own projection
    /// does, and `None` for a signer in neither.
    pub signer_bundles: Vec<Option<String>>,
}

/// A run every check accepted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryPageAccepted {
    /// What the walk found.
    pub walk: HistoryPageWalk,
    /// The history index with the run's entries appended, if the verifier
    /// keeps one.
    pub index: Option<HistoryIndex>,
    /// The index's root, for a page's last run.
    pub index_root: Option<Digest>,
}

/// Where in the TypeScript's order a page was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryPageStage {
    /// An entry, a link, the signer keys, or the external authority: before
    /// anything of a signature is read.
    Structure,
    /// A state whose signature cannot be checked: before any signature's
    /// mathematics, and behind every entry of the page.
    Unsigned,
    /// Behind the page's signatures.
    AfterSignatures,
}

/// A page refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryPageRefusal {
    /// The refusal.
    pub refusal: KeyingRefusal,
    /// Where it was reached.
    pub stage: HistoryPageStage,
    /// What the walk found, for a run whose entries all link.
    pub walk: Option<HistoryPageWalk>,
}

/// Why a run was not accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HistoryPageFailure {
    /// The verifier's own evidence is not what a verifier holds.
    Malformed(MalformedHistory),
    /// The page is refused.
    Refused(Box<HistoryPageRefusal>),
}

impl From<MalformedHistory> for HistoryPageFailure {
    fn from(malformed: MalformedHistory) -> Self {
        Self::Malformed(malformed)
    }
}

fn structure(refusal: KeyingRefusal) -> HistoryPageFailure {
    HistoryPageFailure::Refused(Box::new(HistoryPageRefusal {
        refusal: as_verifier_refusal(refusal),
        stage: HistoryPageStage::Structure,
        walk: None,
    }))
}

/// What the verifier holds, read: malformed if it is not what one holds.
struct Held<'t> {
    previous: Option<PolicyChainEntry<'t>>,
    latest_authority: Option<PrincipalStateExternalAuthority<'t>>,
    references: Vec<RetainedHead<'t>>,
    checkpoint: Option<RetainedCheckpoint<'t>>,
}

impl<'t> Held<'t> {
    fn read(input: &HistoryPageInput<'t, '_>) -> Result<Self, MalformedHistory> {
        let previous = input
            .previous
            .map(|previous| {
                PolicyChainEntryInput::of(previous)
                    .and_then(normalize_policy_chain_entry)
                    .map_err(|_| MalformedHistory("previous must be an accepted entry"))
            })
            .transpose()?;
        let latest_authority = input
            .latest_authority
            .map(|head| {
                PrincipalStateExternalAuthority::read(head)
                    .ok_or(MalformedHistory("latestAuthority must be a head"))
            })
            .transpose()?;
        let references = if input.references.is_undefined() {
            Vec::new()
        } else {
            input
                .references
                .as_array()
                .ok_or(MalformedHistory("references must be an array"))?
                .iter()
                .map(|reference| {
                    RetainedHead::read(reference)
                        .ok_or(MalformedHistory("a reference must be a head"))
                })
                .collect::<Result<_, _>>()?
        };
        let checkpoint = input
            .checkpoint
            .map(|checkpoint| {
                RetainedCheckpoint::read(checkpoint)
                    .ok_or(MalformedHistory("checkpoint must be a checkpoint"))
            })
            .transpose()?;
        Ok(Self {
            previous,
            latest_authority,
            references,
            checkpoint,
        })
    }
}

/// The run's entries, each admitted behind the one before it.
struct Walked<'t> {
    chain: Vec<PolicyChainEntry<'t>>,
    states: Vec<JsValue<'t>>,
    walk: HistoryPageWalk,
}

fn walk_run<'t>(
    input: &HistoryPageInput<'t, '_>,
    held: &Held<'t>,
    authority: &ExternalAuthority<'t>,
) -> KeyingResult<Walked<'t>> {
    let Some(entries) = input.entries else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal history page entries must be an array",
        );
    };
    let next_version = held
        .previous
        .as_ref()
        .map_or(1.0, |previous| previous.state.version + 1.0);
    let mut walk = PolicyChainWalk::resume(
        input.principal,
        authority,
        held.latest_authority,
        next_version,
    );
    let mut walked = Walked {
        chain: Vec::with_capacity(entries.len()),
        states: Vec::with_capacity(entries.len()),
        walk: HistoryPageWalk::default(),
    };
    for (place, given) in entries.iter().enumerate() {
        let given = PolicyChainEntryInput::of(*given)?;
        let entry = normalize_policy_chain_entry(given)?;
        let before = walked.chain.last().or(held.previous.as_ref());
        walk.admit(&entry, before)?;
        let differs = held
            .references
            .iter()
            .any(|reference| reference.is_at(&entry) && !reference.is(&entry));
        if differs {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "principal history reference mismatch",
            );
        }
        if entry.state.external_authority.is_some() {
            walked.walk.latest_authority_entry = Some(place);
        }
        let signer = entry.state.signer_user_id;
        let committed = match before {
            Some(before) => match before.bundle_for(signer)? {
                Some(fp) => Some(fp),
                None => entry.bundle_for(signer)?,
            },
            None => entry.bundle_for(signer)?,
        };
        walked
            .walk
            .signer_bundles
            .push(committed.map(str::to_owned));
        walked.walk.orders.push((
            entry.projection_order().to_vec(),
            entry.grant_order().to_vec(),
        ));
        walked.states.push(given.state);
        walked.chain.push(entry);
    }
    Ok(walked)
}

/// `assertPageCheckpoint`: a state at the checkpoint's version is the
/// checkpoint's.
fn check_checkpoint(chain: &[PolicyChainEntry<'_>], held: &Held<'_>) -> KeyingResult<()> {
    let Some(checkpoint) = &held.checkpoint else {
        return Ok(());
    };
    if chain.iter().any(|entry| checkpoint.conflicts_with(entry)) {
        return refuse(
            KeyingVerificationCode::Equivocation,
            "principal history conflicts with the local checkpoint",
        );
    }
    Ok(())
}

/// The history index with the run's states appended, and its root for a
/// page's last run.
fn append_index<'t>(
    input: &HistoryPageInput<'t, '_>,
    states: &[JsValue<'t>],
) -> KeyingResult<(Option<HistoryIndex>, Option<Digest>)> {
    let Some(mut index) = input.index.clone() else {
        return Ok((None, None));
    };
    for state in states {
        index.append(history_index_leaf(*state)?);
    }
    let root = if input.more { None } else { index.root() };
    Ok((Some(index), root))
}

/// `verifyPrincipalHistoryPage` for one run of a page, and what the
/// verifier's `append` derives from an accepted one.
///
/// No signature is checked here. Each is recorded in `obligations`, and an
/// accepted run stands only if every one holds.
///
/// # Errors
///
/// [`HistoryPageFailure::Malformed`] for evidence of the verifier's own that
/// is not what one holds. Otherwise the page's refusal, in the TypeScript's
/// order, with the stage it was reached at: the signer keys, the external
/// authority, and each entry with its link and the references at its
/// version ([`HistoryPageStage::Structure`]); a state whose signature
/// cannot be checked ([`HistoryPageStage::Unsigned`], with nothing recorded
/// in `obligations`); and the local checkpoint
/// ([`HistoryPageStage::AfterSignatures`]). An error that is no
/// `KeyingVerificationError` is `invalid_shape` with its message, as
/// `runVerifier` makes it.
pub fn verify_history_page(
    input: &HistoryPageInput<'_, '_>,
    obligations: &mut Obligations,
) -> Result<HistoryPageAccepted, HistoryPageFailure> {
    let held = Held::read(input)?;
    let keys = PolicySignerKeys::read_or_detached(
        input.signers,
        input.signer_public_keys,
        input.detached_signer_keys,
    )
    .map_err(structure)?;
    let authority = ExternalAuthority::read(input.external_authority).map_err(structure)?;
    let Walked {
        chain,
        states,
        walk,
    } = walk_run(input, &held, &authority).map_err(structure)?;
    if chain.is_empty() {
        return Err(MalformedHistory("a run of a page holds an entry").into());
    }
    let refused = |refusal, stage, walk| {
        HistoryPageFailure::Refused(Box::new(HistoryPageRefusal {
            refusal: as_verifier_refusal(refusal),
            stage,
            walk: Some(walk),
        }))
    };
    if let Err(refusal) = require_policy_chain_signatures(&chain, &keys, obligations) {
        return Err(refused(refusal, HistoryPageStage::Unsigned, walk));
    }
    if let Err(refusal) = check_checkpoint(&chain, &held) {
        return Err(refused(refusal, HistoryPageStage::AfterSignatures, walk));
    }
    match append_index(input, &states) {
        Ok((index, index_root)) => Ok(HistoryPageAccepted {
            walk,
            index,
            index_root,
        }),
        Err(refusal) => Err(refused(refusal, HistoryPageStage::AfterSignatures, walk)),
    }
}
