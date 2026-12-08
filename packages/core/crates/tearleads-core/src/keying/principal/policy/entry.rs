//! One entry of a policy chain: a signed principal state beside the
//! projection and grants it commits to.

use super::super::collection::{RunError, normalize_run, run_text};
use super::super::items::Normalized;
use super::super::{
    PrincipalCollectionKind, PrincipalContainerGrant, PrincipalProjectionMember, PrincipalState,
    PrincipalStateMember,
};
use super::same_number;
use super::stream_store::{
    DetachedProjectionSummary, parse_handle_id, take_detached_grants, take_detached_projection,
};
use super::transition::member_of;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::{
    JsType, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode,
    PrincipalPolicyValidationCode, refuse, refuse_error, refuse_principal_policy,
};

/// A chain entry as it is given.
#[derive(Debug, Clone, Copy)]
pub struct PolicyChainEntryInput<'t> {
    /// The signed state: an unsigned state, its `stateHash`, and its
    /// `signature`.
    pub state: JsValue<'t>,
    /// The projection the state commits to.
    pub projection: JsValue<'t>,
    /// The container grants the state commits to.
    pub grants: JsValue<'t>,
    /// Detached projection summary handle from `StepPrincipalPolicy`.
    pub detached_projection: Option<JsValue<'t>>,
    /// Detached grants summary handle from `StepPrincipalPolicy`.
    pub detached_grants: Option<JsValue<'t>>,
    /// Detached projection transition diff handle from `StepPrincipalPolicy`.
    pub detached_projection_diff: Option<JsValue<'t>>,
    /// Detached grants transition diff handle from `StepPrincipalPolicy`.
    pub detached_grants_diff: Option<JsValue<'t>>,
    /// True when the unsigned state exceeded the 64 KiB principal-state bound.
    pub state_oversize: bool,
}

fn held_opt(value: JsValue<'_>) -> Option<JsValue<'_>> {
    (!value.is_undefined() && !value.is_null()).then_some(value)
}

impl<'t> PolicyChainEntryInput<'t> {
    /// Inline entry with no detached handles.
    #[must_use]
    pub const fn inline(state: JsValue<'t>, projection: JsValue<'t>, grants: JsValue<'t>) -> Self {
        Self {
            state,
            projection,
            grants,
            detached_projection: None,
            detached_grants: None,
            detached_projection_diff: None,
            detached_grants_diff: None,
            state_oversize: false,
        }
    }

    /// The `state`, `projection`, and `grants` of `entry`.
    ///
    /// # Errors
    ///
    /// A plain `Error` for an entry that is no object, where the TypeScript
    /// threw the engine's `TypeError` or read a property of a primitive.
    pub fn of(entry: JsValue<'t>) -> KeyingResult<Self> {
        let Some(record) = entry.as_record() else {
            return refuse_error("principal policy chain entry must be an object");
        };
        Ok(Self {
            state: record.get("state"),
            projection: record.get("projection"),
            grants: record.get("grants"),
            detached_projection: held_opt(record.get("detachedProjection")),
            detached_grants: held_opt(record.get("detachedGrants")),
            detached_projection_diff: held_opt(record.get("detachedProjectionDiff")),
            detached_grants_diff: held_opt(record.get("detachedGrantsDiff")),
            state_oversize: matches!(record.get("stateOversize").classify(), JsType::Bool(true)),
        })
    }
}

/// How an entry's projection crossed into core: inline or as a detached handle.
#[derive(Debug, Clone, PartialEq)]
pub enum EntryProjection<'t> {
    /// Full projection in canonical order with its original input positions.
    Inline {
        /// Members in canonical `userId` order.
        members: Vec<PrincipalProjectionMember<'t>>,
        /// Original indices in input order.
        order: Vec<usize>,
    },
    /// Streamed detached projection authenticated by `StepPrincipalPolicy`.
    Detached {
        /// Total member count.
        member_count: usize,
        /// Exact user IDs queried across every chunk of the projection stream.
        queried_users: Vec<String>,
        /// Flat triples `[user_id, "1" | "", identity_bundle_fingerprint]`.
        matched_triples: Vec<String>,
    },
}

/// How an entry's grants crossed into core: inline or as a detached handle.
#[derive(Debug, Clone, PartialEq)]
pub enum EntryGrants<'t> {
    /// Full grants in canonical order with their original input positions.
    Inline {
        /// Grants in canonical `containerId` order.
        grants: Vec<PrincipalContainerGrant<'t>>,
        /// Original indices in input order.
        order: Vec<usize>,
    },
    /// Streamed detached grants authenticated by `StepPrincipalPolicy`.
    Detached,
}

/// A chain entry every check of `normalizePrincipalPolicyStateChainEntry`
/// accepted.
#[derive(Debug, Clone, PartialEq)]
pub struct PolicyChainEntry<'t> {
    /// The state, normalized.
    pub state: PrincipalState<'t>,
    /// The bytes the state's signature covers.
    pub frame: Vec<u8>,
    /// The state's hash, as the entry gave it: lowercase hex of the SHA-256
    /// of [`frame`](Self::frame).
    pub state_hash: &'t str,
    /// The state's `signature` text, if it holds well-formed text.
    pub signature: Option<&'t str>,
    /// The entry's projection, either inline or core-authenticated detached.
    pub projection: EntryProjection<'t>,
    /// The entry's grants, either inline or core-authenticated detached.
    pub grants: EntryGrants<'t>,
    /// Optional detached projection transition diff handle (`Some(None)` if malformed).
    pub detached_projection_diff: Option<Option<u64>>,
    /// Optional detached grants transition diff handle (`Some(None)` if malformed).
    pub detached_grants_diff: Option<Option<u64>>,
}

impl PolicyChainEntry<'_> {
    fn lookup_detached<'a>(
        queried_users: &[String],
        matched_triples: &'a [String],
        user_id: &str,
    ) -> KeyingResult<Option<(bool, &'a str)>> {
        if !queried_users.iter().any(|uid| uid == user_id) {
            return refuse_error("detached projection did not query required user");
        }
        for [uid, admin_flag, fp] in matched_triples.as_chunks::<3>().0 {
            if uid == user_id {
                return Ok(Some((!admin_flag.is_empty(), fp.as_str())));
            }
        }
        Ok(None)
    }

    /// Whether `user_id` is an admin in this entry's projection.
    ///
    /// # Errors
    ///
    /// Fails closed if the projection crossed detached without querying `user_id`.
    pub fn is_admin(&self, user_id: &str) -> KeyingResult<bool> {
        match &self.projection {
            EntryProjection::Inline { members, .. } => Ok(members
                .iter()
                .any(|member| member.user_id == user_id && member.role == "admin")),
            EntryProjection::Detached {
                queried_users,
                matched_triples,
                ..
            } => Ok(
                Self::lookup_detached(queried_users, matched_triples, user_id)?
                    .is_some_and(|(is_admin, _)| is_admin),
            ),
        }
    }

    /// The identity bundle fingerprint committed for `user_id`, if present.
    ///
    /// # Errors
    ///
    /// Fails closed if the projection crossed detached without querying `user_id`.
    pub fn bundle_for(&self, user_id: &str) -> KeyingResult<Option<&str>> {
        match &self.projection {
            EntryProjection::Inline { members, .. } => {
                Ok(member_of(members, user_id).map(|member| member.identity_bundle_fingerprint))
            }
            EntryProjection::Detached {
                queried_users,
                matched_triples,
                ..
            } => Ok(
                Self::lookup_detached(queried_users, matched_triples, user_id)?.map(|(_, fp)| fp),
            ),
        }
    }

    /// Total number of projection members.
    #[must_use]
    pub const fn member_count(&self) -> usize {
        match &self.projection {
            EntryProjection::Inline { members, .. } => members.len(),
            EntryProjection::Detached { member_count, .. } => *member_count,
        }
    }

    /// Whether the projection holds zero members.
    #[must_use]
    pub const fn is_projection_empty(&self) -> bool {
        self.member_count() == 0
    }

    /// Original input order of inline projection members, or empty if detached.
    #[must_use]
    pub fn projection_order(&self) -> &[usize] {
        match &self.projection {
            EntryProjection::Inline { order, .. } => order,
            EntryProjection::Detached { .. } => &[],
        }
    }

    /// Original input order of inline grants, or empty if detached.
    #[must_use]
    pub fn grant_order(&self) -> &[usize] {
        match &self.grants {
            EntryGrants::Inline { order, .. } => order,
            EntryGrants::Detached => &[],
        }
    }

    /// Consumes the entry's inline `(projection_order, grant_order)` vectors.
    #[must_use]
    pub fn into_orders(self) -> (Vec<usize>, Vec<usize>) {
        let proj = match self.projection {
            EntryProjection::Inline { order, .. } => order,
            EntryProjection::Detached { .. } => Vec::new(),
        };
        let grants = match self.grants {
            EntryGrants::Inline { order, .. } => order,
            EntryGrants::Detached => Vec::new(),
        };
        (proj, grants)
    }
}

/// `value` as a count compares with a collection's length.
fn is_count(value: f64, length: usize) -> bool {
    u32::try_from(length).is_ok_and(|length| same_number(f64::from(length), value))
}

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::HashMismatch, message)
}

fn is_root(root: &str, items: &[Normalized<'_>]) -> bool {
    encode_lower_hex(&sha256_bytes(run_text(items).as_bytes())) == root
}

/// `verifyPrincipalPolicyProjectionCommitments`: the state commits to the
/// projection, to its members, and to how many there are.
fn check_projection(
    kind: PrincipalCollectionKind,
    state: &PrincipalState<'_>,
    projection: &[Normalized<'_>],
) -> KeyingResult<()> {
    // The roots refuse a member given twice, which the normalizer keeps.
    let twice = projection
        .iter()
        .zip(projection.iter().skip(1))
        .any(|(member, next)| member.key() == next.key());
    if twice {
        return Err(kind.duplicate());
    }
    if !is_root(state.projection_root, projection) {
        return mismatch("principal policy projection root does not match projection");
    }
    let members: Vec<Normalized<'_>> = projection
        .iter()
        .map(|member| {
            Normalized::Member(PrincipalStateMember {
                user_id: member.key(),
            })
        })
        .collect();
    if !is_root(state.membership_root, &members) {
        return mismatch("principal policy membership root does not match projection");
    }
    if !is_count(state.member_count, projection.len()) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy projection count does not match state member count",
        );
    }
    Ok(())
}

/// One collection of an entry, normalized.
fn normalized(
    kind: PrincipalCollectionKind,
    items: JsValue<'_>,
    refuse_duplicates: bool,
) -> KeyingResult<(Vec<Normalized<'_>>, Vec<usize>)> {
    match normalize_run(kind, items, None, refuse_duplicates) {
        Ok(run) => Ok((run.items, run.order)),
        Err(RunError::Refused(refusal)) => Err(refusal),
        // A whole collection follows nothing, so it is never out of order.
        Err(RunError::OutOfOrder) => Err(kind.duplicate()),
    }
}

fn check_detached_projection(
    kind: PrincipalCollectionKind,
    state: &PrincipalState<'_>,
    detached: &DetachedProjectionSummary,
) -> KeyingResult<()> {
    if detached.duplicate_seen {
        return Err(kind.duplicate());
    }
    if detached.projection_root != state.projection_root {
        return mismatch("principal policy projection root does not match projection");
    }
    if detached.membership_root != state.membership_root {
        return mismatch("principal policy membership root does not match projection");
    }
    if !is_count(state.member_count, detached.member_count) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy projection count does not match state member count",
        );
    }
    Ok(())
}

fn check_detached_grants(state: &PrincipalState<'_>, value: JsValue<'_>) -> KeyingResult<()> {
    let (grant_root, grant_count) = match take_detached_grants(value)? {
        Ok(summary) => summary,
        Err(refusal) => {
            return refuse(KeyingVerificationCode::InvalidShape, refusal.message);
        }
    };
    if grant_root != state.grant_root {
        return mismatch("principal policy grant root does not match grant projection");
    }
    if !is_count(state.grant_count, grant_count) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy grant count does not match grant projection",
        );
    }
    Ok(())
}

/// `normalizePrincipalPolicyStateChainEntry`: the entry, once its state
/// hashes to the hash it is given with and commits to its projection and its
/// grants (inline or core-authenticated detached handle).
///
/// # Errors
///
/// In the order the TypeScript checks: projection normalization; state
/// normalization and `stateHash`; duplicate member and projection commitments;
/// then grant normalization and grant commitments.
pub fn normalize_policy_chain_entry(
    input: PolicyChainEntryInput<'_>,
) -> KeyingResult<PolicyChainEntry<'_>> {
    let projection_kind = PrincipalCollectionKind::Projection;
    let (inline_projection, detached_projection) = if let Some(detached) = input.detached_projection
    {
        (None, Some(take_detached_projection(detached)??))
    } else {
        (
            Some(normalized(projection_kind, input.projection, false)?),
            None,
        )
    };
    // Caller-supplied `stateOversize` can only fail closed: omitting it still
    // validates the full signed state inside the 512 KiB RPC artifact cap.
    if input.state_oversize {
        return refuse_principal_policy(
            PrincipalPolicyValidationCode::InvalidShape,
            "principal state is larger than a keying request carries",
        );
    }
    let state = PrincipalState::normalize(input.state)?;
    let frame = state.frame();
    let record = input.state.as_record();
    let state_hash = record
        .and_then(|record| record.get("stateHash").well_formed_str())
        .filter(|given| *given == encode_lower_hex(&sha256_bytes(&frame)));
    let Some(state_hash) = state_hash else {
        return mismatch("principal policy state hash does not match signed state");
    };

    let projection = if let Some(detached) = detached_projection {
        check_detached_projection(projection_kind, &state, &detached)?;
        EntryProjection::Detached {
            member_count: detached.member_count,
            queried_users: detached.queried_users,
            matched_triples: detached.matched_triples,
        }
    } else {
        let (items, order) = inline_projection.unwrap_or_default();
        check_projection(projection_kind, &state, &items)?;
        let members = items
            .into_iter()
            .filter_map(|item| match item {
                Normalized::Projection(member) => Some(member),
                _ => None,
            })
            .collect();
        EntryProjection::Inline { members, order }
    };

    let grants = if let Some(detached) = input.detached_grants {
        check_detached_grants(&state, detached)?;
        EntryGrants::Detached
    } else {
        let grant_kind = PrincipalCollectionKind::Grants;
        let (items, order) = normalized(grant_kind, input.grants, true).or_else(|refusal| {
            refuse::<(Vec<Normalized<'_>>, Vec<usize>)>(
                KeyingVerificationCode::InvalidShape,
                refusal.message,
            )
        })?;
        if !is_root(state.grant_root, &items) {
            return mismatch("principal policy grant root does not match grant projection");
        }
        if !is_count(state.grant_count, items.len()) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "principal policy grant count does not match grant projection",
            );
        }
        let grants = items
            .into_iter()
            .filter_map(|item| match item {
                Normalized::Grant(grant) => Some(grant),
                _ => None,
            })
            .collect();
        EntryGrants::Inline { grants, order }
    };

    Ok(PolicyChainEntry {
        state,
        frame,
        state_hash,
        signature: record.and_then(|record| record.get("signature").well_formed_str()),
        projection,
        grants,
        detached_projection_diff: input.detached_projection_diff.map(parse_handle_id),
        detached_grants_diff: input.detached_grants_diff.map(parse_handle_id),
    })
}

/// The refusal a verifier that runs under `runVerifier` gives for `refusal`:
/// a `KeyingVerificationError` as it is, and any other error as
/// `invalid_shape` with its message.
#[must_use]
pub fn as_verifier_refusal(refusal: KeyingRefusal) -> KeyingRefusal {
    match refusal.verification_code() {
        Some(_) => refusal,
        None => KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, refusal.message),
    }
}
