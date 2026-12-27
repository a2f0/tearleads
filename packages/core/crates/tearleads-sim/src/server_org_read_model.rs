//! Simulated organization read-model v6 and founding principal policy routes
//! (`GET /organizations/:id/read-model`, `GET /organizations/:id/policy-history`,
//! `GET /principals/:type/:id/policy`, `GET /principals/history`).

use serde_json::{Value, json};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::org_read_model::apply_provisioned_read_model_snapshot;
use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::auth::register_policies::{
    BuiltPrincipalPolicy, RegistrationAuthorContext, build_founding_principal_policies,
    persist_founding_principal_policies,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::{SyncError, hex_lower};

use crate::server_http::SIM_API_ORIGIN;

/// Simulated server state for one organization's read model and founding v1
/// principal policies (`Admins`, `Members`, `Organization`).
#[derive(Debug, Clone)]
pub struct SimOrgReadModel {
    /// Owning organization identifier.
    pub organization_id: String,
    /// Founding user identifier.
    pub user_id: String,
    /// Founder root signing key SHA-256 fingerprint.
    pub signing_key_fingerprint: String,
    /// Founder root encapsulation key SHA-256 fingerprint.
    pub encapsulation_key_fingerprint: String,
    /// Founding `Admins` group policy (v1).
    pub admin_policy: BuiltPrincipalPolicy,
    /// Founding `Members` group policy (v1).
    pub member_policy: BuiltPrincipalPolicy,
    /// Founding `Organization` policy (v1).
    pub org_policy: BuiltPrincipalPolicy,
    /// Monotonic read-model cursor sequence (`>= 1`).
    pub cursor_seq: u64,
    /// Timestamp used for founding snapshot rows.
    pub now_iso: String,
}

impl SimOrgReadModel {
    /// Builds real signed founding v1 policies (`Admins`, `Members`,
    /// `Organization`) for a simulated personal organization.
    ///
    /// # Errors
    /// Returns [`SyncError`] if signing or RNG fails.
    pub fn build_founding<R: RngPort + ?Sized>(
        rng: &mut R,
        user_id: &str,
        organization_id: &str,
        root_keys: &RootKeyMaterial,
        genesis_device_state_hash: &str,
        epoch1_secret: &[u8; 32],
        now_iso: &str,
    ) -> Result<Self, SyncError> {
        let root_container_id = random_uuid_v4(rng)?;
        let org_metadata_container_id = random_uuid_v4(rng)?;
        let signing_fp = hex_lower(&sha256_bytes(&root_keys.signing_public_key));
        let enc_fp = hex_lower(&sha256_bytes(&root_keys.recovery_public_key));
        let signer_device_id = format!("signing-key:{signing_fp}");
        let ctx = RegistrationAuthorContext {
            api_origin: SIM_API_ORIGIN,
            user_id,
            organization_id,
            root_signing_public_key: &root_keys.signing_public_key,
            root_recovery_public_key: &root_keys.recovery_public_key,
            signer_signing_public_key: &root_keys.signing_public_key,
            signer_signing_secret_key: &root_keys.signing_secret_key,
            signer_key_fingerprint: &signing_fp,
            signer_device_id: &signer_device_id,
            user_device_state_hash: genesis_device_state_hash,
            user_key_epoch: 1,
            user_epoch_secret: epoch1_secret,
            signed_at: now_iso,
        };
        let (admin_policy, member_policy, org_policy) = build_founding_principal_policies(
            rng,
            &ctx,
            &root_container_id,
            &org_metadata_container_id,
        )?;
        Ok(Self {
            organization_id: organization_id.to_owned(),
            user_id: user_id.to_owned(),
            signing_key_fingerprint: signing_fp,
            encapsulation_key_fingerprint: enc_fp,
            admin_policy,
            member_policy,
            org_policy,
            cursor_seq: 1,
            now_iso: now_iso.to_owned(),
        })
    }

    /// Current URL-safe read-model cursor for this organization.
    #[must_use]
    pub fn cursor(&self) -> String {
        format!("sim-org-rm-v6_{}_{}", self.organization_id, self.cursor_seq)
    }

    /// Advances the server's read-model cursor sequence and returns the new cursor.
    pub fn advance_cursor(&mut self) -> String {
        self.cursor_seq = self.cursor_seq.saturating_add(1);
        self.cursor()
    }

    /// Full v6 snapshot JSON matching `parse_org_read_model_page`.
    #[must_use]
    pub fn snapshot_json(&self) -> Value {
        json!({
            "version": 6,
            "organizationId": self.organization_id,
            "mode": "snapshot",
            "hasMore": false,
            "nextCursor": self.cursor(),
            "currentUser": { "isOrgAdmin": true },
            "lanes": {
                "directory": {
                    "organizationId": self.organization_id,
                    "profileDocumentId": Value::Null,
                    "users": [{
                        "userId": self.user_id,
                        "signingKeyFingerprint": self.signing_key_fingerprint,
                        "encapsulationKeyFingerprint": self.encapsulation_key_fingerprint,
                        "isPersonalOrganizationOwner": true,
                        "createdAt": self.now_iso,
                        "status": "active",
                        "profileDocumentId": Value::Null,
                        "joinedAt": self.now_iso,
                        "updatedAt": self.now_iso,
                        "disabledAt": Value::Null,
                        "disabledByUserId": Value::Null,
                        "leaveRequest": Value::Null,
                        "twoFactorRequired": false,
                        "userKeyEpoch": 1,
                    }],
                },
                "groups": {
                    "organizationId": self.organization_id,
                    "memberGroupId": self.member_policy.principal_id,
                    "groups": [
                        {
                            "organizationId": self.organization_id,
                            "groupId": self.admin_policy.principal_id,
                            "createdAt": self.now_iso,
                            "isBuiltin": true,
                            "currentState": verified_state_json(&self.admin_policy),
                        },
                        {
                            "organizationId": self.organization_id,
                            "groupId": self.member_policy.principal_id,
                            "createdAt": self.now_iso,
                            "isBuiltin": true,
                            "currentState": verified_state_json(&self.member_policy),
                        },
                    ],
                },
                "groupMemberships": {
                    "organizationId": self.organization_id,
                    "groups": [
                        {
                            "groupId": self.admin_policy.principal_id,
                            "stateHash": self.admin_policy.state_hash,
                            "members": [{ "userId": self.user_id, "role": "admin" }],
                        },
                        {
                            "groupId": self.member_policy.principal_id,
                            "stateHash": self.member_policy.state_hash,
                            "members": [{ "userId": self.user_id, "role": "admin" }],
                        },
                    ],
                    "deletedGroupIds": [],
                },
                "grants": {
                    "organizationId": self.organization_id,
                    "grants": [],
                },
                "organizationPolicy": {
                    "organizationId": self.organization_id,
                    "currentState": verified_state_json(&self.org_policy),
                },
            },
        })
    }

    /// Serves a delta response when `cursor_query` carries a known cursor prefix,
    /// or a full v6 snapshot otherwise.
    #[must_use]
    pub fn read_model_response_json(&self, cursor_query: Option<&str>) -> Value {
        let prefix = format!("sim-org-rm-v6_{}_", self.organization_id);
        if cursor_query.is_some_and(|cursor| cursor.starts_with(&prefix)) {
            return json!({
                "version": 6,
                "organizationId": self.organization_id,
                "mode": "delta",
                "hasMore": false,
                "nextCursor": self.cursor(),
                "currentUser": { "isOrgAdmin": true },
                "lanes": {},
            });
        }
        self.snapshot_json()
    }

    /// Serves `GET /principals/:type/:id/policy` (`include_payload = true`) or
    /// `GET /principals/history?grant=...` (`include_payload = false`).
    #[must_use]
    pub fn policy_page_json(
        &self,
        principal_type: &str,
        principal_id: &str,
        include_payload: bool,
    ) -> Option<Value> {
        let policy = [&self.org_policy, &self.admin_policy, &self.member_policy]
            .into_iter()
            .find(|p| p.principal_type == principal_type && p.principal_id == principal_id)?;
        let mut page = json!({
            "currentState": policy.state_json,
            "currentProjection": policy.projection_json,
            "currentGrants": policy.grants_json,
            "previousStates": [],
            "historyPage": {
                "afterVersion": 0,
                "nextAfterVersion": Value::Null,
            },
        });
        if include_payload && let Some(obj) = page.as_object_mut() {
            obj.insert("currentPayload".to_owned(), policy.payload_json.clone());
            obj.insert(
                "currentMemberEnvelopes".to_owned(),
                json!({
                    "principalType": policy.principal_type,
                    "principalId": policy.principal_id,
                    "epoch": 1,
                    "stateHash": policy.state_hash,
                    "envelopes": policy.member_envelopes_json,
                }),
            );
        }
        Some(page)
    }

    /// Serves `GET /organizations/:id/policy-history?stateHash=...&beforeVersion=...`.
    #[must_use]
    pub fn policy_history_page_json(
        &self,
        state_hash: &str,
        before_version: Option<u64>,
    ) -> Option<Value> {
        if state_hash != self.org_policy.state_hash {
            return None;
        }
        let bv = before_version.unwrap_or(2);
        Some(json!({
            "organizationId": self.organization_id,
            "stateHash": self.org_policy.state_hash,
            "beforeVersion": bv,
            "nextBeforeVersion": Value::Null,
            "evidence": {
                "organization": {
                    "head": self.org_policy.referenced_head_json(),
                    "grant": grant_token(&self.org_policy),
                },
                "organizationPayloads": [{
                    "reference": self.org_policy.referenced_head_json(),
                    "payload": self.org_policy.payload_json,
                }],
                "groups": [
                    {
                        "head": self.admin_policy.referenced_head_json(),
                        "grant": grant_token(&self.admin_policy),
                    },
                    {
                        "head": self.member_policy.referenced_head_json(),
                        "grant": grant_token(&self.member_policy),
                    },
                ],
            },
        }))
    }

    /// Serves `GET /principals/history?grant=...` for a grant token issued by
    /// [`Self::policy_history_page_json`].
    #[must_use]
    pub fn projection_history_page_json(&self, grant: &str) -> Option<Value> {
        let rest = grant.strip_prefix("sim-grant_")?;
        let (principal_type, principal_id) = rest.split_once('_')?;
        self.policy_page_json(principal_type, principal_id, false)
    }

    /// Persists the founding v1 policies and v6 read-model snapshot into a
    /// genesis device's SQLite database (mirroring `POST /auth/register`).
    ///
    /// # Errors
    /// Returns [`SyncError`] if persistence fails.
    pub fn persist_in_db<S: StoragePort + ?Sized>(&self, db: &mut S) -> Result<(), SyncError> {
        persist_founding_principal_policies(
            db,
            &self.organization_id,
            &[&self.admin_policy, &self.member_policy, &self.org_policy],
            &self.now_iso,
        )?;
        let snapshot = self.snapshot_json();
        let _ = apply_provisioned_read_model_snapshot(
            db,
            &self.organization_id,
            &self.user_id,
            &snapshot,
            &self.now_iso,
        )?;
        Ok(())
    }
}

fn verified_state_json(policy: &BuiltPrincipalPolicy) -> Value {
    json!({
        "stateHash": policy.state_hash,
        "version": 1,
        "keyEpoch": 1,
        "keyFingerprint": policy.key_fingerprint,
        "memberCount": 1,
    })
}

fn grant_token(policy: &BuiltPrincipalPolicy) -> String {
    format!(
        "sim-grant_{}_{}",
        policy.principal_type, policy.principal_id
    )
}
