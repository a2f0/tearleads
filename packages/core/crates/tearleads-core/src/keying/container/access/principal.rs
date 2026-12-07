//! Referenced principal heads: `referencedPrincipalHead.ts` of
//! `@tearleads/crypto`.

use core::cmp::Ordering;

use crate::keying::enums::{ManagedPrincipalKind, normalize_managed_principal_kind};
use crate::keying::reader::{
    SortKey, assert_exact_keys, normalize_sorted_unique_array, read_hash_string,
    read_positive_integer, read_string,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

const LABEL: &str = "referenced principal head";
const LIST_LABEL: &str = "access manifest referencedPrincipalHeads";

/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Which principal a head is of: what `referencedPrincipalKey` joins with a
/// colon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReferencedPrincipalKey<'t> {
    /// Whether the principal is a group or an organization.
    pub principal_type: ManagedPrincipalKind,
    /// The principal.
    pub principal_id: JsString<'t>,
}

impl ReferencedPrincipalKey<'_> {
    /// `referencedPrincipalKey`: the string heads are ordered and held unique
    /// by.
    #[must_use]
    pub fn sort_key(&self) -> SortKey {
        SortKey::from(self.principal_type.as_str())
            .then(":")
            .then(self.principal_id)
    }
}

/// The head of a principal's policy that an access manifest cites.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReferencedPrincipalHead<'t> {
    /// Whether the principal is a group or an organization.
    pub principal_type: ManagedPrincipalKind,
    /// The principal.
    pub principal_id: JsString<'t>,
    /// The version of the cited policy state: a safe integer above zero.
    pub version: f64,
    /// The principal's key epoch at that state: a safe integer above zero.
    pub key_epoch: f64,
    /// The hash of the cited state.
    pub state_hash: &'t str,
    /// The fingerprint of the principal's key at that state.
    pub key_fingerprint: &'t str,
}

impl<'t> ReferencedPrincipalHead<'t> {
    /// Which principal the head is of.
    #[must_use]
    pub const fn key(&self) -> ReferencedPrincipalKey<'t> {
        ReferencedPrincipalKey {
            principal_type: self.principal_type,
            principal_id: self.principal_id,
        }
    }

    /// The head as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("principalType", self.principal_type.as_str().into()),
            ("principalId", self.principal_id.into()),
            ("version", self.version.into()),
            ("keyEpoch", self.key_epoch.into()),
            ("stateHash", self.state_hash.into()),
            ("keyFingerprint", self.key_fingerprint.into()),
        ])
    }
}

/// `normalizeReferencedPrincipalHead`: the head `value` holds.
///
/// # Errors
///
/// The refusal of the first field that is not what a head requires, in the
/// order the TypeScript reads them.
pub fn normalize_referenced_principal_head(
    value: JsValue<'_>,
) -> KeyingResult<ReferencedPrincipalHead<'_>> {
    let record = assert_exact_keys(
        value,
        &[
            "keyEpoch",
            "keyFingerprint",
            "principalId",
            "principalType",
            "stateHash",
            "version",
        ],
        LABEL,
    )?;
    let version = read_positive_integer(record, "version", LABEL)?;
    let key_epoch = read_positive_integer(record, "keyEpoch", LABEL)?;
    if version > MAX_SAFE_INTEGER || key_epoch > MAX_SAFE_INTEGER {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "referenced principal head counters must be safe integers",
        );
    }
    Ok(ReferencedPrincipalHead {
        principal_type: normalize_managed_principal_kind(record.get("principalType"), LABEL)?,
        principal_id: read_string(record, "principalId", LABEL)?,
        version,
        key_epoch,
        state_hash: read_hash_string(record, "stateHash", LABEL)?,
        key_fingerprint: read_hash_string(record, "keyFingerprint", LABEL)?,
    })
}

/// `normalizeReferencedPrincipalHeads`: every head of `values`, in the
/// canonical order of their keys.
///
/// # Errors
///
/// The first refusal a head gets, in the order of `values`; then
/// `duplicate_entry` if two heads are of one principal.
pub fn normalize_referenced_principal_heads<'t>(
    values: impl IntoIterator<Item = JsValue<'t>>,
) -> KeyingResult<Vec<ReferencedPrincipalHead<'t>>> {
    normalize_sorted_unique_array(
        values,
        normalize_referenced_principal_head,
        |head| head.key().sort_key(),
        LIST_LABEL,
    )
}

/// [`normalize_referenced_principal_heads`] for one part of a list that is
/// too long to cross into the core whole. The caller sends the list's parts
/// in canonical order, each with the key of the head before its first as
/// `after`, so that a principal cited on both sides of a boundary is refused
/// as it is inside a part.
///
/// # Errors
///
/// As [`normalize_referenced_principal_heads`], with `duplicate_entry` also
/// when the part's first head is of the principal `after` names. A part that
/// sorts before `after` is a caller's fault, answered as a plain error.
pub fn normalize_referenced_principal_heads_after<'t>(
    values: impl IntoIterator<Item = JsValue<'t>>,
    after: Option<&ReferencedPrincipalKey<'_>>,
) -> KeyingResult<Vec<ReferencedPrincipalHead<'t>>> {
    let heads = normalize_referenced_principal_heads(values)?;
    if let (Some(after), Some(first)) = (after, heads.first()) {
        match after.sort_key().cmp(&first.key().sort_key()) {
            Ordering::Less => {}
            Ordering::Equal => {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    format!("{LIST_LABEL} contains a duplicate"),
                );
            }
            Ordering::Greater => {
                return refuse_error("referenced principal heads crossed out of order");
            }
        }
    }
    Ok(heads)
}
