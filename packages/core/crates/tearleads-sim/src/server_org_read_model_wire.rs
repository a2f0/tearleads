//! Wire serializers for [`SimOrgReadModel`] and [`SimPolicyVersion`]
//! (`GET /organizations/:id/read-model`, `GET /principals/:type/:id/policy`,
//! and `GET /principals/:type/:id/policy/member-envelopes`).

use serde_json::{Value, json};
use tearleads_engine::admin::policy_mutations::{
    CurrentPrincipalPolicySnapshot, PrincipalHeadRef, PrincipalMemberEnvelope,
    PrincipalProjectionEntry, compute_authored_policy_head,
};
use tearleads_engine::sync::SyncError;

use crate::server_org_read_model::SimOrgReadModel;

/// One committed version of a principal policy (`organization` or `group`).
#[derive(Debug, Clone)]
pub struct SimPolicyVersion {
    /// Committed policy head reference.
    pub head: PrincipalHeadRef,
    /// Signed state JSON including `stateHash` and `signature`.
    pub state_json: Value,
    /// Encrypted payload JSON (`{ ciphertext }`).
    pub payload_json: Value,
    /// Signed projection array JSON.
    pub projection_json: Value,
    /// Signed container grants array JSON.
    pub grants_json: Value,
    /// Wrapped member envelopes array JSON.
    pub member_envelopes_json: Value,
}

impl SimPolicyVersion {
    /// Constructs a committed version from a `PutPrincipalPolicyRequest` JSON object.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the request state cannot be hashed.
    pub fn from_request(req: &Value) -> Result<Self, SyncError> {
        let head = compute_authored_policy_head(req)?;
        let mut state_json = req.get("state").cloned().unwrap_or(Value::Null);
        if let Some(obj) = state_json.as_object_mut() {
            obj.insert(
                "stateHash".to_owned(),
                Value::String(head.state_hash.clone()),
            );
        }
        Ok(Self {
            head,
            state_json,
            payload_json: req
                .get("encryptedPayload")
                .cloned()
                .unwrap_or_else(|| json!({ "ciphertext": "" })),
            projection_json: req.get("projection").cloned().unwrap_or_else(|| json!([])),
            grants_json: req.get("grants").cloned().unwrap_or_else(|| json!([])),
            member_envelopes_json: req
                .get("memberEnvelopes")
                .cloned()
                .unwrap_or_else(|| json!([])),
        })
    }

    /// Reconstructs a `PutPrincipalPolicyRequest` JSON payload for this version.
    #[must_use]
    pub fn to_request_json(&self) -> Value {
        let mut state = self.state_json.clone();
        if let Some(obj) = state.as_object_mut() {
            obj.remove("stateHash");
        }
        json!({
            "state": state,
            "encryptedPayload": self.payload_json,
            "projection": self.projection_json,
            "grants": self.grants_json,
            "memberEnvelopes": self.member_envelopes_json,
        })
    }

    pub(crate) fn verified_state_json(&self) -> Value {
        json!({
            "stateHash": self.head.state_hash,
            "version": self.head.version,
            "keyEpoch": self.head.key_epoch,
            "keyFingerprint": self.head.key_fingerprint,
            "memberCount": self.projection_json.as_array().map_or(0, Vec::len),
        })
    }

    pub(crate) fn member_envelopes_response(&self) -> Value {
        json!({
            "principalType": self.head.principal_type,
            "principalId": self.head.principal_id,
            "epoch": self.head.key_epoch,
            "stateHash": self.head.state_hash,
            "envelopes": self.member_envelopes_json,
        })
    }

    pub(crate) fn to_snapshot(&self) -> CurrentPrincipalPolicySnapshot {
        let str_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
        let projection = self
            .projection_json
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                Some(PrincipalProjectionEntry {
                    role: str_of(m, "role")?,
                    user_id: str_of(m, "userId")?,
                    identity_bundle_fingerprint: str_of(m, "identityBundleFingerprint")?,
                })
            })
            .collect();
        let member_envelopes = self
            .member_envelopes_json
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| {
                Some(PrincipalMemberEnvelope {
                    wrapped_key: str_of(e, "wrappedKey")?,
                    kem_cipher_text: str_of(e, "kemCipherText")?,
                    member_key_fingerprint: str_of(e, "memberKeyFingerprint")?,
                    user_key_epoch: e.get("userKeyEpoch")?.as_u64()?,
                    user_device_state_hash: str_of(e, "userDeviceStateHash")?,
                    user_id: str_of(e, "userId")?,
                })
            })
            .collect();
        let encapsulation_public_key = self
            .state_json
            .get("encapsulationPublicKey")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let payload_ciphertext = self
            .payload_json
            .get("ciphertext")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        CurrentPrincipalPolicySnapshot {
            head: self.head.clone(),
            encapsulation_public_key,
            payload_ciphertext,
            projection,
            grants: Vec::new(),
            member_envelopes,
        }
    }
}

impl SimOrgReadModel {
    /// Returns `true` when `user_id` is a member of `group_id` in its latest policy projection.
    #[must_use]
    pub fn is_group_member(&self, group_id: &str, user_id: &str) -> bool {
        self.chain_for("group", group_id)
            .and_then(|chain| chain.last())
            .is_some_and(|group| {
                group
                    .projection_json
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|m| m.get("userId").and_then(Value::as_str) == Some(user_id))
            })
    }

    /// Returns `true` when `user_id` is present in the current `Admins` group projection.
    #[must_use]
    pub fn is_org_admin(&self, user_id: &str) -> bool {
        self.current_admins()
            .is_some_and(|admins| self.is_group_member(&admins.head.principal_id, user_id))
    }

    /// Full v6 snapshot JSON matching `parse_org_read_model_page`, scoped to `for_user_id`.
    #[must_use]
    pub fn snapshot_json(&self, for_user_id: &str) -> Value {
        let (Some(admins), Some(members), Some(org)) = (
            self.current_admins(),
            self.current_members(),
            self.current_org(),
        ) else {
            return Value::Null;
        };
        let users_json: Vec<Value> = self
            .directory_users
            .iter()
            .map(|u| {
                json!({
                    "userId": u.user_id,
                    "signingKeyFingerprint": u.signing_key_fingerprint,
                    "encapsulationKeyFingerprint": u.encapsulation_key_fingerprint,
                    "isPersonalOrganizationOwner": u.is_personal_owner,
                    "createdAt": self.now_iso,
                    "status": "active",
                    "profileDocumentId": Value::Null,
                    "joinedAt": self.now_iso,
                    "updatedAt": self.now_iso,
                    "disabledAt": Value::Null,
                    "disabledByUserId": Value::Null,
                    "leaveRequest": Value::Null,
                    "twoFactorRequired": false,
                    "userKeyEpoch": u.user_key_epoch,
                })
            })
            .collect();
        let group_members = |p: &SimPolicyVersion| -> Vec<Value> {
            p.projection_json
                .as_array()
                .into_iter()
                .flatten()
                .map(|m| json!({ "userId": m["userId"], "role": m["role"] }))
                .collect()
        };
        json!({
            "version": 6,
            "organizationId": self.organization_id,
            "mode": "snapshot",
            "hasMore": false,
            "nextCursor": self.cursor(),
            "currentUser": { "isOrgAdmin": self.is_org_admin(for_user_id) },
            "lanes": {
                "directory": {
                    "organizationId": self.organization_id,
                    "profileDocumentId": Value::Null,
                    "users": users_json,
                },
                "groups": {
                    "organizationId": self.organization_id,
                    "memberGroupId": members.head.principal_id,
                    "groups": [
                        {
                            "organizationId": self.organization_id,
                            "groupId": admins.head.principal_id,
                            "createdAt": self.now_iso,
                            "isBuiltin": true,
                            "currentState": admins.verified_state_json(),
                        },
                        {
                            "organizationId": self.organization_id,
                            "groupId": members.head.principal_id,
                            "createdAt": self.now_iso,
                            "isBuiltin": true,
                            "currentState": members.verified_state_json(),
                        },
                    ],
                },
                "groupMemberships": {
                    "organizationId": self.organization_id,
                    "groups": [
                        {
                            "groupId": admins.head.principal_id,
                            "stateHash": admins.head.state_hash,
                            "members": group_members(admins),
                        },
                        {
                            "groupId": members.head.principal_id,
                            "stateHash": members.head.state_hash,
                            "members": group_members(members),
                        },
                    ],
                    "deletedGroupIds": [],
                },
                "grants": { "organizationId": self.organization_id, "grants": [] },
                "organizationPolicy": {
                    "organizationId": self.organization_id,
                    "currentState": org.verified_state_json(),
                },
            },
        })
    }

    /// Serves an empty delta response only when `cursor_query` matches the
    /// latest cursor exactly; stale or absent cursors receive a full v6 snapshot.
    #[must_use]
    pub fn read_model_response_json(&self, for_user_id: &str, cursor_query: Option<&str>) -> Value {
        let current = self.cursor();
        if cursor_query == Some(current.as_str()) {
            return json!({
                "version": 6,
                "organizationId": self.organization_id,
                "mode": "delta",
                "hasMore": false,
                "nextCursor": current,
                "currentUser": { "isOrgAdmin": self.is_org_admin(for_user_id) },
                "lanes": {},
            });
        }
        self.snapshot_json(for_user_id)
    }

    /// Serves `GET /principals/:type/:id/policy` (`include_payload = true`) or
    /// `GET /principals/history?grant=...` (`include_payload = false`).
    #[must_use]
    pub fn policy_page_json(
        &self,
        principal_type: &str,
        principal_id: &str,
        include_payload: bool,
        after_version: u64,
    ) -> Option<Value> {
        self.policy_page_json_capped(
            principal_type,
            principal_id,
            include_payload,
            after_version,
            None,
        )
    }

    pub(crate) fn policy_page_json_capped(
        &self,
        principal_type: &str,
        principal_id: &str,
        include_payload: bool,
        after_version: u64,
        max_version: Option<u64>,
    ) -> Option<Value> {
        let chain = self.chain_for(principal_type, principal_id)?;
        let visible: Vec<&SimPolicyVersion> = chain
            .iter()
            .filter(|v| max_version.is_none_or(|cap| v.head.version <= cap))
            .collect();
        let current = *visible.last()?;
        let previous: Vec<Value> = visible
            .get(..visible.len().saturating_sub(1))
            .unwrap_or_default()
            .iter()
            .filter(|v| v.head.version > after_version)
            .map(|v| {
                json!({
                    "state": v.state_json,
                    "projection": v.projection_json,
                    "grants": v.grants_json,
                })
            })
            .collect();
        let mut page = json!({
            "currentState": current.state_json,
            "currentProjection": current.projection_json,
            "currentGrants": current.grants_json,
            "previousStates": previous,
            "historyPage": {
                "afterVersion": after_version,
                "nextAfterVersion": Value::Null,
            },
        });
        if include_payload && let Some(obj) = page.as_object_mut() {
            obj.insert("currentPayload".to_owned(), current.payload_json.clone());
            obj.insert(
                "currentMemberEnvelopes".to_owned(),
                current.member_envelopes_response(),
            );
        }
        Some(page)
    }

    /// Serves `GET /principals/:type/:id/policy/member-envelopes?stateHash=...`.
    #[must_use]
    pub fn member_envelopes_json(
        &self,
        principal_type: &str,
        principal_id: &str,
        state_hash: &str,
    ) -> Option<Value> {
        let chain = self.chain_for(principal_type, principal_id)?;
        chain
            .iter()
            .find(|v| v.head.state_hash == state_hash)
            .map(SimPolicyVersion::member_envelopes_response)
    }
}
