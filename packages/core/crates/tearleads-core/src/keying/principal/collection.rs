//! The collections a principal state commits to by a root: its members, its
//! member envelopes, its projection, and its container grants.
//!
//! Each is normalized the same way. Every item is read, the items are put in
//! canonical order, and a root is the SHA-256 of the JSON text of the ordered
//! items. A collection has no size limit, so it may arrive as runs
//! ([`CollectionCarry`]): consecutive stretches of it in canonical order.

use core::cmp::Ordering;

use super::items::{Given, Normalized, PrincipalCollectionKind};
use crate::CoreError;
use crate::canonical::compare_canonical_strings;
use crate::hash::{
    SHA256_STREAM_STATE_LEN, sha256_bytes, sha256_stream_finalize, sha256_stream_update,
};
use crate::keying::{JsValue, KeyingRefusal, KeyingResult};

/// Why a run was not normalized.
#[derive(Debug)]
pub(super) enum RunError {
    /// The run's verifier refused it.
    Refused(KeyingRefusal),
    /// The run does not follow the one before it. The caller ordered the
    /// runs, so this is a malformed request and not a refusal.
    OutOfOrder,
}

impl From<KeyingRefusal> for RunError {
    fn from(refusal: KeyingRefusal) -> Self {
        Self::Refused(refusal)
    }
}

/// A run every check accepted.
#[derive(Debug)]
pub(super) struct NormalizedRun<'t> {
    /// The run's items in canonical order.
    pub(super) items: Vec<Normalized<'t>>,
    /// Where each stood in the run as it was given: `order[i]` is the
    /// position of `items[i]`.
    pub(super) order: Vec<usize>,
}

/// Normalizes one run of a collection: `items`, which follow an item keyed
/// `after` if there is one.
///
/// The TypeScript normalizers differ in when they check an item: where it
/// stands in the collection it was given in ([`PrincipalCollectionKind::read`]),
/// or where it stands in canonical order, before ([`Given::admit`]) and after
/// ([`Given::finish`]) it is compared with the item ahead of it.
pub(super) fn normalize_run<'t>(
    kind: PrincipalCollectionKind,
    items: JsValue<'t>,
    after: Option<&str>,
    refuse_duplicates: bool,
) -> Result<NormalizedRun<'t>, RunError> {
    let Some(items) = items.as_array() else {
        return Err(kind.not_a_collection().into());
    };
    let read = items
        .iter()
        .map(|item| kind.read(item))
        .collect::<KeyingResult<Vec<Given<'t>>>>()?;
    let order = canonical_order(
        read.iter()
            .enumerate()
            .map(|(index, item)| (item.key(), item.tie_break(), index))
            .collect(),
    );
    let mut read: Vec<Option<Given<'t>>> = read.into_iter().map(Some).collect();
    let mut normalized: Vec<Normalized<'t>> = Vec::with_capacity(read.len());
    for index in &order {
        let Some(item) = read.get_mut(*index).and_then(Option::take) else {
            continue;
        };
        item.admit()?;
        let ahead = normalized.last().map(Normalized::key).or(after);
        match ahead.map(|ahead| compare_canonical_strings(ahead, item.key())) {
            Some(Ordering::Equal) if refuse_duplicates => return Err(kind.duplicate().into()),
            Some(Ordering::Greater) => return Err(RunError::OutOfOrder),
            _ => {}
        }
        normalized.push(item.finish()?);
    }
    Ok(NormalizedRun {
        items: normalized,
        order,
    })
}

/// Where each item of a collection stands in canonical order: the positions
/// the items were given in, ordered by key, then by tie break, then by
/// position, so that two items alike in both stay in the order they were
/// given, as `Array.prototype.sort` leaves them.
///
/// One function orders every kind of collection, so the core holds one sort.
fn canonical_order(mut keyed: Vec<(&str, &str, usize)>) -> Vec<usize> {
    crate::canonical::sort_stable_by(&mut keyed, |left, right| {
        compare_canonical_strings(left.0, right.0)
            .then_with(|| compare_canonical_strings(left.1, right.1))
            .then_with(|| left.2.cmp(&right.2))
    });
    keyed.into_iter().map(|(_, _, index)| index).collect()
}

/// Appends the JSON text of `items`, each behind a comma unless it is
/// `first` of its collection.
pub(super) fn write_items(out: &mut String, items: &[Normalized<'_>], mut first: bool) {
    for item in items {
        if !first {
            out.push(',');
        }
        first = false;
        item.write(out);
    }
}

/// The JSON text of a normalized run: an array of its items.
pub(super) fn run_text(items: &[Normalized<'_>]) -> String {
    let mut out = String::from("[");
    write_items(&mut out, items, true);
    out.push(']');
    out
}

/// What a collection's root carries from one run to the next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollectionCarry {
    /// The SHA-256 stream over the text of the runs so far.
    pub hash_state: Vec<u8>,
    /// The key of the last item of the runs so far.
    pub last_key: String,
}

/// Where a collection's root stands after a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootStep {
    /// The collection's root: its last run has been read.
    Root([u8; 32]),
    /// What the next run continues from.
    Carry(CollectionCarry),
}

/// Reads one run of a collection into its root.
///
/// `carry` is `None` for the first run. `more` says another run follows.
///
/// # Errors
///
/// [`CoreError::InvalidArgument`] for a run that does not follow the one
/// before it, an empty run that another follows, or a carry this build did
/// not produce.
pub(super) fn root_run(
    kind: PrincipalCollectionKind,
    items: JsValue<'_>,
    carry: Option<&CollectionCarry>,
    more: bool,
) -> Result<KeyingResult<RootStep>, CoreError> {
    // A carry is what a run before this one was answered with, so it holds
    // a stream that has absorbed that run. An empty state is a new stream,
    // which would hash this run as if it were the collection's first.
    if carry.is_some_and(|carry| carry.hash_state.len() != SHA256_STREAM_STATE_LEN) {
        return Err(CoreError::InvalidArgument(
            "a principal collection's carry must hold the hash of the runs before it".to_owned(),
        ));
    }
    let after = carry.map(|carry| carry.last_key.as_str());
    let normalized = match normalize_run(kind, items, after, true) {
        Ok(run) => run.items,
        Err(RunError::Refused(refusal)) => return Ok(Err(refusal)),
        Err(RunError::OutOfOrder) => return Err(out_of_order()),
    };
    let mut text = String::new();
    if carry.is_none() {
        text.push('[');
    }
    write_items(&mut text, &normalized, carry.is_none());
    if !more {
        text.push(']');
        return Ok(Ok(RootStep::Root(match carry {
            None => sha256_bytes(text.as_bytes()),
            Some(carry) => sha256_stream_finalize(&carry.hash_state, text.as_bytes())?,
        })));
    }
    let Some(last_key) = normalized.last().map(Normalized::key) else {
        return Err(CoreError::InvalidArgument(
            "a run of a principal collection that another follows must hold an item".to_owned(),
        ));
    };
    let state = carry.map_or(&[][..], |carry| carry.hash_state.as_slice());
    Ok(Ok(RootStep::Carry(CollectionCarry {
        hash_state: sha256_stream_update(state, text.as_bytes())?.to_vec(),
        last_key: last_key.to_owned(),
    })))
}

/// The refusal of a run that does not follow the one before it.
pub(super) fn out_of_order() -> CoreError {
    CoreError::InvalidArgument(
        "a run of a principal collection must follow the run before it".to_owned(),
    )
}

/// A collection given whole, normalized as its root (`for_root`) or its
/// normalizer reads it.
pub(super) fn normalize(
    kind: PrincipalCollectionKind,
    items: JsValue<'_>,
    for_root: bool,
) -> KeyingResult<Vec<Normalized<'_>>> {
    let refuse_duplicates = for_root || kind.normalizer_refuses_duplicates();
    match normalize_run(kind, items, None, refuse_duplicates) {
        Ok(run) => Ok(run.items),
        Err(RunError::Refused(refusal)) => Err(refusal),
        // A whole collection follows nothing, so it is never out of order.
        Err(RunError::OutOfOrder) => Err(kind.duplicate()),
    }
}

/// The root of a collection given whole.
pub(super) fn root(kind: PrincipalCollectionKind, items: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    normalize(kind, items, true).map(|normalized| sha256_bytes(run_text(&normalized).as_bytes()))
}

/// A well-formed string property of an item, or `None`.
pub(super) fn item_text<'t>(item: JsValue<'t>, field: &str) -> Option<&'t str> {
    item.as_record()?.get(field).well_formed_str()
}
