//! Whom this device may store for good.
//!
//! The server says who people are, and it can make them up. An identity that is stored is
//! never replaced, so it is stored only once something that this device has accepted vouches
//! for it. [`VouchedUsers`] stands for that. Only this module can make one, so code that
//! stores somebody before the check does not compile.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::sync::crawl::containers::container_roles::{
    VerifiedAccessProjectionRef, confirm_signed_projection_access,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::{Signatures, named_in_verified_document};
use crate::sync::mutations::projection_verify::{
    ContainerProjectionWire, DocumentProjectionWire as VerifyDocumentWire,
};
use crate::sync::runner::executor::{scoped_user_id, scoped_user_key};
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::runner::executor_principals::StagedGroupPolicyWarmup;
use crate::sync::runner::executor_types::SignedAccessSideEffects;
use crate::sync::steps::policy::step_projection::{
    ProjectionTarget, is_checkpoint_conflict, record_projection_incident,
};
use crate::sync::steps::policy::step_projection_checkpoints::{
    accept_extra_projection, advance_document_manifest_checkpoint,
    enforce_and_advance_projection_checkpoints, enforce_container_projection_checkpoint,
};
use crate::sync::steps::policy::step_projection_codec::{
    VerifiedServedBatch, is_served_document, projection_org_id_for,
};
use crate::sync::steps::repair::step_repair_parse::ContainerProjectionRef;
use crate::sync::steps::step_http::StepHttpEnv;
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::group_owners::check_stored_group_owners;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::named_identity::have_had;
use crate::sync::trust::parse::trust_projection_parse::{
    DocumentProjectionWire, VerifiedSignedProjectionRef,
};
use crate::sync::trust::root_founders::{Founders, check_organization};
use crate::sync::trust::served_organization::ServedProjectionRef;
use crate::sync::{SyncError, WriterKeyMap};

/// The IDs of users whom something that this device has accepted vouches for.
#[must_use]
pub(in crate::sync) struct VouchedUsers {
    users: StringSet,
    /// Subset vouched by a third-party `named_by_others` entry (not solely `made_a_root`).
    corroborated: StringSet,
}

impl VouchedUsers {
    pub(in crate::sync) fn contains_in(
        &self,
        organization_id: Option<&str>,
        user_id: &str,
    ) -> bool {
        self.users
            .contains(&scoped_user_key(organization_id, user_id))
            || self.users.contains(&scoped_user_key(None, user_id))
    }

    /// Those of `held` whose signatures are among `signatures`.
    ///
    /// Whoever may sign a folder was named before in a state that somebody else signed:
    /// with the state of their devices if it is shared with them, or with the fingerprint
    /// of their identity in a group that it is shared with. Everything that others say of
    /// them has to fit, and what they say of themselves does not count. This holds for each
    /// signer back to the first state, so nobody whom the server made up can vouch for the
    /// next one. Each of `signatures` has to name its own signers: the server chooses what
    /// comes together, so one folder says nothing for or against another.
    ///
    /// Nobody can have named whoever made a root folder. They are accepted as they are,
    /// unless somebody says otherwise later.
    ///
    /// # Errors
    /// Returns [`SyncError::Keying`] if nobody names one of them, or names somebody else.
    pub(in crate::sync) fn compared(
        organization_id: Option<&str>,
        signatures: &[Signatures],
        held: &HeldPeople,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut out = Self {
            users: StringSet::new(),
            corroborated: StringSet::new(),
        };
        for signed in signatures {
            let one = Self::compared_one(organization_id, signed, held, groups)?;
            out.extend(&one);
        }
        Ok(out)
    }

    pub(in crate::sync) fn compared_one(
        organization_id: Option<&str>,
        signed: &Signatures,
        held: &HeldPeople,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut users = StringSet::new();
        let mut corroborated = StringSet::new();
        if held.is_empty() {
            return Ok(Self {
                users,
                corroborated,
            });
        }
        let signers = signed.signers();
        for person in held
            .iter()
            .filter(|it| it.belongs_to(organization_id) && signers.contains(it.user_id()))
        {
            let user_id = person.user_id();
            let named = signed.named_by_others(user_id, groups);
            let has_corroboration = !named.is_empty();
            let is_expected = has_corroboration || signed.made_a_root(user_id);
            if !is_expected || !named.into_iter().all(|it| person.matches(it)) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!(
                        "the identity served for user {user_id} is not the one that folders name"
                    ),
                )));
            }
            let key = scoped_user_key(person.organization_id(), user_id);
            let _ = users.insert(key.clone());
            if has_corroboration {
                let _ = corroborated.insert(key);
            }
        }
        Ok(Self {
            users,
            corroborated,
        })
    }

    /// Those of `held` whom the verified folders of `document` vouch for (such as
    /// unpinned attachment signers on an already-verified document). Every person in
    /// `held` must be named by another signer in `document`'s folders and match every
    /// reference; no first-sight root exception applies here.
    ///
    /// # Errors
    /// Returns [`SyncError::Keying`] if nobody names one of them, or names somebody else.
    pub(in crate::sync) fn compared_for_document(
        document: VerifiedDocumentHeadRef<'_>,
        organization_id: &str,
        held: &HeldPeople,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<Self, SyncError> {
        let mut users = StringSet::new();
        let mut corroborated = StringSet::new();
        for person in held
            .iter()
            .filter(|it| it.belongs_to(Some(organization_id)))
        {
            let user_id = person.user_id();
            let named = named_in_verified_document(document, organization_id, user_id, groups);
            if named.is_empty() || !named.into_iter().all(|it| person.matches(it)) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!(
                        "the identity served for user {user_id} is not the one that folders name"
                    ),
                )));
            }
            let key = scoped_user_key(person.organization_id(), user_id);
            let _ = users.insert(key.clone());
            let _ = corroborated.insert(key);
        }
        Ok(Self {
            users,
            corroborated,
        })
    }

    pub(in crate::sync) fn extend(&mut self, other: &Self) {
        self.users.extend(other.users.iter().cloned());
        self.corroborated.extend(other.corroborated.iter().cloned());
    }

    /// Signers of policies that were verified and retained alongside an
    /// accepted folder, document, or refreshed recipient set. Refuses if any
    /// retained policy relied on a newcomer disproved by a trusted signer.
    pub(in crate::sync) fn signers_of_retained_policies(
        staged: &StagedGroupPolicyWarmup,
        disproved: &StringSet,
    ) -> Result<Self, SyncError> {
        let mut users = StringSet::new();
        for ids in staged.policy_signer_refs.values() {
            for uid in ids {
                if disproved.contains(uid) {
                    return Err(SyncError::Keying(KeyingRefusal::verification(
                        KeyingVerificationCode::HashMismatch,
                        format!(
                            "the identity served for policy signer {uid} was disproved by a served folder"
                        ),
                    )));
                }
                let _ = users.insert(uid.clone());
            }
        }
        Ok(Self {
            users,
            corroborated: StringSet::new(),
        })
    }

    /// Refuses any uncorroborated (first-sight root) vouch that was disproved by
    /// a trusted signer on a contradicting folder in the same batch.
    pub(in crate::sync) fn reject_disproved(
        &self,
        disproved: &StringSet,
        disproved_users: &StringSet,
    ) -> Result<(), SyncError> {
        for key in &self.users {
            if self.corroborated.contains(key) {
                continue;
            }
            let uid = scoped_user_id(key);
            // Intentionally cross-org for uncorroborated first-sight root founders
            // (`!corroborated`): if any trusted signer in the same batch disproved
            // `uid` in any org, refuse the uncorroborated founder vouch
            // (`uncorroborated_root_founder_disproved_by_trusted_extra_is_refused`).
            // Corroborated org members skip this loop above so a contradiction in
            // one org never blocks a verified member in another.
            if disproved.contains(key) || disproved_users.contains(uid) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!("the identity served for user {uid} was disproved by a served folder"),
                )));
            }
        }
        Ok(())
    }
}

fn check_projection_authority<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: VerifiedSignedProjectionRef<'_>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let served = ServedProjectionRef::from_wire(projection.as_raw());
    check_stored_group_owners(storage, served, group_policies)?;
    check_organization(storage, founders, served)
}

/// Accepts a container as [`crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection`]
/// does. Returns the signatures that it rests on.
pub(in crate::sync) fn accept_signed_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: ContainerProjectionRef<'_>,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<Signatures, SyncError> {
    let raw = projection.as_raw();
    let ctr = ContainerProjectionWire::from_wire(raw);
    let signatures = Signatures::of_container(ctr, signer_public_keys, group_policies)?;
    let verified = VerifiedSignedProjectionRef::from_container(projection, &signatures);
    check_projection_authority(storage, founders, verified, group_policies)?;
    // The caller can have held it for a while.
    let is_newest = false;
    enforce_container_projection_checkpoint(
        storage,
        ServedProjectionRef::from_wire(raw),
        Some(&signatures),
        is_newest,
        now_iso,
    )?;
    Ok(signatures)
}

/// Accepts a verified document projection and advances checkpoints for the
/// document and the linked folders that it rests on.
pub(in crate::sync) fn accept_signed_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: DocumentProjectionWire<'_>,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let raw = projection.as_raw();
    let doc = VerifyDocumentWire::from_wire(raw);
    let signatures = Signatures::of_document(doc, signer_public_keys, group_policies)?;
    let verified = VerifiedSignedProjectionRef::from_document(projection, &signatures);
    check_projection_authority(storage, founders, verified, group_policies)?;
    // The caller can have held it for a while.
    let is_newest = false;
    let folders = Some(&signatures);
    advance_document_manifest_checkpoint(
        storage,
        ServedProjectionRef::from_wire(raw),
        folders,
        is_newest,
        now_iso,
    )
}

/// Outcome of accepting a verified primary projection and its batch extras.
pub(in crate::sync) struct AcceptedServed {
    pub(in crate::sync) extras: Vec<(String, Value)>,
    pub(in crate::sync) group_refs: Vec<(String, String)>,
    pub(in crate::sync) vouched: VouchedUsers,
    pub(in crate::sync) disproved: StringSet,
    pub(in crate::sync) signed_access: SignedAccessSideEffects,
}

/// Accepts the verified `projection` and those of `verified.extras` that hold up.
/// Returns accepted extras, the `(organization_id, group_id)` pairs referenced by
/// accepted signatures, and vouched newcomers from `held`.
///
/// Each one is judged as if it had been read alone, so neither the others nor their order
/// matter. An extra that does not hold up is left out and read alone later. If it is only
/// older than what this device has verified, that read decides whether the server is at
/// fault. Otherwise an incident is recorded here.
///
/// # Errors
/// Returns [`SyncError`] if this device has verified a newer state or another history of
/// `projection`, or of a folder that it comes with only in public, or if one of its signers is
/// somebody else than others say.
pub(in crate::sync) fn accept_served<S: StoragePort + ?Sized>(
    storage: &mut S,
    env: &StepHttpEnv<'_>,
    caller_user_id: &str,
    primary_target: (&ProjectionTarget, VerifiedSignedProjectionRef<'_>),
    verified: VerifiedServedBatch,
    held: &HeldPeople,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<AcceptedServed, SyncError> {
    let (target, primary_projection) = primary_target;
    let (projection, VerifiedServedBatch { primary, extras }) =
        (primary_projection.as_raw(), verified);
    let served_primary = ServedProjectionRef::from_wire(projection);
    enforce_and_advance_projection_checkpoints(
        storage,
        target,
        served_primary,
        Some(&primary),
        env.now_iso,
    )?;
    let mut signed_access = if matches!(target, ProjectionTarget::DeletedContainer(_)) {
        SignedAccessSideEffects::default()
    } else {
        confirm_signed_projection_access(
            storage,
            VerifiedAccessProjectionRef::from_verified(projection),
            caller_user_id,
            groups,
            Some(&primary),
            env.now_iso,
        )?
    };
    let primary_org = projection_org_id_for(target, false, served_primary);
    let mut vouched = VouchedUsers::compared_one(primary_org, &primary, held, groups)?;
    let mut group_refs: Vec<_> = primary
        .group_refs()
        .map(|(o, p)| (o.to_owned(), p.to_owned()))
        .collect();
    let (mut accepted, mut disproved, mut disproved_users) =
        (Vec::new(), StringSet::new(), StringSet::new());
    for (id, extra, signatures) in extras {
        let extra_ref = ServedProjectionRef::from_wire(&extra);
        let extra_org = projection_org_id_for(target, true, extra_ref);
        let compared = run_sync_savepoint(storage, "accept_extra", |tx| {
            accept_extra_projection(tx, extra_ref, Some(&signatures), env.now_iso)?;
            let extra_access = confirm_signed_projection_access(
                tx,
                VerifiedAccessProjectionRef::from_verified(&extra),
                caller_user_id,
                groups,
                Some(&signatures),
                env.now_iso,
            )?;
            let more = VouchedUsers::compared_one(extra_org, &signatures, held, groups)?;
            Ok((more, extra_access))
        });
        match compared {
            Ok((more, extra_access)) => {
                signed_access.merge(extra_access);
                vouched.extend(&more);
                group_refs.extend(
                    signatures
                        .group_refs()
                        .map(|(org, pid)| (org.to_owned(), pid.to_owned())),
                );
                accepted.push((id, extra));
            }
            Err(err) if is_checkpoint_conflict(&err) => {}
            Err(err @ SyncError::Keying(_)) => {
                if let SyncError::Keying(refusal) = &err
                    && refusal.kind
                        == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
                {
                    let signers = signatures.signers();
                    for person in held
                        .iter()
                        .filter(|it| it.belongs_to(extra_org) && signers.contains(it.user_id()))
                    {
                        let uid = person.user_id();
                        let by_trusted = signatures.named_by_signers(uid, groups, |s| {
                            s != uid && !held.contains_in(extra_org, s)
                        });
                        if by_trusted.into_iter().any(|it| !person.matches(it)) {
                            let key = scoped_user_key(person.organization_id(), uid);
                            let _ = disproved.insert(key);
                            let _ = disproved_users.insert(uid.to_owned());
                        }
                    }
                }
                let of_this = if is_served_document(target, true, extra_ref) {
                    ProjectionTarget::Document(id)
                } else {
                    ProjectionTarget::Container(id)
                };
                record_projection_incident(storage, &of_this, env.api_origin, &err, env.now_iso);
            }
            Err(err) => return Err(err),
        }
    }
    disproved.retain(|uid| !vouched.corroborated.contains(uid));
    vouched.reject_disproved(&disproved, &disproved_users)?;
    Ok(AcceptedServed {
        extras: accepted,
        group_refs,
        vouched,
        disproved,
        signed_access,
    })
}

/// Marks `err` as a refusal of the devices that the server gave for `user_id`.
pub(crate) fn of_devices(user_id: &str, err: SyncError) -> SyncError {
    match err {
        SyncError::Keying(mut refusal) if refusal.devices_of.is_none() => {
            refusal.message = format!(
                "the devices served for user {user_id} are refused: {}",
                refusal.message
            );
            refusal.devices_of = Some(Box::new(user_id.to_owned()));
            SyncError::Keying(refusal)
        }
        err => err,
    }
}

/// The user whose devices `err` refuses, if it says so.
pub(in crate::sync) fn refused_devices(err: &SyncError) -> Option<&str> {
    let SyncError::Keying(refusal) = err else {
        return None;
    };
    refusal.devices_of.as_deref().map(String::as_str)
}

/// Compares the devices of `user_id` with `named_states`, the ones that folders name. The
/// folders vouch for them if they match. The caller has accepted the folders that name them:
/// the type cannot show that.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the server returned no device chain for `user_id`, or
/// if the devices of `user_id` in `histories` have not had every state that folders name.
pub(in crate::sync) fn check_named_devices(
    organization_id: Option<&str>,
    histories: &StringMap<TrustedUserChainHistory>,
    user_id: &str,
    named_states: &[String],
) -> Result<VouchedUsers, SyncError> {
    if have_had(histories, user_id, named_states) {
        let users = StringSet::from([scoped_user_key(organization_id, user_id)]);
        return Ok(VouchedUsers {
            corroborated: users.clone(),
            users,
        });
    }
    let message = if histories.contains_key(user_id) {
        format!(
            "the devices served for user {user_id} are not the ones that a folder is shared with"
        )
    } else {
        format!(
            "the server served no device chain for user {user_id} whose device state a folder names"
        )
    };
    let mut refusal = KeyingRefusal::verification(KeyingVerificationCode::HashMismatch, message);
    refusal.devices_of = Some(Box::new(user_id.to_owned()));
    Err(SyncError::Keying(refusal))
}
