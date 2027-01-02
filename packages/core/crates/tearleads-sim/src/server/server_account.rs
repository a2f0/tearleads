//! Identity, device-chain, and membership routes of the simulated API.
//!
//! The server stores and serves the links that devices sign. It computes the
//! head hash with the production state reader, but leaves signatures and chain
//! rules to the devices, which verify every link they read.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ML_DSA87_PUBLIC_KEY_BYTES;
use tearleads_engine::sync::device_chain::USER_DEVICE_CHAIN_PAGE_LIMIT;
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};

use crate::error::SimError;
use crate::server_http::{audit_org_access, json_response};
use crate::server_org_policy_routes::{commit_group_policy, sync_org_directory_on_device_state};
use crate::server_refusals::refusal;
use crate::server_types::{SimServer, sign_sim_root_identity_pop};

/// Device chain of one user.
#[derive(Debug, Clone, Default)]
pub(crate) struct SimDeviceChain {
    pub(crate) links: Vec<Value>,
    head: Value,
    key_envelopes: Value,
    sealed_user_keyring: Value,
}

/// One user's published identity, device chain, and memberships.
#[derive(Debug, Clone, Default)]
pub struct SimAccount {
    pub(crate) identity: Value,
    pub(crate) chain: SimDeviceChain,
    memberships: Vec<Value>,
}

impl SimAccount {
    /// Revision of the membership list, as the real API's opaque token.
    pub(crate) fn memberships_revision(&self) -> String {
        hex_lower(&sha256_bytes(
            Value::Array(self.memberships.clone())
                .to_string()
                .as_bytes(),
        ))
    }
}

/// Accounts by user ID.
pub type SimAccounts = BTreeMap<String, SimAccount>;

impl SimServer {
    /// Registers `user_id` with its root keys and personal organization.
    ///
    /// # Errors
    /// Returns [`SimError`] if signing `rootIdentityPop` fails.
    pub fn register_account(
        &mut self,
        user_id: &str,
        organization_id: &str,
        signing_public_key: &[u8],
        signing_secret_key: Option<&[u8]>,
        recovery_public_key: &[u8],
    ) -> Result<(), SimError> {
        let signing_fp = if signing_public_key.len() == ML_DSA87_PUBLIC_KEY_BYTES {
            self.register_signing_key(user_id, signing_public_key)
        } else {
            hex_lower(&sha256_bytes(signing_public_key))
        };
        let mut identity = json!({
            "userId": user_id,
            "signingPublicKey": encode_canonical_base64(signing_public_key),
            "signingKeyFingerprint": signing_fp,
            "encapsulationPublicKey": encode_canonical_base64(recovery_public_key),
            "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(recovery_public_key)),
        });
        if let Some(sk) = signing_secret_key {
            let pop_val =
                sign_sim_root_identity_pop(user_id, signing_public_key, sk, recovery_public_key)?;
            if let Some(obj) = identity.as_object_mut() {
                obj.insert("rootIdentityPop".to_owned(), pop_val);
            }
        }
        self.accounts.insert(
            user_id.to_owned(),
            SimAccount {
                identity,
                chain: SimDeviceChain::default(),
                memberships: vec![json!({
                    "organizationId": organization_id,
                    "isPersonalOrganizationOwner": true,
                    "syncPaused": false,
                    "leaveRequestedAt": Value::Null,
                })],
            },
        );
        Ok(())
    }

    /// Returns the personal/first organization ID and current device-chain head
    /// for `user_id`, for inclusion in `POST /auth/verify` responses.
    pub(crate) fn account_auth_metadata(&self, user_id: &str) -> (Option<String>, Option<Value>) {
        let Some(account) = self.accounts.get(user_id) else {
            return (None, None);
        };
        let org_id = account
            .memberships
            .first()
            .and_then(|m| m.get("organizationId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let head = (!account.chain.head.is_null()).then(|| account.chain.head.clone());
        (org_id, head)
    }

    /// Opens a session for `user_id`, standing in for the sign-in exchange.
    pub fn open_session(&mut self, user_id: &str) -> String {
        let token = format!("sim-tok-{}", self.alloc_seq());
        self.sessions.insert(token.clone(), user_id.to_owned());
        token
    }

    /// Returns whether `user_id` holds a membership in `organization_id`.
    pub(crate) fn has_active_org_membership(&self, user_id: &str, organization_id: &str) -> bool {
        self.accounts.get(user_id).is_some_and(|account| {
            account
                .memberships
                .iter()
                .any(|m| m.get("organizationId").and_then(Value::as_str) == Some(organization_id))
        })
    }

    /// Adds a non-personal organization membership for `user_id` if not already present.
    pub fn add_org_membership(&mut self, user_id: &str, organization_id: &str) {
        if let Some(account) = self.accounts.get_mut(user_id)
            && !account
                .memberships
                .iter()
                .any(|m| m.get("organizationId").and_then(Value::as_str) == Some(organization_id))
        {
            account.memberships.push(json!({
                "organizationId": organization_id,
                "isPersonalOrganizationOwner": false,
                "syncPaused": false,
                "leaveRequestedAt": Value::Null,
            }));
        }
    }

    /// Toggles `syncPaused` on `user_id`'s membership in `organization_id` and
    /// optionally updates `isPersonalOrganizationOwner` (pauses on shared
    /// organizations propagate from the server to all devices).
    pub fn set_membership_sync_paused(
        &mut self,
        user_id: &str,
        organization_id: &str,
        paused: bool,
        is_personal_owner: bool,
    ) {
        if let Some(account) = self.accounts.get_mut(user_id) {
            for membership in &mut account.memberships {
                if membership.get("organizationId").and_then(Value::as_str) == Some(organization_id)
                    && let Some(obj) = membership.as_object_mut()
                {
                    obj.insert("syncPaused".to_owned(), Value::Bool(paused));
                    obj.insert(
                        "isPersonalOrganizationOwner".to_owned(),
                        Value::Bool(is_personal_owner),
                    );
                }
            }
        }
    }

    /// Returns the latest committed `(version, state_hash)` of `user_id`'s device chain.
    pub(crate) fn account_chain_head(&self, user_id: &str) -> Option<(i64, String)> {
        let head = &self.accounts.get(user_id)?.chain.head;
        let ver = head.get("version")?.as_i64()?;
        let hash = head.get("stateHash")?.as_str()?.to_owned();
        Some((ver, hash))
    }

    /// Advances the server's read-model cursor for `organization_id` and returns
    /// the new cursor, if the organization is registered.
    pub fn advance_org_read_model_cursor(&mut self, organization_id: &str) -> Option<String> {
        self.org_read_models
            .get_mut(organization_id)
            .map(crate::server_org_read_model::SimOrgReadModel::advance_cursor)
    }
}

/// Answers the routes of this module, or `None` for any other.
pub(crate) fn handle_account_route(
    srv: &mut SimServer,
    device_id: &str,
    user_id: &str,
    req: &HttpRequest,
    path: &str,
    now_iso: &str,
) -> Option<HttpResponse> {
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    if req.method == HttpMethod::Put && pathname == "/auth/device-state" {
        let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
        return Some(commit_device_state(srv, user_id, &body));
    }
    if req.method == HttpMethod::Put
        && let Some(rest) = pathname.strip_prefix("/organizations/")
        && let Some((org_id, group_rest)) = rest.split_once("/groups/")
        && let Some(group_id) = group_rest.strip_suffix("/policy-commit")
    {
        return Some(commit_group_policy(
            srv, device_id, user_id, org_id, group_id, req, now_iso,
        ));
    }
    if req.method != HttpMethod::Get {
        return None;
    }
    if let Some(subject) = pathname.strip_prefix("/auth/user-identity/") {
        if let Some(rem) = srv.faults.transient_503_user_identity.get_mut(subject)
            && *rem > 0
        {
            *rem -= 1;
            return Some(json_response(503, &json!({ "error": "unavailable" })));
        }
        if let Some(account) = srv.accounts.get(subject) {
            return Some(json_response(200, &account.identity));
        }
        // Mirror Postgres rejecting malformed non-UUID syntax with 500 rather than 404.
        if !is_uuid(subject) {
            return Some(json_response(500, &json!({ "error": "invalid uuid" })));
        }
        return Some(not_found());
    }
    if let Some(subject) = pathname.strip_prefix("/auth/device-states/") {
        if !is_uuid(subject) {
            return Some(refusal(400, "Invalid request"));
        }
        return Some(list_device_states(srv, subject, query));
    }
    if let Some(resp) = handle_org_and_principal_get(srv, device_id, user_id, pathname, query) {
        return Some(resp);
    }
    let account = srv.accounts.get(user_id)?;
    match pathname {
        "/auth/device-state/keys" => Some(json_response(
            200,
            &json!({
                "head": account.chain.head,
                "keyEnvelopes": account.chain.key_envelopes,
                "sealedUserKeyring": account.chain.sealed_user_keyring,
            }),
        )),
        "/organization-memberships" => Some(json_response(
            200,
            &json!({
                "memberships": account.memberships,
                "revision": account.memberships_revision(),
            }),
        )),
        _ => None,
    }
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix(&format!("{key}=")))
        .filter(|val| !val.is_empty())
}

fn handle_org_and_principal_get(
    srv: &mut SimServer,
    device_id: &str,
    user_id: &str,
    pathname: &str,
    query: &str,
) -> Option<HttpResponse> {
    if let Some(rest) = pathname.strip_prefix("/organizations/") {
        if let Some(org_id) = rest.strip_suffix("/read-model") {
            audit_org_access(srv, device_id, org_id);
            if !srv.has_active_org_membership(user_id, org_id) {
                return Some(json_response(
                    403,
                    &json!({ "error": "organization access denied" }),
                ));
            }
            let cursor = query_param(query, "cursor");
            return Some(
                srv.org_read_models
                    .get(org_id)
                    .map_or_else(not_found, |rm| {
                        json_response(200, &rm.read_model_response_json(user_id, cursor))
                    }),
            );
        }
        if let Some(org_id) = rest.strip_suffix("/policy-history") {
            audit_org_access(srv, device_id, org_id);
            if !srv.has_active_org_membership(user_id, org_id) {
                return Some(json_response(
                    403,
                    &json!({ "error": "organization access denied" }),
                ));
            }
            let state_hash = query_param(query, "stateHash").unwrap_or("");
            let before_version = query_param(query, "beforeVersion").and_then(|v| v.parse().ok());
            return Some(
                srv.org_read_models
                    .get(org_id)
                    .and_then(|rm| rm.policy_history_page_json(state_hash, before_version))
                    .map_or_else(not_found, |body| json_response(200, &body)),
            );
        }
    }
    if pathname == "/principals/history" {
        let grant = query_param(query, "grant").unwrap_or("");
        return Some(
            srv.org_read_models
                .values()
                .find_map(|rm| rm.projection_history_page_json(grant))
                .map_or_else(not_found, |body| json_response(200, &body)),
        );
    }
    if let Some(rest) = pathname.strip_prefix("/principals/") {
        if let Some(trimmed) = rest.strip_suffix("/policy/member-envelopes")
            && let Some((principal_type, principal_id)) = trimmed.split_once('/')
        {
            let state_hash = query_param(query, "stateHash").unwrap_or("");
            return Some(
                srv.org_read_models
                    .values()
                    .find_map(|rm| {
                        rm.member_envelopes_json(principal_type, principal_id, state_hash)
                    })
                    .map_or_else(not_found, |body| json_response(200, &body)),
            );
        }
        if let Some(trimmed) = rest.strip_suffix("/policy")
            && let Some((principal_type, principal_id)) = trimmed.split_once('/')
        {
            let after_version = query_param(query, "afterVersion")
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            return Some(
                srv.org_read_models
                    .values()
                    .find_map(|rm| {
                        rm.policy_page_json(principal_type, principal_id, true, after_version)
                    })
                    .map_or_else(not_found, |body| json_response(200, &body)),
            );
        }
    }
    None
}

fn is_uuid(id: &str) -> bool {
    id.len() == 36 && id.bytes().filter(|&byte| byte == b'-').count() == 4
}

fn not_found() -> HttpResponse {
    json_response(404, &json!({ "code": "not_found", "error": "not found" }))
}

fn list_device_states(srv: &SimServer, subject: &str, query: &str) -> HttpResponse {
    let Some(account) = srv.accounts.get(subject) else {
        return not_found();
    };
    let after = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("afterVersion="))
        .and_then(|version| version.parse().ok())
        .unwrap_or(0);
    let links: Vec<&Value> = account
        .chain
        .links
        .iter()
        .skip(after)
        .take(USER_DEVICE_CHAIN_PAGE_LIMIT)
        .collect();
    json_response(200, &json!({ "head": account.chain.head, "links": links }))
}

/// Stores the next state of a user's device chain.
pub(crate) fn commit_device_state(srv: &mut SimServer, user: &str, body: &Value) -> HttpResponse {
    let field = |name: &str| body.get(name).cloned().unwrap_or(Value::Null);
    let link = field("link");
    let (Some(account), Some(state)) = (srv.accounts.get_mut(user), link.get("state")) else {
        return not_found();
    };
    let Ok((parsed_state, state_hash)) = parse_device_state(state) else {
        return json_response(400, &json!({ "error": "unreadable device state" }));
    };
    let version = account.chain.links.len() + 1;
    let previous = account.chain.head.get("stateHash");
    if state.get("version").and_then(Value::as_u64) != u64::try_from(version).ok()
        || state.get("prevStateHash").filter(|hash| !hash.is_null()) != previous
    {
        return json_response(
            409,
            &json!({ "code": "user_device_state_conflict", "error": "device chain moved" }),
        );
    }
    let head = json!({ "userId": user, "version": version, "stateHash": state_hash });
    let root_fp = account
        .identity
        .get("signingKeyFingerprint")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let added_keys: Vec<Vec<u8>> = link
        .get("addedDeviceKeys")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|entry| entry.get("signingPublicKey").and_then(Value::as_str))
                .filter_map(decode_canonical_base64)
                .filter(|pk| pk.len() == ML_DSA87_PUBLIC_KEY_BYTES)
                .collect()
        })
        .unwrap_or_default();
    let active_device_fps: std::collections::BTreeSet<String> = parsed_state
        .devices
        .iter()
        .map(|d| d.signing_key_fingerprint.clone())
        .collect();
    let new_key_epoch = state.get("keyEpoch").and_then(Value::as_u64);
    let new_enc_pk = link
        .get("userEncryptionPublicKey")
        .and_then(Value::as_str)
        .and_then(decode_canonical_base64);
    account.chain.links.push(link);
    account.chain.head = head.clone();
    account.chain.key_envelopes = field("keyEnvelopes");
    account.chain.sealed_user_keyring = field("sealedUserKeyring");

    for pk in &added_keys {
        let _ = srv.register_signing_key(user, pk);
    }
    let stale_fps: Vec<String> = srv
        .user_by_fingerprint
        .iter()
        .filter(|&(fp, owner)| owner == user && fp != &root_fp && !active_device_fps.contains(fp))
        .map(|(fp, _)| fp.clone())
        .collect();
    for fp in stale_fps {
        srv.revoke_signing_key(&fp);
        let _ = srv.expire_sessions_for_fingerprint(&fp);
    }
    sync_org_directory_on_device_state(
        srv,
        user,
        &state_hash,
        new_key_epoch,
        new_enc_pk.as_deref(),
    );
    json_response(200, &json!({ "head": head }))
}

fn parse_device_state(state: &Value) -> Result<(UserDeviceState, String), SyncError> {
    let artifact = artifact_from_json(state)?;
    let (parsed, hash) = read_artifact(Some(&artifact), "userDeviceState", |value| {
        let (parsed, _) = UserDeviceState::normalize_signed(value)?;
        let hash = parsed.hash()?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((parsed, hash))
    })??;
    Ok((parsed, hex_lower(&hash)))
}

#[cfg(test)]
#[allow(clippy::indexing_slicing)]
mod tests {
    use super::*;

    #[test]
    fn a_device_chain_is_paged_like_the_api() {
        let mut srv = SimServer::default();
        assert!(srv.register_account("ada", "org", &[1], None, &[2]).is_ok());
        if let Some(account) = srv.accounts.get_mut("ada") {
            account.chain.links = (1..=70)
                .map(|version| json!({ "state": { "version": version } }))
                .collect();
        }
        let page = |query: &str| {
            let response = list_device_states(&srv, "ada", query);
            let body: Value = serde_json::from_slice(&response.body).unwrap_or_default();
            let links = body["links"].as_array().cloned().unwrap_or_default();
            (links.len(), links[0]["state"]["version"].clone())
        };
        // Devices take a page of fewer than 64 links for the last one.
        assert_eq!(page(""), (64, json!(1)));
        assert_eq!(page("afterVersion=64"), (6, json!(65)));
        assert_eq!(page("other=1&afterVersion=69"), (1, json!(70)));
    }
}
