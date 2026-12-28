//! Container access-level resolution, signing-key registration, and session
//! lifecycle helpers for [`SimServer`].

use std::collections::BTreeMap;

use serde_json::Value;

use crate::server_types::SimServer;

impl SimServer {
    /// Registers an ML-DSA-87 signing public key for `user_id`, enabling
    /// server-side auth challenge and `WriteHeader` verification.
    pub fn register_signing_key(&mut self, user_id: &str, public_key: &[u8]) -> String {
        let fp = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(public_key));
        self.user_by_fingerprint
            .insert(fp.clone(), user_id.to_owned());
        self.signing_public_keys
            .insert(fp.clone(), public_key.to_vec());
        self.enforce_write_verification = true;
        fp
    }

    /// Revokes a signing key fingerprint so future auth challenges and write
    /// headers signed by it are rejected by the server.
    pub fn revoke_signing_key(&mut self, fingerprint: &str) {
        self.signing_public_keys.remove(fingerprint);
        self.user_by_fingerprint.remove(fingerprint);
        self.pending_auth_challenges.remove(fingerprint);
    }

    /// Grants `user_id` access at `access_level` (`"admin"`, `"write"`, or `"read"`)
    /// directly on `container_id`.
    pub fn grant_container_access(
        &mut self,
        container_id: &str,
        user_id: &str,
        access_level: &str,
    ) {
        self.revoked_user_containers
            .remove(&(user_id.to_owned(), container_id.to_owned()));
        self.container_access_levels
            .entry(container_id.to_owned())
            .or_default()
            .insert(user_id.to_owned(), access_level.to_owned());
        if access_level == "read" {
            if let Some(grants) = self.container_write_grants.get_mut(container_id) {
                grants.remove(user_id);
            }
        } else {
            self.container_write_grants
                .entry(container_id.to_owned())
                .or_default()
                .insert(user_id.to_owned());
        }
    }

    /// Grants `user_id` write access to `container_id` for server-side access checks.
    pub fn grant_container_write(&mut self, container_id: &str, user_id: &str) {
        self.grant_container_access(container_id, user_id, "admin");
    }

    /// Revokes `user_id`'s direct access on `container_id`, recording a per-user
    /// revocation tombstone for discovery lanes.
    pub fn revoke_container_access(&mut self, container_id: &str, user_id: &str, now_iso: &str) {
        if let Some(grants) = self.container_write_grants.get_mut(container_id) {
            grants.remove(user_id);
        }
        if let Some(levels) = self.container_access_levels.get_mut(container_id) {
            levels.remove(user_id);
        }
        let order = self.alloc_seq();
        self.revoked_user_containers.insert(
            (user_id.to_owned(), container_id.to_owned()),
            (order, now_iso.to_owned()),
        );
    }

    /// Revokes `user_id`'s write grant on `container_id`.
    pub fn revoke_container_write(&mut self, container_id: &str, user_id: &str) {
        let updated_at = self.containers.get(container_id).map_or_else(
            || "2026-04-01T00:00:00.000Z".to_owned(),
            |c| c.updated_at.clone(),
        );
        self.revoke_container_access(container_id, user_id, &updated_at);
    }

    /// Returns whether any container grants are tracked on this server.
    #[must_use]
    pub fn has_tracked_container_grants(&self) -> bool {
        !self.container_write_grants.is_empty() || !self.container_access_levels.is_empty()
    }

    /// Resolves `user_id`'s effective access level on `container_id` (`"admin"`,
    /// `"write"`, `"read"`, or `None`), inheriting direct grants down the ancestor chain.
    #[must_use]
    pub fn effective_container_access(
        &self,
        container_id: &str,
        user_id: &str,
    ) -> Option<&'static str> {
        let target = self.containers.get(container_id)?;
        if target.revoked && !self.faults.dishonest_replay_revoked_containers {
            return None;
        }
        if !self.has_tracked_container_grants() {
            return Some("admin");
        }
        let mut best_rank = 0_u8;
        let mut cur_id = Some(container_id);
        for _ in 0..64 {
            let Some(cid) = cur_id else { break };
            let Some(c) = self.containers.get(cid) else {
                break;
            };
            if c.revoked && !self.faults.dishonest_replay_revoked_containers {
                return None;
            }
            if let Some(level) = self
                .container_access_levels
                .get(cid)
                .and_then(|m| m.get(user_id))
            {
                best_rank = best_rank.max(access_level_rank(level));
            } else if self
                .container_write_grants
                .get(cid)
                .is_some_and(|users| users.contains(user_id))
            {
                best_rank = best_rank.max(2);
            }
            cur_id = c.parent_id.as_deref();
        }
        match best_rank {
            3 => Some("admin"),
            2 => Some("write"),
            1 => Some("read"),
            _ => None,
        }
    }

    /// Associates an already-opened bearer token with a device signing-key fingerprint.
    pub fn bind_session_fingerprint(&mut self, token: &str, fingerprint: &str) {
        if self.sessions.contains_key(token) {
            self.session_fingerprints
                .insert(token.to_owned(), fingerprint.to_owned());
        }
    }

    /// Expires a single active bearer token so its next use returns
    /// `401 session_refresh_required`.
    pub fn expire_session(&mut self, token: &str) -> bool {
        if self.sessions.remove(token).is_some() {
            self.session_fingerprints.remove(token);
            self.expired_sessions.insert(token.to_owned());
            return true;
        }
        false
    }

    /// Expires every active bearer token belonging to `user_id`, returning how
    /// many sessions were expired.
    pub fn expire_user_sessions(&mut self, user_id: &str) -> usize {
        let tokens: Vec<String> = self
            .sessions
            .iter()
            .filter(|&(_, uid)| uid == user_id)
            .map(|(tok, _)| tok.clone())
            .collect();
        let count = tokens.len();
        for tok in tokens {
            self.sessions.remove(&tok);
            self.session_fingerprints.remove(&tok);
            self.expired_sessions.insert(tok);
        }
        count
    }

    /// Expires every active bearer token bound to `fingerprint` (matching
    /// `userDeviceState.ts` revoking removed devices' sessions).
    pub fn expire_sessions_for_fingerprint(&mut self, fingerprint: &str) -> usize {
        let tokens: Vec<String> = self
            .session_fingerprints
            .iter()
            .filter(|&(_, fp)| fp == fingerprint)
            .map(|(tok, _)| tok.clone())
            .collect();
        let mut count = 0;
        for tok in tokens {
            if self.expire_session(&tok) {
                count += 1;
            }
        }
        count
    }
}

/// Applies direct-grant table updates from a container manifest state.
pub(crate) fn sync_container_direct_grants(
    srv: &mut SimServer,
    container_id: &str,
    state: &Value,
    now_iso: &str,
) {
    let mut new_users: BTreeMap<String, String> = BTreeMap::new();
    for g in state
        .get("directGrants")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if g.get("subjectType").and_then(Value::as_str) == Some("user")
            && let (Some(uid), Some(lvl)) = (
                g.get("subjectId").and_then(Value::as_str),
                g.get("accessLevel").and_then(Value::as_str),
            )
        {
            new_users.insert(uid.to_owned(), lvl.to_owned());
        }
    }
    let old_users: Vec<String> = srv
        .container_access_levels
        .get(container_id)
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    for uid in old_users {
        if !new_users.contains_key(&uid) {
            srv.revoke_container_access(container_id, &uid, now_iso);
        }
    }
    for (uid, lvl) in new_users {
        srv.grant_container_access(container_id, &uid, &lvl);
    }
}

fn access_level_rank(level: &str) -> u8 {
    match level {
        "admin" => 3,
        "write" => 2,
        "read" => 1,
        _ => 0,
    }
}
