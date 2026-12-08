//! Who a container's key is wrapped to: `recipientTargets.ts` of
//! `@tearleads/crypto`.
//!
//! A container's key is wrapped once to each user it grants directly, once
//! to each group it grants, and once to its parent. A target names the
//! recipient and the exact key of theirs the wrap is made to.

use core::cmp::Ordering;

use super::epoch::MAX_SAFE_INTEGER;
use super::evidence::{EpochHash, ParentBinding, fault};
use super::user_key::{ContainerUserRecipientKey, user_recipient_keys};
use crate::canonical::KeyingHashDomain;
use crate::keying::container::access::{
    ReferencedPrincipalHead, normalize_referenced_principal_head,
};
use crate::keying::container::grants::js::{Operand, is_text};
use crate::keying::container::grants::sort_unique;
use crate::keying::enums::{KekRecipientKind, normalize_kek_recipient_kind};
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::reader::{
    Field, SortKey, assert_exact_keys, hash_value, read_hash_string, read_string, string_value,
};
use crate::keying::{
    Draft, JsArray, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

const TARGET: &str = "container KEK recipient target";
const TARGETS: &str = "container KEK recipient targets contains a duplicate";

fn missing<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::MissingDependency, message)
}

/// The id of a recipient's key epoch: text an artifact holds, or text the
/// core derived.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecipientKeyEpochId<'t> {
    /// As an artifact or a verified value holds it.
    Read(JsString<'t>),
    /// Derived from a principal head.
    Derived(String),
}

impl<'t> RecipientKeyEpochId<'t> {
    fn draft(&self) -> Draft<'t> {
        match self {
            Self::Read(text) => (*text).into(),
            Self::Derived(text) => text.clone().into(),
        }
    }
}

/// One recipient a container's key is wrapped to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerKekRecipientTarget<'t> {
    /// A user, a group, or the parent container.
    pub recipient_kind: KekRecipientKind,
    /// The user, the group, or the container.
    pub recipient_id: JsString<'t>,
    /// Which key epoch of the recipient the wrap is made to.
    pub recipient_key_epoch_id: RecipientKeyEpochId<'t>,
    /// What names the key itself: a fingerprint for a user or a group, and
    /// the hash of the key epoch for a container. 64 hex characters.
    pub recipient_key_fingerprint: String,
    /// `containerKekRecipientTargetKey`: what a list holds one target of.
    pub key: SortKey,
}

/// `containerKekRecipientTargetKey` for a key epoch id an artifact holds.
pub(super) fn target_key<'t>(
    kind: KekRecipientKind,
    recipient_id: JsString<'t>,
    recipient_key_epoch_id: JsString<'t>,
) -> SortKey {
    SortKey::from(kind.as_str())
        .then(":")
        .then(recipient_id)
        .then(":")
        .then(recipient_key_epoch_id)
}

impl<'t> ContainerKekRecipientTarget<'t> {
    fn read(
        recipient_kind: KekRecipientKind,
        recipient_id: JsString<'t>,
        recipient_key_epoch_id: JsString<'t>,
        recipient_key_fingerprint: &str,
    ) -> Self {
        Self {
            recipient_kind,
            recipient_id,
            recipient_key_epoch_id: RecipientKeyEpochId::Read(recipient_key_epoch_id),
            recipient_key_fingerprint: recipient_key_fingerprint.to_owned(),
            key: target_key(recipient_kind, recipient_id, recipient_key_epoch_id),
        }
    }

    /// `normalizeContainerKekRecipientTarget`: the target `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a target requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "recipientId",
                "recipientKeyEpochId",
                "recipientKeyFingerprint",
                "recipientKind",
            ],
            TARGET,
        )?;
        Ok(Self::read(
            normalize_kek_recipient_kind(record.get("recipientKind"), TARGET)?,
            read_string(record, "recipientId", TARGET)?,
            read_string(record, "recipientKeyEpochId", TARGET)?,
            read_hash_string(record, "recipientKeyFingerprint", TARGET)?,
        ))
    }

    /// The target as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("recipientKind", self.recipient_kind.as_str().into()),
            ("recipientId", self.recipient_id.into()),
            ("recipientKeyEpochId", self.recipient_key_epoch_id.draft()),
            (
                "recipientKeyFingerprint",
                self.recipient_key_fingerprint.clone().into(),
            ),
        ])
    }
}

/// Targets in the canonical order of their keys.
fn sort_targets(
    targets: Vec<ContainerKekRecipientTarget<'_>>,
) -> KeyingResult<Vec<ContainerKekRecipientTarget<'_>>> {
    let keys = targets.iter().map(|target| target.key.clone()).collect();
    sort_unique(targets, keys, TARGETS)
}

/// The targets as an answer carries them: each as its kind, its recipient,
/// the recipient's key epoch, and the fingerprint, in that order.
#[must_use]
pub fn targets_answer<'t>(targets: &[ContainerKekRecipientTarget<'t>]) -> Draft<'t> {
    Draft::Array(
        targets
            .iter()
            .map(|target| {
                Draft::Array(vec![
                    target.recipient_kind.as_str().into(),
                    target.recipient_id.into(),
                    target.recipient_key_epoch_id.draft(),
                    target.recipient_key_fingerprint.clone().into(),
                ])
            })
            .collect(),
    )
}

/// The targets as the TypeScript hands them to the serializer.
#[must_use]
pub fn targets_draft<'t>(targets: &[ContainerKekRecipientTarget<'t>]) -> Draft<'t> {
    Draft::Array(
        targets
            .iter()
            .map(ContainerKekRecipientTarget::draft)
            .collect(),
    )
}

/// The hash of targets that are in order, framed under
/// `tearleads.keying.container-kek-recipient-targets`.
pub(super) fn target_hash(targets: &[ContainerKekRecipientTarget<'_>]) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::ContainerKekRecipientTargets,
        targets_draft(targets),
    )
}

/// `computeContainerKekRecipientTargetHash`: the hash a container KEK state
/// commits to as its `keyTargetHash`.
///
/// # Errors
///
/// A plain error for a value that is no list; the first refusal a target
/// gets, in the order of `targets`; `duplicate_entry` if two are one
/// recipient's key epoch; then the serializer's refusal of an id that is not
/// well-formed Unicode.
pub fn container_kek_recipient_target_hash(targets: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let Some(targets) = targets.as_array() else {
        return Err(fault("holds recipient targets that are no list"));
    };
    let targets = targets
        .iter()
        .map(ContainerKekRecipientTarget::normalize)
        .collect::<KeyingResult<Vec<_>>>()?;
    target_hash(&sort_targets(targets)?)
}

/// `number` as JavaScript prints it, for an integer from one to the largest
/// safe one.
fn safe_integer_text(mut number: f64) -> String {
    let mut digits = Vec::new();
    while number >= 1.0 {
        let digit = number % 10.0;
        digits.push(
            (b'0'..=b'9')
                .zip(0_u8..)
                .find_map(|(text, value)| (f64::from(value) >= digit).then_some(text)),
        );
        number = (number - digit) / 10.0;
    }
    digits.into_iter().rev().flatten().map(char::from).collect()
}

/// `derivePrincipalRecipientKeyEpochId`: the head `head` holds, and the id
/// of the key epoch a wrap to its principal targets, which names the
/// principal, its key epoch, and the cited state.
///
/// # Errors
///
/// The refusal of a head that is not a referenced principal head, then the
/// serializer's refusal of an id that is not well-formed Unicode.
pub fn derive_principal_recipient_key_epoch_id(
    head: JsValue<'_>,
) -> KeyingResult<(ReferencedPrincipalHead<'_>, String)> {
    let head = normalize_referenced_principal_head(head)?;
    // `normalizeReferencedPrincipalHead` answers with canonical JSON.
    head.draft().guard("payload")?;
    let id = [
        head.principal_type.as_str(),
        ":",
        head.principal_id.as_str(),
        ":",
        safe_integer_text(head.key_epoch.min(MAX_SAFE_INTEGER)).as_str(),
        ":",
        head.state_hash,
    ]
    .concat();
    Ok((head, id))
}

/// The target of a grant to a group: the key of the state the container
/// cites for it, which a verified policy must hold.
fn principal_target<'t>(
    subject_type: JsValue<'t>,
    subject_id: JsValue<'t>,
    principals: JsArray<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<ContainerKekRecipientTarget<'t>> {
    let cited = principals.iter().find_map(|entry| {
        if let Some(record) = entry.as_record() {
            return (Operand::from(record.get("principalType")).is(subject_type)
                && Operand::from(record.get("principalId")).is(subject_id))
            .then(|| {
                let matched = principal_policies.is_some_and(|dir| dir.matches_reference(entry));
                (entry, matched)
            });
        }
        let mut fields = entry.as_array()?.iter();
        let (head, policy_held) = (fields.next()?, fields.next()?);
        let record = head.as_record()?;
        (Operand::from(record.get("principalType")).is(subject_type)
            && Operand::from(record.get("principalId")).is(subject_id))
        .then_some((head, policy_held.is_truthy()))
    });
    let Some((head, policy_held)) = cited else {
        return missing("container KEK target derivation requires a referenced principal head");
    };
    if !policy_held {
        return missing("container KEK target derivation requires the verified principal policy");
    }
    let (head, id) = derive_principal_recipient_key_epoch_id(head)?;
    let kind = KekRecipientKind::Group;
    Ok(ContainerKekRecipientTarget {
        recipient_kind: kind,
        recipient_id: head.principal_id,
        recipient_key_fingerprint: head.key_fingerprint.to_owned(),
        key: SortKey::from(kind.as_str())
            .then(":")
            .then(head.principal_id)
            .then(":")
            .then(id.as_str()),
        recipient_key_epoch_id: RecipientKeyEpochId::Derived(id),
    })
}

/// The target of a grant to a user: the key the caller resolved for them,
/// which must be the one the container cites.
fn user_target<'t>(
    user_id: JsValue<'t>,
    heads: JsArray<'t>,
    keys: &[ContainerUserRecipientKey<'t>],
) -> KeyingResult<ContainerKekRecipientTarget<'t>> {
    let head = heads
        .iter()
        .filter_map(JsValue::as_record)
        .find(|head| Operand::from(head.get("userId")).is(user_id));
    let Some(head) = head else {
        return missing("container KEK target derivation requires a referenced user device head");
    };
    let Some(key) = keys
        .iter()
        .find(|key| Operand::from(key.user_id).is(user_id))
    else {
        return missing("container KEK target derivation requires a user recipient key");
    };
    // The key's epoch id is the one these three fields and the user derive,
    // so a key that matches the head in them matches it in its epoch id.
    let same_epoch = head
        .get("userKeyEpoch")
        .as_number()
        .is_some_and(|epoch| epoch.partial_cmp(&key.user_key_epoch) == Some(Ordering::Equal));
    if !same_epoch
        || !Operand::from(key.user_device_state_hash).is(head.get("userDeviceStateHash"))
        || !Operand::from(key.recipient_key_fingerprint).is(head.get("keyFingerprint"))
    {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container KEK user recipient key does not match referenced user device head",
        );
    }
    Ok(ContainerKekRecipientTarget::read(
        KekRecipientKind::User,
        key.user_id,
        key.recipient_key_epoch_id,
        key.recipient_key_fingerprint,
    ))
}

/// The target a child's key is wrapped to: its parent's key epoch.
fn container_target<'t>(
    parent: &ParentBinding<'t>,
) -> KeyingResult<ContainerKekRecipientTarget<'t>> {
    let field = |key| Field { label: TARGET, key };
    let recipient_id = string_value(parent.container_id, field("recipientId"))?;
    let epoch_id = string_value(parent.container_key_epoch_id, field("recipientKeyEpochId"))?;
    let fingerprint = match &parent.key_epoch_hash {
        EpochHash::Cited(hash) => hash_value(*hash, field("recipientKeyFingerprint"))?,
        EpochHash::Resolved(hash) => hash.as_str(),
    };
    Ok(ContainerKekRecipientTarget::read(
        KekRecipientKind::Container,
        recipient_id,
        epoch_id,
        fingerprint,
    ))
}

/// `deriveContainerKekRecipientTargetsOrThrow`: who the container's key is
/// wrapped to at a manifest, in the canonical order of the targets' keys.
/// `parent_container_id` and `recipients` are the manifest's.
/// `parent` is the parent's key state and `user_keys` the key of each user
/// the caller resolved.
pub(super) fn derive_targets<'t>(
    parent_container_id: JsValue<'t>,
    recipients: JsValue<'t>,
    parent: Option<&ParentBinding<'t>>,
    user_keys: &[ContainerUserRecipientKey<'t>],
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<Vec<ContainerKekRecipientTarget<'t>>> {
    let recipients = recipients.as_record();
    let lists = recipients.and_then(|recipients| {
        Some((
            recipients.get("directGrants").as_array()?,
            recipients.get("principals").as_array()?,
            recipients.get("userDeviceHeads").as_array()?,
        ))
    });
    let Some((grants, principals, user_heads)) = lists else {
        return Err(fault("holds no recipients of a manifest a wrap is made at"));
    };
    let mut targets = Vec::new();
    for grant in grants.iter() {
        let mut subject = grant.as_array().into_iter().flat_map(JsArray::iter);
        let (Some(subject_type), Some(subject_id)) = (subject.next(), subject.next()) else {
            return Err(fault("holds a grant that is none"));
        };
        targets.push(if is_text(subject_type, "user") {
            user_target(subject_id, user_heads, user_keys)?
        } else {
            principal_target(subject_type, subject_id, principals, principal_policies)?
        });
    }
    if parent_container_id.is_truthy() {
        let Some(parent) = parent else {
            return missing("container KEK target derivation requires verified parent KEK state");
        };
        if !Operand::from(parent.container_id).is(parent_container_id) {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "container KEK parent target points at the wrong parent container",
            );
        }
        targets.push(container_target(parent)?);
    }
    sort_targets(targets)
}

/// `deriveContainerKekRecipientTargets`: who a container's key is wrapped
/// to. `evidence` is what `containerKekRecipientEvidence` of
/// `@tearleads/crypto` writes: the container's `parentContainerId` and
/// `recipients`, and its parent's key state.
///
/// # Errors
///
/// The refusal of the first user key that is none, then `duplicate_entry`
/// for two keys of one user; `missing_dependency` for a grant whose head,
/// key, or policy is missing, and for a child without its parent's key
/// state; `hash_mismatch` for a user key that is not the one the container
/// cites; `object_mismatch` for the key state of another container; then
/// the refusal of a parent's key state that is no target, and
/// `duplicate_entry` for two targets of one recipient's key epoch. A plain
/// error of the TypeScript is `invalid_shape` here, as its caller made it.
pub fn derive_container_kek_recipient_targets<'t>(
    user_recipient_keys: JsValue<'t>,
    evidence: JsValue<'t>,
) -> KeyingResult<Vec<ContainerKekRecipientTarget<'t>>> {
    let derive = || {
        let Some(evidence) = evidence.as_record() else {
            return Err(fault("is no object"));
        };
        let user_keys = self::user_recipient_keys(user_recipient_keys)?;
        let Some(manifest) = evidence.get("containerManifest").as_record() else {
            return Err(fault("holds a manifest that is none"));
        };
        let parent = ParentBinding::cited(evidence.get("parentKekState"))?;
        let principal_policies = PrincipalPolicyDirectory::read(evidence.get("principalPolicies"))?;
        derive_targets(
            manifest.get("parentContainerId"),
            manifest.get("recipients"),
            parent.as_ref(),
            &user_keys,
            principal_policies.as_ref(),
        )
    };
    derive().map_err(super::as_verification)
}
