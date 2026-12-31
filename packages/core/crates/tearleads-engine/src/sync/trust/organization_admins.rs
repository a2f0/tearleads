//! Who may sign for a group without being one of its admins: an admin of the
//! organization's Admins group.
//!
//! Only the organization's own signed policy says which group that is. A state
//! of another group merely cites one, and the server picks the states it serves,
//! so a citation is compared with the policy and never followed.

use serde_json::Value;
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::admin::policy_history::VerifiedPolicyAuthority;
use crate::admin::policy_history_resume::ResumedVerifiedHistory;
use crate::admin::policy_types::{PrincipalHeadRef, parse_organization_authority_descriptor};
use crate::sync::SyncError;
use crate::sync::trust::principal_sync::{
    ExpectedPrincipalHead, PrincipalPolicySignerKey, VerifiedPrincipalPolicyHead,
};
use crate::sync::trust::principal_sync_resume::verify_principal_policy_bundle_with_resume;

#[cfg(test)]
#[path = "organization_admins_page_tests.rs"]
mod page_tests;

pub(in crate::sync) fn unauthorized(message: String) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::Unauthorized,
        message,
    ))
}

/// The states of a policy, oldest first.
fn states(bundle: &Value) -> impl Iterator<Item = &Value> {
    let previous = bundle.get("previousStates").and_then(Value::as_array);
    previous
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.get("state"))
        .chain(bundle.get("currentState"))
}

fn citation(state: &Value) -> Option<&Value> {
    state.get("externalAuthority").filter(|it| !it.is_null())
}

fn first_signer(bundle: &Value) -> Option<&str> {
    states(bundle).next()?.get("signerUserId")?.as_str()
}

/// The group that a policy's states cite for signers from outside it.
pub(in crate::sync) struct CitedAuthority {
    group_id: String,
    newest_version: u64,
}

impl CitedAuthority {
    /// Reads what the states of `group_id` cite, if any of them cites a group.
    pub(in crate::sync) fn of(group_id: &str, bundle: &Value) -> Result<Option<Self>, SyncError> {
        let mut cited: Option<Self> = None;
        for reference in states(bundle).filter_map(citation) {
            let text = |field: &str| reference.get(field).and_then(Value::as_str);
            let (Some("group"), Some(id), Some(version)) = (
                text("principalType"),
                text("principalId").filter(|id| !id.is_empty()),
                reference.get("version").and_then(Value::as_u64),
            ) else {
                return Err(unauthorized(format!(
                    "group {group_id}: externalAuthority must reference a group"
                )));
            };
            if id == group_id {
                return Err(unauthorized(format!(
                    "group {group_id} cannot reference itself as externalAuthority"
                )));
            }
            let newest = cited.get_or_insert_with(|| Self {
                group_id: id.to_owned(),
                newest_version: version,
            });
            if newest.group_id != id {
                return Err(unauthorized(format!(
                    "group {group_id} cites multiple externalAuthority principals"
                )));
            }
            newest.newest_version = newest.newest_version.max(version);
        }
        Ok(cited)
    }
}

/// What an organization's verified policy says about its Admins group.
#[derive(Debug, Clone)]
pub(in crate::sync) struct OrganizationDirectory {
    head: VerifiedPrincipalPolicyHead,
    /// Signer of the policy's first state.
    founder_user_id: String,
    admins: ExpectedPrincipalHead,
}

impl OrganizationDirectory {
    /// Verifies `bundle` as the policy of `organization_id` and reads it.
    ///
    /// Only the policy's own admins can sign it, so it cites no group either.
    pub(in crate::sync) fn verify(
        bundle: &Value,
        organization_id: &str,
        signers: &[PrincipalPolicySignerKey],
        existing_cp: &PrincipalPolicyCheckpoint,
        resumed: Option<&ResumedVerifiedHistory>,
    ) -> Result<Self, SyncError> {
        let head = verify_principal_policy_bundle_with_resume(
            bundle,
            signers,
            None,
            None,
            existing_cp,
            resumed,
        )?;
        Self::from_head_and_bundle(organization_id, head, bundle)
    }

    fn from_head_and_bundle(
        organization_id: &str,
        head: VerifiedPrincipalPolicyHead,
        bundle: &Value,
    ) -> Result<Self, SyncError> {
        let of_another = || {
            unauthorized(format!(
                "the policy served for organization {organization_id} is of another principal"
            ))
        };
        if head.principal_type != "organization" || head.principal_id != organization_id {
            return Err(of_another());
        }
        let payload = bundle
            .pointer("/currentPayload/ciphertext")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("organization policy missing its directory"))?;
        let descriptor = parse_organization_authority_descriptor(payload)?;
        if descriptor.organization_id != organization_id {
            return Err(of_another());
        }
        let admins = descriptor
            .group_heads
            .into_iter()
            .find(|head| head.principal_id == descriptor.admin_group_id)
            .ok_or_else(|| SyncError::protocol("organization policy names no Admins head"))?;
        let founder_user_id = first_signer(bundle)
            .ok_or_else(|| SyncError::protocol("organization policy names no founder"))?
            .to_owned();
        Ok(Self {
            head,
            founder_user_id,
            admins: expected(admins),
        })
    }

    /// The policy's own state.
    pub(in crate::sync) const fn head(&self) -> &VerifiedPrincipalPolicyHead {
        &self.head
    }

    /// Who founded the organization.
    pub(in crate::sync) fn founder(&self) -> &str {
        &self.founder_user_id
    }

    /// The Admins group's state that the directory records.
    pub(in crate::sync) const fn admins_head(&self) -> &ExpectedPrincipalHead {
        &self.admins
    }

    /// Refuses a citation of any group but Admins. No group can cite itself, so
    /// this leaves Admins with no group to cite.
    pub(in crate::sync) fn check_citation(
        &self,
        group_id: &str,
        cited: &CitedAuthority,
        bundle: &Value,
    ) -> Result<(), SyncError> {
        if cited.group_id != self.admins.principal_id {
            return Err(unauthorized(format!(
                "group {group_id} cites group {}, but the organization's Admins group is {}",
                cited.group_id, self.admins.principal_id
            )));
        }
        // A group starts with a citation of Admins, or is the founder's own. A
        // policy that someone else founded is not that of the group's organization.
        match states(bundle).next() {
            Some(first) if citation(first).is_some() => Ok(()),
            _ => self.check_founder(group_id, bundle),
        }
    }

    fn check_founder(&self, group_id: &str, bundle: &Value) -> Result<(), SyncError> {
        if first_signer(bundle) == Some(self.founder_user_id.as_str()) {
            return Ok(());
        }
        Err(unauthorized(format!(
            "group {group_id} was not founded by the organization's founder"
        )))
    }

    /// Refuses a citation of a newer Admins state than the directory records.
    pub(in crate::sync) fn check_current(
        &self,
        group_id: &str,
        cited: &CitedAuthority,
    ) -> Result<(), SyncError> {
        if cited.newest_version <= self.admins.version {
            return Ok(());
        }
        Err(unauthorized(format!(
            "group {group_id} cites version {} of Admins, but the organization records version {}",
            cited.newest_version, self.admins.version
        )))
    }
}

/// Zero-sized capability token constructible only inside this module after
/// [`OrganizationAdmins::of_verified`] verifies founder and directory binding.
pub(crate) struct VerifiedAdminsAuthorityToken(());

/// An organization's Admins group, verified against the organization's policy.
///
/// Nothing else can vouch for a signer from outside a group.
#[derive(Debug)]
pub struct OrganizationAdmins {
    directory: OrganizationDirectory,
    history: VerifiedPolicyAuthority,
}

impl OrganizationAdmins {
    /// Takes `bundle`, the Admins policy, once it is verified without an authority
    /// and as one that holds [`OrganizationDirectory::admins_head`].
    pub(in crate::sync) fn of_verified(
        directory: OrganizationDirectory,
        bundle: &Value,
    ) -> Result<Self, SyncError> {
        let admins = &directory.admins;
        directory.check_founder(&admins.principal_id, bundle)?;
        let history = VerifiedPolicyAuthority::from_verified_admins_history(
            VerifiedAdminsAuthorityToken(()),
            build_external_authority_json(bundle, &admins.principal_id)?,
        );
        Ok(Self { directory, history })
    }

    /// Reconstructs [`OrganizationAdmins`] from an already-verified organization
    /// policy bundle and its already-verified `Admins` group policy bundle,
    /// re-checking organization ownership, founder continuity, and that the
    /// `Admins` bundle holds the exact head recorded in the organization's
    /// authority descriptor.
    ///
    /// # Errors
    /// Returns [`SyncError`] if either bundle is malformed, mismatched, or fails
    /// founder or directory-head binding checks.
    pub fn from_verified_bundles(
        organization_id: &str,
        org_bundle: &Value,
        admins_bundle: &Value,
    ) -> Result<Self, SyncError> {
        let cur = org_bundle
            .get("currentState")
            .ok_or_else(|| SyncError::protocol("organization bundle missing currentState"))?;
        let head = VerifiedPrincipalPolicyHead {
            principal_type: cur
                .get("principalType")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            principal_id: cur
                .get("principalId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            version: cur
                .get("version")
                .and_then(Value::as_u64)
                .ok_or_else(|| SyncError::protocol("organization policy missing version"))?,
            key_epoch: cur
                .get("keyEpoch")
                .and_then(Value::as_u64)
                .ok_or_else(|| SyncError::protocol("organization policy missing keyEpoch"))?,
            key_fingerprint: cur
                .get("keyFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SyncError::protocol("organization policy missing keyFingerprint"))?
                .to_owned(),
            state_hash: cur
                .get("stateHash")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SyncError::protocol("organization policy missing stateHash"))?
                .to_owned(),
        };
        let directory =
            OrganizationDirectory::from_head_and_bundle(organization_id, head, org_bundle)?;
        let admins_head = &directory.admins;
        let admins_cur = admins_bundle
            .get("currentState")
            .ok_or_else(|| SyncError::protocol("Admins bundle missing currentState"))?;
        if admins_cur.get("principalType").and_then(Value::as_str) != Some("group")
            || admins_cur.get("principalId").and_then(Value::as_str)
                != Some(admins_head.principal_id.as_str())
        {
            return Err(unauthorized(format!(
                "Admins bundle is not for group {}",
                admins_head.principal_id
            )));
        }
        let holds_head = states(admins_bundle).any(|st| {
            st.get("version").and_then(Value::as_u64) == Some(admins_head.version)
                && st.get("keyEpoch").and_then(Value::as_u64) == Some(admins_head.key_epoch)
                && st.get("stateHash").and_then(Value::as_str)
                    == Some(admins_head.state_hash.as_str())
                && st.get("keyFingerprint").and_then(Value::as_str)
                    == Some(admins_head.key_fingerprint.as_str())
        });
        if !holds_head {
            return Err(unauthorized(format!(
                "Admins bundle {} does not hold directory head version {}",
                admins_head.principal_id, admins_head.version
            )));
        }
        Self::of_verified(directory, admins_bundle)
    }

    /// Checks any `externalAuthority` citations in `bundle` for `group_id`
    /// against this verified organization directory.
    pub(in crate::sync) fn check_group_bundle_citation(
        &self,
        group_id: &str,
        bundle: &Value,
    ) -> Result<(), SyncError> {
        if let Some(cited) = CitedAuthority::of(group_id, bundle)? {
            self.directory.check_citation(group_id, &cited, bundle)?;
            self.directory.check_current(group_id, &cited)?;
        }
        Ok(())
    }

    /// The directory that names the group.
    pub(in crate::sync) const fn directory(&self) -> &OrganizationDirectory {
        &self.directory
    }

    /// The group's states, as core's verifier takes them.
    pub(in crate::sync) const fn history(&self) -> &VerifiedPolicyAuthority {
        &self.history
    }
}

/// For each state in `bundle` (`previousStates` then `currentState`), resolves
/// the state's signer `userId` and the `identityBundleFingerprint` committed
/// for that signer in the authorizing projection (the cited `Admins` state when
/// `externalAuthority` is present, otherwise the prior state's projection, or
/// the initial state's own projection for v1).
pub(in crate::sync) fn expected_bundle_signer_identities<'a>(
    bundle: &'a Value,
    admins: Option<&'a OrganizationAdmins>,
) -> Vec<(&'a Value, &'a str, Option<&'a str>)> {
    let mut entries: Vec<(&Value, Option<&Value>)> = bundle
        .get("previousStates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|e| Some((e.get("state")?, e.get("projection"))))
        .collect();
    if let Some(cur_state) = bundle.get("currentState") {
        entries.push((cur_state, bundle.get("currentProjection")));
    }
    let mut out = Vec::with_capacity(entries.len());
    for (idx, (state, proj)) in entries.iter().enumerate() {
        let Some(uid) = state.get("signerUserId").and_then(Value::as_str) else {
            continue;
        };
        let auth_proj = if let Some(ea) = state
            .get("externalAuthority")
            .filter(|value| value.is_object())
        {
            let ea_hash = ea.get("stateHash").and_then(Value::as_str);
            let ea_ver = ea.get("version").and_then(Value::as_u64);
            admins
                .and_then(|a| a.history().as_value().get("states"))
                .and_then(Value::as_array)
                .and_then(|states| {
                    states.iter().find(|entry| {
                        entry.pointer("/head/stateHash").and_then(Value::as_str) == ea_hash
                            && entry.pointer("/head/version").and_then(Value::as_u64) == ea_ver
                    })
                })
                .and_then(|entry| entry.get("projection"))
        } else if idx > 0 {
            entries.get(idx - 1).and_then(|(_, prev)| *prev)
        } else {
            *proj
        };
        let expected_fp = auth_proj
            .and_then(Value::as_array)
            .and_then(|members| {
                members
                    .iter()
                    .find(|m| m.get("userId").and_then(Value::as_str) == Some(uid))
            })
            .and_then(|m| m.get("identityBundleFingerprint"))
            .and_then(Value::as_str);
        out.push((*state, uid, expected_fp));
    }
    out
}

fn expected(head: PrincipalHeadRef) -> ExpectedPrincipalHead {
    ExpectedPrincipalHead {
        principal_type: head.principal_type,
        principal_id: head.principal_id,
        version: head.version,
        key_epoch: head.key_epoch,
        key_fingerprint: head.key_fingerprint,
        state_hash: head.state_hash,
    }
}

fn head_json_from_policy_state(
    state: &Value,
    expected_principal_id: &str,
) -> Result<(Value, String), SyncError> {
    let version = state
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("authority state missing version"))?;
    let key_epoch = state
        .get("keyEpoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("authority state missing keyEpoch"))?;
    let state_hash = state
        .get("stateHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("authority state missing stateHash"))?;
    let key_fp = state
        .get("keyFingerprint")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("authority state missing keyFingerprint"))?;
    let head = crate::json_obj! {
        "principalType": "group",
        "principalId": expected_principal_id,
        "version": version,
        "keyEpoch": key_epoch,
        "stateHash": state_hash,
        "keyFingerprint": key_fp,
    };
    let key = format!(
        "{version}:{key_epoch}:{}:{state_hash}{key_fp}",
        state_hash.len()
    );
    Ok((head, key))
}

/// Builds a `PrincipalPolicyExternalAuthority` JSON object from a verified
/// group policy bundle (`currentState`/`currentProjection` + `previousStates`).
pub(in crate::sync) fn build_external_authority_json(
    bundle: &Value,
    expected_principal_id: &str,
) -> Result<Value, SyncError> {
    let cur_state = bundle
        .get("currentState")
        .ok_or_else(|| SyncError::protocol("authority bundle missing currentState"))?;
    let cur_proj = bundle
        .get("currentProjection")
        .ok_or_else(|| SyncError::protocol("authority bundle missing currentProjection"))?;
    let mut seen = tearleads_core::canonical::StringSet::new();
    let mut states = Vec::new();
    if let Some(prev) = bundle.get("previousStates").and_then(Value::as_array) {
        for entry in prev {
            if let (Some(st), Some(proj)) = (entry.get("state"), entry.get("projection")) {
                let (head, key) = head_json_from_policy_state(st, expected_principal_id)?;
                if seen.insert(key) {
                    states.push(crate::json_obj! { "head": head, "projection": proj });
                }
            }
        }
    }
    let (current_head, cur_key) = head_json_from_policy_state(cur_state, expected_principal_id)?;
    if seen.insert(cur_key) {
        states.push(crate::json_obj! { "head": current_head.clone(), "projection": cur_proj });
    }
    Ok(crate::json_obj! {
        "currentHead": current_head,
        "states": states,
    })
}
