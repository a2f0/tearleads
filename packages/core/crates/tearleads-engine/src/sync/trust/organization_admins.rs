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
pub use crate::sync::trust::parse::principal_policy_parse::VerifiedPolicyBundleRef;
pub(in crate::sync) use crate::sync::trust::parse::principal_policy_parse::{
    BundleSignerIdentity, PolicyBundleWire,
};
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

/// The group that a policy's states cite for signers from outside it.
pub(in crate::sync) struct CitedAuthority {
    group_id: String,
    newest_version: u64,
}

impl CitedAuthority {
    /// Reads what the states of `group_id` cite, if any of them cites a group.
    pub(in crate::sync) fn of(
        group_id: &str,
        bundle: PolicyBundleWire<'_>,
    ) -> Result<Option<Self>, SyncError> {
        let mut cited: Option<Self> = None;
        for reference in bundle.parse_state_citations(group_id)? {
            if reference.group_id == group_id {
                return Err(unauthorized(format!(
                    "group {group_id} cannot reference itself as externalAuthority"
                )));
            }
            let newest = cited.get_or_insert_with(|| Self {
                group_id: reference.group_id.to_owned(),
                newest_version: reference.version,
            });
            if newest.group_id != reference.group_id {
                return Err(unauthorized(format!(
                    "group {group_id} cites multiple externalAuthority principals"
                )));
            }
            newest.newest_version = newest.newest_version.max(reference.version);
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
        bundle: PolicyBundleWire<'_>,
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
        Self::from_head_and_bundle(
            organization_id,
            head,
            VerifiedPolicyBundleRef::from_verified(bundle),
        )
    }

    fn from_head_and_bundle(
        organization_id: &str,
        head: VerifiedPrincipalPolicyHead,
        bundle: VerifiedPolicyBundleRef<'_>,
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
            .as_wire()
            .payload_ciphertext()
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
        let founder_user_id = bundle
            .as_wire()
            .first_signer_user_id()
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
        bundle: PolicyBundleWire<'_>,
    ) -> Result<(), SyncError> {
        if cited.group_id != self.admins.principal_id {
            return Err(unauthorized(format!(
                "group {group_id} cites group {}, but the organization's Admins group is {}",
                cited.group_id, self.admins.principal_id
            )));
        }
        // A group starts with a citation of Admins, or is the founder's own. A
        // policy that someone else founded is not that of the group's organization.
        if bundle.first_state_has_external_authority() {
            Ok(())
        } else {
            self.check_founder(group_id, bundle)
        }
    }

    fn check_founder(&self, group_id: &str, bundle: PolicyBundleWire<'_>) -> Result<(), SyncError> {
        if bundle.first_signer_user_id() == Some(self.founder_user_id.as_str()) {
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
        bundle: VerifiedPolicyBundleRef<'_>,
    ) -> Result<Self, SyncError> {
        let admins = &directory.admins;
        directory.check_founder(&admins.principal_id, bundle.as_wire())?;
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
        org_bundle: VerifiedPolicyBundleRef<'_>,
        admins_bundle: VerifiedPolicyBundleRef<'_>,
    ) -> Result<Self, SyncError> {
        let head = org_bundle.as_wire().parse_current_head("organization")?;
        let directory =
            OrganizationDirectory::from_head_and_bundle(organization_id, head, org_bundle)?;
        let admins_head = &directory.admins;
        let (admins_type, admins_id) = admins_bundle
            .as_wire()
            .parse_current_principal_identity("Admins")?;
        if admins_type != Some("group") || admins_id != Some(admins_head.principal_id.as_str()) {
            return Err(unauthorized(format!(
                "Admins bundle is not for group {}",
                admins_head.principal_id
            )));
        }
        if !admins_bundle.as_wire().contains_head(admins_head) {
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
        bundle: PolicyBundleWire<'_>,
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
/// the state's signer `userId`, expected `identityBundleFingerprint`, and root-signer
/// metadata from the authorizing projection (the cited `Admins` state when
/// `externalAuthority` is present, otherwise the prior state's projection, or
/// the initial state's own projection for v1).
pub(in crate::sync) fn expected_bundle_signer_identities<'a>(
    bundle: VerifiedPolicyBundleRef<'a>,
    admins: Option<&'a OrganizationAdmins>,
) -> Vec<BundleSignerIdentity<'a>> {
    bundle.as_wire().parse_signer_identities(admins)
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

/// Builds a `PrincipalPolicyExternalAuthority` JSON object from a verified
/// group policy bundle (`currentState`/`currentProjection` + `previousStates`).
pub(in crate::sync) fn build_external_authority_json(
    bundle: VerifiedPolicyBundleRef<'_>,
    expected_principal_id: &str,
) -> Result<Value, SyncError> {
    bundle
        .as_wire()
        .build_external_authority_json(expected_principal_id)
}
