//! Wire-JSON boundary types and parsers for organization usage, pending blob
//! deletions, memberships/roster, leave requests, replacements, and org creation.

use serde_json::Value;
use tearleads_client::repos::org_ops::OrganizationProvisioningAttempt;

use crate::admin::org_create::CreateOrganizationResponse;
use crate::admin::org_grants::{OrganizationMembership, OrganizationRosterUser};
use crate::admin::org_leave::{OrganizationLeaveMembersHead, OrganizationLeaveRequest};
use crate::admin::org_replacement::OrganizationReplacementAuthorization;
use crate::admin::org_usage::{
    ALL_DOCUMENT_USAGE_CATEGORIES, OrganizationBlobDataUsage, OrganizationDataUsage,
    OrganizationDocumentDataUsage, OrganizationDocumentUsageCategory,
    OrganizationDocumentUsageCategoryBreakdown,
};
use crate::admin::pending_blobs::{
    PendingBlobDeletion, PendingBlobDeletionStatus, PendingBlobDeletionsPage,
};
use crate::admin::wire::{
    opt_str, req_array, req_bool, req_non_empty_str, req_obj, req_str, req_u64,
};
use crate::sync::{SyncError, is_sha256_hex};

/// Unverified `POST /containers/{id}/share` request JSON payload.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct ShareContainerRequestWire<'a>(&'a Value);

impl<'a> ShareContainerRequestWire<'a> {
    /// Exposes the underlying wire request JSON for HTTP submission.
    #[must_use]
    pub const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Wraps a raw JSON request body for `POST /containers/{id}/share`.
    #[must_use]
    pub const fn from_wire(body: &'a Value) -> Self {
        Self(body)
    }
}

/// Unverified `POST /organizations` HTTP response JSON body.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct CreateOrgResponseWire<'a>(&'a Value);

impl<'a> CreateOrgResponseWire<'a> {
    /// Parses and structurally validates a `POST /organizations` response payload.
    pub(in crate::admin) fn parse_response(self) -> Result<CreateOrganizationResponse, SyncError> {
        let ctx = "create_organization_response";
        let root = req_obj(self.0, ctx)?;
        let root_bundle_digest = req_non_empty_str(root, "rootBundleDigest", ctx)?;
        if !is_sha256_hex(&root_bundle_digest) {
            return Err(SyncError::protocol(
                "create_organization_response rootBundleDigest must be 64-char hex",
            ));
        }
        let replacement_authorization = match root.get("replacementAuthorization") {
            None | Some(Value::Null) => None,
            Some(v) => Some(OrganizationReplacementAuthorization::from_json(v)?),
        };
        let _ = opt_str(root, "organizationProfileDocumentId", ctx)?;
        Ok(CreateOrganizationResponse {
            organization_id: req_non_empty_str(root, "organizationId", ctx)?,
            user_id: req_non_empty_str(root, "userId", ctx)?,
            root_container_id: req_non_empty_str(root, "rootContainerId", ctx)?,
            root_metadata_document_id: req_non_empty_str(root, "rootMetadataDocumentId", ctx)?,
            root_metadata_access_epoch: req_u64(root, "rootMetadataAccessEpoch", ctx)?,
            root_metadata_access_state_hash: req_non_empty_str(
                root,
                "rootMetadataAccessStateHash",
                ctx,
            )?,
            root_bundle_digest,
            organization_metadata_container_id: req_non_empty_str(
                root,
                "organizationMetadataContainerId",
                ctx,
            )?,
            replacement_authorization,
            raw: self.0.clone(),
        })
    }

    /// Wraps an unverified `POST /organizations` response body.
    #[must_use]
    pub(in crate::admin) const fn from_wire(body: &'a Value) -> Self {
        Self(body)
    }
}

/// Borrowed organization provisioning request JSON (from caller or SQLite attempt).
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::admin) struct ProvisioningAttemptBodyWire<'a>(&'a Value);

impl<'a> ProvisioningAttemptBodyWire<'a> {
    /// The user key fingerprint that the founding Admins group's secret is wrapped for.
    #[must_use]
    pub(in crate::admin) fn founder_key(self) -> Option<&'a str> {
        self.0
            .pointer(
                "/initialAdminGroup/initialGroupPolicy/memberEnvelopes/0/memberKeyFingerprint",
            )?
            .as_str()
    }

    /// Validates that the persisted attempt JSON matches `attempt`'s IDs.
    pub(in crate::admin) fn validate_matches(
        self,
        attempt: &OrganizationProvisioningAttempt,
    ) -> Result<(), SyncError> {
        let obj = req_obj(self.0, "provisioning_attempt")?;
        let org_id = req_non_empty_str(obj, "organizationId", "provisioning_attempt")?;
        let root_id = req_non_empty_str(obj, "rootContainerId", "provisioning_attempt")?;
        let user_id = req_non_empty_str(obj, "userId", "provisioning_attempt")?;
        if org_id != attempt.organization_id
            || root_id != attempt.root_container_id
            || user_id != attempt.user_id
        {
            return Err(SyncError::protocol(
                "stored organization provisioning attempt is inconsistent",
            ));
        }
        Ok(())
    }

    /// Wraps a raw provisioning request body JSON value.
    #[must_use]
    pub(in crate::admin) const fn from_body(body: &'a Value) -> Self {
        Self(body)
    }
}

/// Parses and validates an `OrganizationDataUsageResponse` wire payload,
/// verifying all four unique categories and exact total sums.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any field, category set, or sum invariant fails.
pub fn parse_organization_data_usage(value: &Value) -> Result<OrganizationDataUsage, SyncError> {
    let ctx = "org_data_usage";
    let root = req_obj(value, ctx)?;
    let organization_id = req_non_empty_str(root, "organizationId", ctx)?;
    let blobs_obj = req_obj(
        root.get("blobs")
            .ok_or_else(|| SyncError::protocol("org_data_usage missing blobs"))?,
        "org_data_usage.blobs",
    )?;
    let blobs = OrganizationBlobDataUsage {
        blob_count: req_u64(blobs_obj, "blobCount", "org_data_usage.blobs")?,
        byte_length: req_u64(blobs_obj, "byteLength", "org_data_usage.blobs")?,
    };
    let docs_obj = req_obj(
        root.get("documents")
            .ok_or_else(|| SyncError::protocol("org_data_usage missing documents"))?,
        "org_data_usage.documents",
    )?;
    let breakdown_arr = req_array(docs_obj, "breakdown", "org_data_usage.documents")?;
    if breakdown_arr.len() != ALL_DOCUMENT_USAGE_CATEGORIES.len() {
        return Err(SyncError::Protocol(format!(
            "org_data_usage breakdown must have {} entries",
            ALL_DOCUMENT_USAGE_CATEGORIES.len()
        )));
    }
    let mut seen = [false; 4];
    let mut breakdown = Vec::with_capacity(breakdown_arr.len());
    let mut sum_bytes = 0_u128;
    let mut sum_docs = 0_u128;
    let mut sum_updates = 0_u128;
    for item in breakdown_arr {
        let entry = req_obj(item, "org_data_usage.breakdown")?;
        let raw_cat = req_str(entry, "category", "org_data_usage.breakdown")?;
        let category = OrganizationDocumentUsageCategory::parse(&raw_cat).ok_or_else(|| {
            SyncError::Protocol(format!("unknown document usage category '{raw_cat}'"))
        })?;
        let Some(slot) = seen.get_mut(category as usize) else {
            return Err(SyncError::Protocol(format!(
                "unknown document usage category '{raw_cat}'"
            )));
        };
        if *slot {
            return Err(SyncError::Protocol(format!(
                "duplicate document usage category '{raw_cat}'"
            )));
        }
        *slot = true;
        let byte_length = req_u64(entry, "byteLength", "org_data_usage.breakdown")?;
        let document_count = req_u64(entry, "documentCount", "org_data_usage.breakdown")?;
        let update_count = req_u64(entry, "updateCount", "org_data_usage.breakdown")?;
        sum_bytes += u128::from(byte_length);
        sum_docs += u128::from(document_count);
        sum_updates += u128::from(update_count);
        breakdown.push(OrganizationDocumentUsageCategoryBreakdown {
            category,
            byte_length,
            document_count,
            update_count,
        });
    }
    let doc_bytes = req_u64(docs_obj, "byteLength", "org_data_usage.documents")?;
    let doc_count = req_u64(docs_obj, "documentCount", "org_data_usage.documents")?;
    let update_count = req_u64(docs_obj, "updateCount", "org_data_usage.documents")?;
    if u128::from(doc_bytes) != sum_bytes
        || u128::from(doc_count) != sum_docs
        || u128::from(update_count) != sum_updates
    {
        return Err(SyncError::protocol(
            "organization document usage totals do not match breakdown sums",
        ));
    }
    let total_byte_length = req_u64(root, "totalByteLength", ctx)?;
    if u128::from(total_byte_length) != u128::from(doc_bytes) + u128::from(blobs.byte_length) {
        return Err(SyncError::protocol(
            "organization totalByteLength does not equal documents + blobs byteLength",
        ));
    }
    Ok(OrganizationDataUsage {
        organization_id,
        blobs,
        documents: OrganizationDocumentDataUsage {
            breakdown,
            byte_length: doc_bytes,
            document_count: doc_count,
            update_count,
        },
        total_byte_length,
    })
}

/// Parses a `GET /organizations/{id}/blobs/pending-deletion` response page.
pub(crate) fn parse_pending_blob_deletions_page(
    value: &Value,
) -> Result<PendingBlobDeletionsPage, SyncError> {
    let ctx = "pending_blob_deletions";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "blobs", ctx)?;
    let mut blobs = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = req_obj(item, "pending_blob_deletions.item")?;
        let raw_status = req_str(obj, "status", ctx)?;
        let status = PendingBlobDeletionStatus::parse(&raw_status).ok_or_else(|| {
            SyncError::Protocol(format!(
                "invalid pending blob deletion status '{raw_status}'"
            ))
        })?;
        blobs.push(PendingBlobDeletion {
            blob_id: req_non_empty_str(obj, "blobId", ctx)?,
            organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
            byte_length: req_u64(obj, "byteLength", ctx)?,
            status,
            dereferenced_at: opt_str(obj, "dereferencedAt", ctx)?,
            eligible_after: opt_str(obj, "eligibleAfter", ctx)?,
            reclaim_attempted_at: opt_str(obj, "reclaimAttemptedAt", ctx)?,
            pruned_at: opt_str(obj, "prunedAt", ctx)?,
            object_delete_attempted_at: opt_str(obj, "objectDeleteAttemptedAt", ctx)?,
        });
    }
    let next_after_id = opt_str(root, "nextAfterId", ctx)?;
    Ok(PendingBlobDeletionsPage {
        blobs,
        next_after_id,
    })
}

/// Parses one organization membership JSON object.
#[inline(never)]
pub(in crate::admin) fn parse_membership(
    value: &Value,
) -> Result<OrganizationMembership, SyncError> {
    let ctx = "organization_membership";
    let obj = req_obj(value, ctx)?;
    Ok(OrganizationMembership {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        is_personal_organization_owner: req_bool(obj, "isPersonalOrganizationOwner", ctx)?,
        sync_paused: req_bool(obj, "syncPaused", ctx)?,
        leave_requested_at: opt_str(obj, "leaveRequestedAt", ctx)?,
    })
}

/// Parses one organization roster user JSON object.
pub(in crate::admin) fn parse_roster_user(
    value: &Value,
) -> Result<OrganizationRosterUser, SyncError> {
    let ctx = "organization_roster_user";
    let obj = req_obj(value, ctx)?;
    let status = req_str(obj, "status", ctx)?;
    if status != "active" && status != "disabled" {
        return Err(SyncError::Protocol(format!(
            "invalid roster status '{status}'"
        )));
    }
    let leave_request = match obj.get("leaveRequest") {
        None | Some(Value::Null) => None,
        Some(v) => Some(OrganizationLeaveRequest::from_json(v)?),
    };
    Ok(OrganizationRosterUser {
        user_id: req_non_empty_str(obj, "userId", ctx)?,
        status,
        is_personal_organization_owner: req_bool(obj, "isPersonalOrganizationOwner", ctx)?,
        is_self: req_bool(obj, "isSelf", ctx)?,
        two_factor_required: req_bool(obj, "twoFactorRequired", ctx)?,
        signing_key_fingerprint: req_str(obj, "signingKeyFingerprint", ctx)?,
        encapsulation_key_fingerprint: req_str(obj, "encapsulationKeyFingerprint", ctx)?,
        profile_document_id: opt_str(obj, "profileDocumentId", ctx)?,
        leave_request,
        created_at: req_str(obj, "createdAt", ctx)?,
        joined_at: req_str(obj, "joinedAt", ctx)?,
        updated_at: req_str(obj, "updatedAt", ctx)?,
        disabled_at: opt_str(obj, "disabledAt", ctx)?,
        disabled_by_user_id: opt_str(obj, "disabledByUserId", ctx)?,
    })
}

impl OrganizationLeaveRequest {
    /// Parses a wire `OrganizationLeaveRequest` JSON object.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any field is missing or malformed.
    pub fn from_json(value: &Value) -> Result<Self, SyncError> {
        let ctx = "organization_leave_request";
        let obj = req_obj(value, ctx)?;
        let mh_val = obj
            .get("membersHead")
            .ok_or_else(|| SyncError::protocol("leave request missing membersHead"))?;
        let mh = req_obj(mh_val, "organization_leave_request.membersHead")?;
        let fp = req_non_empty_str(obj, "signerKeyFingerprint", ctx)?;
        if !is_sha256_hex(&fp) {
            return Err(SyncError::protocol(
                "leave request signerKeyFingerprint must be 64-hex",
            ));
        }
        let version = req_u64(mh, "version", ctx)?;
        let key_epoch = req_u64(mh, "keyEpoch", ctx)?;
        if version < 1 || key_epoch < 1 {
            return Err(SyncError::protocol(
                "leave request membersHead version and keyEpoch must be >= 1",
            ));
        }
        let mh_state_hash = req_non_empty_str(mh, "stateHash", ctx)?;
        let mh_key_fp = req_non_empty_str(mh, "keyFingerprint", ctx)?;
        if !is_sha256_hex(&mh_state_hash) || !is_sha256_hex(&mh_key_fp) {
            return Err(SyncError::protocol(
                "leave request membersHead stateHash and keyFingerprint must be 64-hex",
            ));
        }
        Ok(Self {
            organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
            user_id: req_non_empty_str(obj, "userId", ctx)?,
            requested_at: req_non_empty_str(obj, "requestedAt", ctx)?,
            members_head: OrganizationLeaveMembersHead {
                principal_id: req_non_empty_str(mh, "principalId", ctx)?,
                version,
                key_epoch,
                state_hash: mh_state_hash,
                key_fingerprint: mh_key_fp,
            },
            signer_device_id: req_non_empty_str(obj, "signerDeviceId", ctx)?,
            signer_key_fingerprint: fp,
            signature: req_non_empty_str(obj, "signature", ctx)?,
        })
    }
}

impl OrganizationReplacementAuthorization {
    /// Parses wire JSON into [`OrganizationReplacementAuthorization`].
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any required field is absent or malformed.
    pub fn from_json(value: &Value) -> Result<Self, SyncError> {
        let ctx = "replacement_authorization";
        let obj = req_obj(value, ctx)?;
        Ok(Self {
            replaces_organization_id: req_non_empty_str(obj, "replacesOrganizationId", ctx)?,
            organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
            root_container_id: req_non_empty_str(obj, "rootContainerId", ctx)?,
            user_id: req_non_empty_str(obj, "userId", ctx)?,
            organization_state_hash: req_non_empty_str(obj, "organizationStateHash", ctx)?,
            admin_group_id: req_non_empty_str(obj, "adminGroupId", ctx)?,
            admin_group_state_hash: req_non_empty_str(obj, "adminGroupStateHash", ctx)?,
            member_group_id: req_non_empty_str(obj, "memberGroupId", ctx)?,
            member_group_state_hash: req_non_empty_str(obj, "memberGroupStateHash", ctx)?,
            root_manifest_hash: req_non_empty_str(obj, "rootManifestHash", ctx)?,
            root_metadata_document_id: req_non_empty_str(obj, "rootMetadataDocumentId", ctx)?,
            signer_device_id: req_non_empty_str(obj, "signerDeviceId", ctx)?,
            signer_key_fingerprint: req_non_empty_str(obj, "signerKeyFingerprint", ctx)?,
            signature: req_non_empty_str(obj, "signature", ctx)?,
        })
    }
}

#[cfg(test)]
#[path = "org_parse_tests.rs"]
mod tests;
