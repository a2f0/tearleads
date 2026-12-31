//! Container access-level resolution, signing-key registration, and session
//! lifecycle helpers for [`SimServer`].

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use crate::server_http::json_response;
use crate::server_projections::SimProjections;
use crate::server_types::{SimServer, SimServerContainer, SimServerDocument};

/// Transactional snapshot of container/document mutation state on [`SimServer`].
pub(crate) struct SimServerMutationSnapshot {
    containers: BTreeMap<String, SimServerContainer>,
    projections: SimProjections,
    container_access_levels: BTreeMap<String, BTreeMap<String, String>>,
    container_group_grants: BTreeMap<String, BTreeMap<String, String>>,
    container_write_grants: BTreeMap<String, BTreeSet<String>>,
    revoked_user_containers: BTreeMap<(String, String), (u64, String, Option<String>)>,
    document_unlink_tombstones: BTreeMap<String, BTreeMap<String, (u64, String)>>,
    next_seq: u64,
}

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
        self.grant_container_access(container_id, user_id, "write");
    }

    /// Grants `user_id` admin access to `container_id` for server-side access checks.
    pub fn grant_container_admin(&mut self, container_id: &str, user_id: &str) {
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
            (order, now_iso.to_owned(), None),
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
        !self.container_write_grants.is_empty()
            || !self.container_access_levels.is_empty()
            || !self.container_group_grants.is_empty()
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
            if let Some(group_grants) = self.container_group_grants.get(cid)
                && let Some(rm) = self.org_read_models.get(&c.organization_id)
            {
                for (gid, lvl) in group_grants {
                    if rm.is_group_member(gid, user_id) {
                        best_rank = best_rank.max(access_level_rank(lvl));
                    }
                }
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

    /// Captures container/projection/grant state so compound mutations can roll
    /// back atomically if a later step fails.
    pub(crate) fn snapshot_mutation_state(&self) -> SimServerMutationSnapshot {
        SimServerMutationSnapshot {
            containers: self.containers.clone(),
            projections: self.projections.clone(),
            container_access_levels: self.container_access_levels.clone(),
            container_group_grants: self.container_group_grants.clone(),
            container_write_grants: self.container_write_grants.clone(),
            revoked_user_containers: self.revoked_user_containers.clone(),
            document_unlink_tombstones: self.document_unlink_tombstones.clone(),
            next_seq: self.next_seq,
        }
    }

    /// Restores a previously captured [`SimServerMutationSnapshot`].
    pub(crate) fn restore_mutation_state(&mut self, snap: SimServerMutationSnapshot) {
        self.containers = snap.containers;
        self.projections = snap.projections;
        self.container_access_levels = snap.container_access_levels;
        self.container_group_grants = snap.container_group_grants;
        self.container_write_grants = snap.container_write_grants;
        self.revoked_user_containers = snap.revoked_user_containers;
        self.document_unlink_tombstones = snap.document_unlink_tombstones;
        self.next_seq = snap.next_seq;
    }

    /// Collects all non-revoked descendant container IDs under `root_id` in BFS order.
    pub(crate) fn active_descendants(&self, root_id: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut queue = VecDeque::from([root_id.to_owned()]);
        while let Some(pid) = queue.pop_front() {
            let mut children: Vec<String> = self
                .containers
                .values()
                .filter(|c| !c.revoked && c.parent_id.as_deref() == Some(pid.as_str()))
                .map(|c| c.id.clone())
                .collect();
            children.sort();
            for child in children {
                out.push(child.clone());
                queue.push_back(child);
            }
        }
        out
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
    let mut new_groups: BTreeMap<String, String> = BTreeMap::new();
    for g in state
        .get("directGrants")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let (Some(sub_type), Some(sub_id), Some(lvl)) = (
            g.get("subjectType").and_then(Value::as_str),
            g.get("subjectId").and_then(Value::as_str),
            g.get("accessLevel").and_then(Value::as_str),
        ) {
            if sub_type == "user" {
                new_users.insert(sub_id.to_owned(), lvl.to_owned());
            } else if sub_type == "group" {
                new_groups.insert(sub_id.to_owned(), lvl.to_owned());
            }
        }
    }
    let mut removed_group_users = Vec::new();
    if let Some(old_groups) = srv.container_group_grants.get(container_id)
        && let Some(org_id) = srv
            .containers
            .get(container_id)
            .map(|c| c.organization_id.as_str())
        && let Some(rm) = srv.org_read_models.get(org_id)
    {
        for gid in old_groups.keys().filter(|g| !new_groups.contains_key(*g)) {
            removed_group_users.extend(
                srv.accounts
                    .keys()
                    .filter(|uid| rm.is_group_member(gid, uid))
                    .cloned(),
            );
        }
    }
    if new_groups.is_empty() {
        srv.container_group_grants.remove(container_id);
    } else {
        srv.container_group_grants
            .insert(container_id.to_owned(), new_groups);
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
    for uid in removed_group_users {
        if srv.effective_container_access(container_id, &uid).is_none() {
            let order = srv.alloc_seq();
            srv.revoked_user_containers.insert(
                (uid, container_id.to_owned()),
                (order, now_iso.to_owned(), None),
            );
        }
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

fn active_document_containers<'a>(srv: &SimServer, doc: &'a SimServerDocument) -> Vec<&'a str> {
    doc.linked_container_ids
        .iter()
        .filter(|cid| srv.containers.get(cid.as_str()).is_some_and(|c| !c.revoked))
        .map(String::as_str)
        .collect()
}

fn user_has_document_access(
    srv: &SimServer,
    doc: &SimServerDocument,
    authed_user: &str,
    write_required: bool,
) -> bool {
    let active = active_document_containers(srv, doc);
    if active.is_empty() {
        return false;
    }
    if srv.has_tracked_container_grants() {
        return active.iter().any(|cid| {
            let level = srv.effective_container_access(cid, authed_user);
            if write_required {
                matches!(level, Some("admin" | "write"))
            } else {
                level.is_some()
            }
        });
    }
    if !srv.accounts.is_empty() {
        return srv.has_active_org_membership(authed_user, &doc.organization_id);
    }
    true
}

/// Checks whether `authed_user` has at least read (`"read"`, `"write"`, or `"admin"`)
/// access to `doc` through at least one non-revoked linked container.
pub(crate) fn user_can_read_document(
    srv: &SimServer,
    doc: &SimServerDocument,
    authed_user: &str,
) -> bool {
    user_has_document_access(srv, doc, authed_user, false)
}

/// Checks whether `authed_user` has write (`"admin"` or `"write"`) access to `doc`
/// through at least one non-revoked linked container.
pub(crate) fn user_can_write_document(
    srv: &SimServer,
    doc: &SimServerDocument,
    authed_user: &str,
) -> bool {
    user_has_document_access(srv, doc, authed_user, true)
}

/// Authorizes read (and optional write) access to `doc_id` on
/// `POST /documents/:id/sync`, matching `syncAccess.ts`.
pub(crate) fn authorize_doc_sync_access(
    srv: &mut SimServer,
    doc_id: &str,
    authed_user: &str,
    requires_write: bool,
) -> Result<(), HttpResponse> {
    let Some(doc) = srv.documents.get(doc_id) else {
        return Ok(());
    };
    if requires_write {
        if !user_can_write_document(srv, doc, authed_user) {
            srv.audit.write_access_denials = srv.audit.write_access_denials.saturating_add(1);
            return Err(json_response(
                403,
                &json!({ "code": "forbidden", "error": "user lacks write access to document" }),
            ));
        }
    } else if !user_can_read_document(srv, doc, authed_user) {
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "Forbidden" }),
        ));
    }
    Ok(())
}

/// Checks whether `authed_user` holds at least `min_level` (`"read"`, `"write"`, or `"admin"`)
/// on `container_id`.
pub(crate) fn user_has_container_access(
    srv: &SimServer,
    container_id: &str,
    authed_user: &str,
    min_level: &str,
) -> bool {
    let Some(effective) = srv.effective_container_access(container_id, authed_user) else {
        return false;
    };
    match min_level {
        "admin" => effective == "admin",
        "write" => matches!(effective, "admin" | "write"),
        _ => true,
    }
}

/// Captures `(user_id, container_id, visible_parent_id)` triples for every user
/// that holds effective access on `container_id` before a move (matching
/// `persistMoveAccessLossTombstones`, which records the moved container only).
pub(crate) fn collect_moved_container_user_access(
    srv: &SimServer,
    container_id: &str,
) -> Vec<(String, String, Option<String>)> {
    let mut out = Vec::new();
    for uid in srv.accounts.keys() {
        if srv.effective_container_access(container_id, uid).is_some() {
            let visible_parent = srv
                .containers
                .get(container_id)
                .and_then(|c| c.parent_id.as_deref())
                .filter(|pid| srv.effective_container_access(pid, uid).is_some())
                .map(str::to_owned);
            out.push((uid.clone(), container_id.to_owned(), visible_parent));
        }
    }
    out
}

/// Records per-user `access_revoked` tombstones for every user who lost
/// inherited access to the moved container (matching `persistMoveAccessLossTombstones`).
pub(crate) fn record_move_access_loss_tombstones(
    srv: &mut SimServer,
    before_access: &[(String, String, Option<String>)],
    now_iso: &str,
) {
    for (uid, cid, lost_from_parent) in before_access {
        if srv.effective_container_access(cid, uid).is_none() {
            let order = srv.alloc_seq();
            srv.revoked_user_containers.insert(
                (uid.clone(), cid.clone()),
                (order, now_iso.to_owned(), lost_from_parent.clone()),
            );
        }
    }
}
