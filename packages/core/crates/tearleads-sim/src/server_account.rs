//! Identity, device-chain, and membership routes of the simulated API.
//!
//! The server stores and serves the links that devices sign. It computes the
//! head hash with the production state reader, but leaves signatures and chain
//! rules to the devices, which verify every link they read.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::read_artifact;
use tearleads_engine::sync::device_chain::USER_DEVICE_CHAIN_PAGE_LIMIT;
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};

use crate::server_http::{audit_org_access, json_response};
use crate::server_types::SimServer;

/// Device chain of one user.
#[derive(Debug, Clone, Default)]
struct SimDeviceChain {
    links: Vec<Value>,
    head: Value,
    key_envelopes: Value,
    sealed_user_keyring: Value,
}

/// One user's published identity, device chain, and memberships.
#[derive(Debug, Clone, Default)]
pub struct SimAccount {
    identity: Value,
    chain: SimDeviceChain,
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
    /// Registers `user_id` with its root public keys and personal organization.
    pub fn register_account(
        &mut self,
        user_id: &str,
        organization_id: &str,
        signing_public_key: &[u8],
        recovery_public_key: &[u8],
    ) {
        self.accounts.insert(
            user_id.to_owned(),
            SimAccount {
                identity: json!({
                    "userId": user_id,
                    "signingPublicKey": encode_canonical_base64(signing_public_key),
                    "signingKeyFingerprint": hex_lower(&sha256_bytes(signing_public_key)),
                    "encapsulationPublicKey": encode_canonical_base64(recovery_public_key),
                    "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(recovery_public_key)),
                }),
                chain: SimDeviceChain::default(),
                memberships: vec![json!({
                    "organizationId": organization_id,
                    "isPersonalOrganizationOwner": true,
                    "syncPaused": false,
                    "leaveRequestedAt": Value::Null,
                })],
            },
        );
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
) -> Option<HttpResponse> {
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    if req.method == HttpMethod::Put && pathname == "/auth/device-state" {
        return Some(commit_device_state(srv, user_id, req));
    }
    if req.method != HttpMethod::Get {
        return None;
    }
    if let Some(subject) = pathname.strip_prefix("/auth/user-identity/") {
        return Some(
            srv.accounts
                .get(subject)
                .map_or_else(not_found, |account| json_response(200, &account.identity)),
        );
    }
    if let Some(subject) = pathname.strip_prefix("/auth/device-states/") {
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
                    &json!({ "code": "forbidden", "error": "organization access denied" }),
                ));
            }
            let cursor = query_param(query, "cursor");
            return Some(
                srv.org_read_models
                    .get(org_id)
                    .map_or_else(not_found, |rm| {
                        json_response(200, &rm.read_model_response_json(cursor))
                    }),
            );
        }
        if let Some(org_id) = rest.strip_suffix("/policy-history") {
            audit_org_access(srv, device_id, org_id);
            if !srv.has_active_org_membership(user_id, org_id) {
                return Some(json_response(
                    403,
                    &json!({ "code": "forbidden", "error": "organization access denied" }),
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
    if let Some(rest) = pathname.strip_prefix("/principals/")
        && let Some(trimmed) = rest.strip_suffix("/policy")
        && let Some((principal_type, principal_id)) = trimmed.split_once('/')
    {
        return Some(
            srv.org_read_models
                .values()
                .find_map(|rm| rm.policy_page_json(principal_type, principal_id, true))
                .map_or_else(not_found, |body| json_response(200, &body)),
        );
    }
    None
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

fn commit_device_state(srv: &mut SimServer, user_id: &str, req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let field = |name: &str| body.get(name).cloned().unwrap_or(Value::Null);
    let link = field("link");
    let (Some(account), Some(state)) = (srv.accounts.get_mut(user_id), link.get("state")) else {
        return not_found();
    };
    let Ok(state_hash) = device_state_hash(state) else {
        return json_response(
            400,
            &json!({ "code": "invalid_device_state", "error": "unreadable device state" }),
        );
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
    let head = json!({ "userId": user_id, "version": version, "stateHash": state_hash });
    account.chain.links.push(link);
    account.chain.head = head.clone();
    account.chain.key_envelopes = field("keyEnvelopes");
    account.chain.sealed_user_keyring = field("sealedUserKeyring");
    json_response(200, &json!({ "head": head }))
}

fn device_state_hash(state: &Value) -> Result<String, SyncError> {
    let artifact = artifact_from_json(state)?;
    let hash = read_artifact(Some(&artifact), "userDeviceState", |value| {
        UserDeviceState::normalize_signed(value).and_then(|(state, _)| state.hash())
    })??;
    Ok(hex_lower(&hash))
}

#[cfg(test)]
#[allow(clippy::indexing_slicing)]
mod tests {
    use super::*;

    #[test]
    fn a_device_chain_is_paged_like_the_api() {
        let mut srv = SimServer::default();
        srv.register_account("ada", "org", &[1], &[2]);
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
