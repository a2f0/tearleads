//! What already verified policy evidence is asked: whether a state is the
//! one a reference cites, which entry of a policy a reference cites, and
//! whether a chain extends a local checkpoint.
//!
//! The evidence is typed: these are the fields another verifier accepted,
//! without the signatures and keys they were accepted with.

use super::entry::PolicyChainEntry;
use super::same_number;
use crate::keying::{
    JsArray, JsString, JsType, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode,
    refuse, refuse_error,
};

/// `ReferencedPrincipalHead`: the head of a principal state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolicyHead<'e> {
    /// `group` or `organization`.
    pub principal_type: &'e str,
    /// The principal.
    pub principal_id: &'e str,
    /// The state's version.
    pub version: f64,
    /// The principal's key epoch at the state.
    pub key_epoch: f64,
    /// The state's hash.
    pub state_hash: &'e str,
    /// The fingerprint of the principal's key at the state.
    pub key_fingerprint: &'e str,
}

impl<'e> PolicyHead<'e> {
    /// The head of a chain entry.
    #[must_use]
    pub const fn of(entry: &PolicyChainEntry<'e>) -> Self {
        Self {
            principal_type: entry.state.principal_type,
            principal_id: entry.state.principal_id,
            version: entry.state.version,
            key_epoch: entry.state.key_epoch,
            state_hash: entry.state_hash,
            key_fingerprint: entry.state.key_fingerprint,
        }
    }

    /// `principalPolicyStateMatchesReference`: every field of the head is
    /// the reference's.
    #[must_use]
    pub fn matches(&self, reference: &PolicyHead<'_>) -> bool {
        self == reference
    }
}

/// Which entry of a policy a reference cites.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReferencedPolicyEntry {
    /// The policy's current state.
    Current,
    /// The entry at this place in the policy's history: its retained
    /// history if it has one, and otherwise its full history.
    History(usize),
}

/// `principalPolicyEntryForReference`: the entry of a policy that
/// `reference` cites. `current` is the head of the policy's current state
/// and `history` the heads of the history a lookup reads.
#[must_use]
pub fn principal_policy_entry_for_reference(
    current: &PolicyHead<'_>,
    history: &[PolicyHead<'_>],
    reference: &PolicyHead<'_>,
) -> Option<ReferencedPolicyEntry> {
    if current.matches(reference) {
        return Some(ReferencedPolicyEntry::Current);
    }
    history
        .iter()
        .position(|head| head.matches(reference))
        .map(ReferencedPolicyEntry::History)
}

/// `PrincipalPolicyCheckpoint`: the state of a principal a device has
/// accepted. A policy's current state is compared as one.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolicyCheckpoint<'e> {
    /// `group` or `organization`.
    pub principal_type: &'e str,
    /// The principal.
    pub principal_id: &'e str,
    /// The state's version.
    pub version: f64,
    /// The state's hash.
    pub state_hash: &'e str,
}

/// `verifyPrincipalPolicyCheckpoint`: `current`, the current state of a
/// chain, is not behind `local_checkpoint`, does not conflict with it, and
/// extends it. `chain` is the version and hash of each state of the chain.
///
/// # Errors
///
/// `object_mismatch` for a checkpoint of another principal; `rollback` for a
/// state behind it; `equivocation` for another state at its version; and
/// `stale_predecessor` for a chain that does not hold the checkpoint's
/// state.
pub fn verify_principal_policy_checkpoint<'e>(
    chain: impl IntoIterator<Item = (f64, &'e str)>,
    current: &PolicyCheckpoint<'_>,
    local_checkpoint: Option<&PolicyCheckpoint<'_>>,
) -> KeyingResult<()> {
    let Some(checkpoint) = local_checkpoint else {
        return Ok(());
    };
    if checkpoint.principal_type != current.principal_type
        || checkpoint.principal_id != current.principal_id
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "principal policy checkpoint does not match current principal",
        );
    }
    if current.version < checkpoint.version {
        return refuse(
            KeyingVerificationCode::Rollback,
            "principal policy state is older than the local checkpoint",
        );
    }
    // Two numbers are neither behind nor ahead and still not equal when one
    // is not a number: the chain is then searched, and holds no such state.
    if same_number(current.version, checkpoint.version) {
        if current.state_hash != checkpoint.state_hash {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "principal policy state conflicts with the local checkpoint",
            );
        }
        return Ok(());
    }
    let held = chain
        .into_iter()
        .find(|(version, _)| same_number(*version, checkpoint.version));
    match held {
        Some((_, state_hash)) if state_hash == checkpoint.state_hash => Ok(()),
        _ => refuse(
            KeyingVerificationCode::StalePredecessor,
            "principal policy chain does not extend the local checkpoint",
        ),
    }
}

/// JavaScript `===` over primitive artifact values.
fn js_strict_equal(left: JsValue<'_>, right: JsValue<'_>) -> bool {
    match (left.classify(), right.classify()) {
        (JsType::Undefined, JsType::Undefined) | (JsType::Null, JsType::Null) => true,
        (JsType::Bool(a), JsType::Bool(b)) => a == b,
        (JsType::Number(a), JsType::Number(b)) => same_number(a, b),
        (JsType::String(a), JsType::String(b)) => a == b,
        _ => false,
    }
}

/// Whether two JS-encoded `ReferencedPrincipalHead` records match on all six
/// fields (`principalPolicyStateMatchesReference`).
#[must_use]
pub fn policy_head_matches_value(head: JsValue<'_>, reference: JsValue<'_>) -> bool {
    let (Some(a), Some(b)) = (head.as_record(), reference.as_record()) else {
        return false;
    };
    [
        "principalType",
        "principalId",
        "version",
        "keyEpoch",
        "stateHash",
        "keyFingerprint",
    ]
    .into_iter()
    .all(|key| js_strict_equal(a.get(key), b.get(key)))
}

/// A typed `ReferencedPrincipalHead` for matching against JS-encoded policy
/// directory heads without crossing crate layers.
#[derive(Debug, Clone, Copy)]
pub struct PolicyHeadValue<'t> {
    /// `group` or `organization`.
    pub principal_type: &'t str,
    /// The principal id (preserving unpaired surrogates if any).
    pub principal_id: JsString<'t>,
    /// The state's version.
    pub version: f64,
    /// The principal's key epoch at the state.
    pub key_epoch: f64,
    /// The state's hash.
    pub state_hash: &'t str,
    /// The fingerprint of the principal's key at the state.
    pub key_fingerprint: &'t str,
}

impl PolicyHeadValue<'_> {
    fn matches_value(&self, head: JsValue<'_>) -> bool {
        let Some(record) = head.as_record() else {
            return false;
        };
        record.get("principalType").well_formed_str() == Some(self.principal_type)
            && record.get("principalId").as_string() == Some(self.principal_id)
            && record
                .get("version")
                .as_number()
                .is_some_and(|n| same_number(n, self.version))
            && record
                .get("keyEpoch")
                .as_number()
                .is_some_and(|n| same_number(n, self.key_epoch))
            && record.get("stateHash").well_formed_str() == Some(self.state_hash)
            && record.get("keyFingerprint").well_formed_str() == Some(self.key_fingerprint)
    }
}

/// Whether container/document authorization reads current or referenced-state
/// policy membership.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MembershipAt {
    /// Read membership from the matched policy's current projection.
    Current,
    /// Read membership from the matched entry's projection.
    Referenced,
}

#[derive(Debug, Clone, Copy)]
struct PolicyHistoryDirectoryEntry<'t> {
    head: JsValue<'t>,
    members: Option<JsArray<'t>>,
}

#[derive(Debug, Clone)]
struct PolicyDirectoryEntry<'t> {
    current_head: JsValue<'t>,
    current_members: Option<JsArray<'t>>,
    history: Vec<PolicyHistoryDirectoryEntry<'t>>,
}

/// Verified principal policy heads (and optionally member user-id lists)
/// passed inline into container, KEK, document, or write-header verifiers.
#[derive(Debug, Clone)]
pub struct PrincipalPolicyDirectory<'t> {
    membership_at: MembershipAt,
    policies: Vec<PolicyDirectoryEntry<'t>>,
}

fn optional_array(value: JsValue<'_>) -> KeyingResult<Option<JsArray<'_>>> {
    if value.is_undefined() || value.is_null() {
        return Ok(None);
    }
    value.as_array().map(Some).ok_or_else(|| {
        KeyingRefusal::error("principal policies evidence holds a list that is none")
    })
}

impl<'t> PrincipalPolicyDirectory<'t> {
    /// Reads stripped principal policies evidence. Accepts either:
    /// - `undefined` / `null` (no inline directory),
    /// - an array of `{ current, history? }` (reference-matching only), or
    /// - `{ membershipAt?: "current" | "referenced", policies: [...] }`.
    ///
    /// # Errors
    ///
    /// A plain error if the evidence shape is invalid.
    pub fn read(value: JsValue<'t>) -> KeyingResult<Option<Self>> {
        if value.is_undefined() || value.is_null() {
            return Ok(None);
        }
        let (membership_at, policies_list) = if let Some(list) = value.as_array() {
            (MembershipAt::Current, list)
        } else if let Some(record) = value.as_record() {
            let at = record.get("membershipAt");
            let membership_at = if at.is_undefined() || at.well_formed_str() == Some("current") {
                MembershipAt::Current
            } else if at.well_formed_str() == Some("referenced") {
                MembershipAt::Referenced
            } else {
                return refuse_error("principal policies membershipAt is invalid");
            };
            let Some(list) = record.get("policies").as_array() else {
                return refuse_error("principal policies evidence holds no policies list");
            };
            (membership_at, list)
        } else {
            return refuse_error("principal policies evidence must be an object or array");
        };

        let mut policies = Vec::with_capacity(policies_list.len());
        for policy in policies_list.iter() {
            let Some(record) = policy.as_record() else {
                return refuse_error("principal policy evidence entry must be an object");
            };
            let current_head = record.get("current");
            let current_members = optional_array(record.get("currentMembers"))?;
            let history_values = optional_array(record.get("history"))?;
            let mut history = Vec::new();
            if let Some(items) = history_values {
                history.reserve(items.len());
                for item in items.iter() {
                    if let Some(item_record) = item.as_record()
                        && !item_record.get("head").is_undefined()
                    {
                        history.push(PolicyHistoryDirectoryEntry {
                            head: item_record.get("head"),
                            members: optional_array(item_record.get("members"))?,
                        });
                    } else {
                        history.push(PolicyHistoryDirectoryEntry {
                            head: item,
                            members: None,
                        });
                    }
                }
            }
            policies.push(PolicyDirectoryEntry {
                current_head,
                current_members,
                history,
            });
        }
        Ok(Some(Self {
            membership_at,
            policies,
        }))
    }

    fn lookup_members(&self, matches: impl Fn(JsValue<'t>) -> bool) -> Option<JsArray<'t>> {
        for policy in &self.policies {
            if matches(policy.current_head) {
                return policy.current_members;
            }
            if let Some(entry) = policy.history.iter().find(|entry| matches(entry.head)) {
                return match self.membership_at {
                    MembershipAt::Current => policy.current_members,
                    MembershipAt::Referenced => entry.members,
                };
            }
        }
        None
    }

    /// Whether any policy holds a state matching `reference` (`principalPolicyMatchesReference`).
    #[must_use]
    pub fn matches_reference(&self, reference: JsValue<'_>) -> bool {
        self.policies.iter().any(|policy| {
            policy_head_matches_value(policy.current_head, reference)
                || policy
                    .history
                    .iter()
                    .any(|entry| policy_head_matches_value(entry.head, reference))
        })
    }

    /// Whether `user_id` is a member of the first policy holding `reference`
    /// (`isReferencedPrincipalMember`).
    #[must_use]
    pub fn is_referenced_member(&self, reference: JsValue<'_>, user_id: JsValue<'_>) -> bool {
        self.lookup_members(|head| policy_head_matches_value(head, reference))
            .is_some_and(|members| {
                members
                    .iter()
                    .any(|member| js_strict_equal(member, user_id))
            })
    }

    /// Whether `user_id` is a member of the first policy holding typed `reference`.
    #[must_use]
    pub fn is_referenced_head_member(
        &self,
        reference: &PolicyHeadValue<'_>,
        user_id: JsValue<'_>,
    ) -> bool {
        self.lookup_members(|head| reference.matches_value(head))
            .is_some_and(|members| {
                members
                    .iter()
                    .any(|member| js_strict_equal(member, user_id))
            })
    }
}

/// The first policy entry in a chunk that matched a cited reference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedPolicyReference {
    /// Whether any entry in the chunk matched.
    pub matched: bool,
    /// Index of the matched policy in the caller's list.
    pub policy_index: u32,
    /// `true` for the policy's current state; `false` for a history entry.
    pub is_current: bool,
    /// Index within the policy's history when `!is_current`.
    pub history_index: u32,
}

fn exact_u32(value: JsValue<'_>, label: &str) -> KeyingResult<u32> {
    let Some(number) = value.as_number() else {
        return refuse_error(format!("{label} must be a non-negative integer"));
    };
    if !number.is_finite()
        || number < 0.0
        || number > f64::from(u32::MAX)
        || !same_number(number.trunc(), number)
    {
        return refuse_error(format!("{label} must be a non-negative integer"));
    }
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "range and integrality verified immediately above"
    )]
    Ok(number as u32)
}

/// Streamed policy reference matching for oversized policy collections.
///
/// # Errors
///
/// A plain error if `references` or `entries` does not match the wire shape.
pub fn resolve_principal_policy_references(
    references: JsValue<'_>,
    entries: JsValue<'_>,
) -> KeyingResult<Vec<ResolvedPolicyReference>> {
    let Some(references) = references.as_array() else {
        return refuse_error("references must be an array");
    };
    let Some(entries) = entries.as_array() else {
        return refuse_error("entries must be an array");
    };
    let mut parsed = Vec::with_capacity(entries.len());
    for entry in entries.iter() {
        let Some(fields) = entry.as_array() else {
            return refuse_error("policy reference entry must be an array");
        };
        let mut iter = fields.iter();
        let (Some(policy_index), Some(is_current), Some(history_index), Some(head)) =
            (iter.next(), iter.next(), iter.next(), iter.next())
        else {
            return refuse_error("policy reference entry must have 4 elements");
        };
        let JsType::Bool(is_current) = is_current.classify() else {
            return refuse_error("policy reference entry isCurrent must be boolean");
        };
        parsed.push((
            exact_u32(policy_index, "policyIndex")?,
            is_current,
            exact_u32(history_index, "historyIndex")?,
            head,
        ));
    }
    Ok(references
        .iter()
        .map(|reference| {
            parsed
                .iter()
                .find(|(_, _, _, head)| policy_head_matches_value(*head, reference))
                .map_or(
                    ResolvedPolicyReference {
                        matched: false,
                        policy_index: 0,
                        is_current: false,
                        history_index: 0,
                    },
                    |&(policy_index, is_current, history_index, _)| ResolvedPolicyReference {
                        matched: true,
                        policy_index,
                        is_current,
                        history_index,
                    },
                )
        })
        .collect())
}

/// Streamed policy membership check for oversized member projections.
///
/// # Errors
///
/// A plain error if `member_user_ids` is not an array.
pub fn check_principal_policy_member(
    member_user_ids: JsValue<'_>,
    user_id: JsValue<'_>,
) -> KeyingResult<bool> {
    let Some(members) = member_user_ids.as_array() else {
        return refuse_error("member_user_ids must be an array");
    };
    Ok(members
        .iter()
        .any(|member| js_strict_equal(member, user_id)))
}
