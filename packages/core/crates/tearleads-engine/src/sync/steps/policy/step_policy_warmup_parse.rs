//! Explicit wire-JSON parsing boundary for principal policy bundles, verified
//! policy bundle views, and served projection slices in
//! `sync/steps/policy/step_policy_warmup*`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::listed_places::find_listed_access;
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;
use tearleads_core::canonical::StringSet;

use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::runner::executor_principals::extract_projection_user_ids;
use crate::sync::{SyncError, is_sha256_hex};

/// Borrowed slice of decoded (unverified) served projections passed into
/// [`super::GroupPolicyWarmupStep`] to collect cited groups,
/// listed-access refresh targets, and root-folder organization founders.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct ServedProjectionsWire<'a>(&'a [&'a Value]);

impl<'a> ServedProjectionsWire<'a> {
    /// Wraps a borrowed slice of decoded wire projections.
    #[must_use]
    pub(in crate::sync) const fn from_wire(projections: &'a [&'a Value]) -> Self {
        Self(projections)
    }

    /// Returns the underlying slice of wire projection JSON objects.
    #[must_use]
    pub(in crate::sync) const fn as_slice(self) -> &'a [&'a Value] {
        self.0
    }

    /// Collects group IDs referenced along any path whose folder has an
    /// unsettled `listed_access_level` discrepancy in SQLite.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the listed-access SQLite lookup fails.
    pub(in crate::sync) fn collect_listed_access_group_ids<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        out: &mut StringSet,
    ) -> Result<(), SyncError> {
        for projection in self.0 {
            if let Some(path) = projection.get("path").and_then(Value::as_array) {
                collect_path_listed_access_groups(storage, path, out)?;
            }
            if let Some(auth_paths) = projection
                .get("authorizingContainerPaths")
                .and_then(Value::as_array)
            {
                for entry in auth_paths {
                    if let Some(path) = entry.get("path").and_then(Value::as_array) {
                        collect_path_listed_access_groups(storage, path, out)?;
                    }
                }
            }
        }
        Ok(())
    }
}

fn collect_path_listed_access_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    out: &mut StringSet,
) -> Result<(), SyncError> {
    let mut has_listed_access = false;
    for cid in path
        .iter()
        .filter_map(|b| b.pointer("/state/containerId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
    {
        if find_listed_access(storage, cid)?.is_some() {
            has_listed_access = true;
            break;
        }
    }
    if !has_listed_access {
        return Ok(());
    }
    for head in path
        .iter()
        .filter_map(|b| b.pointer("/state/referencedPrincipalHeads")?.as_array())
        .flatten()
    {
        if head.get("principalType").and_then(Value::as_str) == Some("group")
            && let Some(pid) = head.get("principalId").and_then(Value::as_str)
        {
            let _ = out.insert(pid.to_owned());
        }
    }
    Ok(())
}

/// Borrowed wire-JSON view over an unverified principal policy bundle or page
/// decoded from HTTP or local SQLite storage.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct PolicyBundleWire<'a>(&'a Value);

impl<'a> PolicyBundleWire<'a> {
    /// Extracts `(stateHash, version)` from `currentState` when `stateHash` is valid hex.
    #[must_use]
    pub(in crate::sync) fn head(self) -> Option<(String, u64)> {
        let state = self.0.get("currentState")?;
        let hash = state.get("stateHash")?.as_str()?;
        let version = state.get("version")?.as_u64()?;
        is_sha256_hex(hash).then(|| (hash.to_owned(), version))
    }

    /// Returns the underlying JSON object for downstream signature verification.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0
    }

    /// Extracts page 1's ordered history entries for local-prefix overlap comparison,
    /// appending the current state entry when `has_more` is false.
    #[must_use]
    pub(in crate::sync) fn resumed_page_entries(self, has_more: bool) -> Vec<Value> {
        let mut page_entries = self
            .0
            .get("previousStates")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if !has_more
            && let (Some(st), Some(proj), Some(gr)) = (
                self.0.get("currentState"),
                self.0.get("currentProjection"),
                self.0.get("currentGrants"),
            )
        {
            page_entries.push(crate::json_obj! {
                "state": st,
                "projection": proj,
                "grants": gr,
            });
        }
        page_entries
    }

    /// Returns whether `currentMemberEnvelopes` targets `author_uid` using a key
    /// fingerprint missing from `caller`, indicating a self-key refresh is needed.
    #[must_use]
    pub(in crate::sync) fn needs_self_key_refresh(
        self,
        author_uid: &str,
        caller: &CallerUnwrapKeys,
    ) -> bool {
        let Some(envs) = self.0.get("currentMemberEnvelopes").and_then(|v| {
            v.get("envelopes")
                .and_then(Value::as_array)
                .or_else(|| v.as_array())
        }) else {
            return false;
        };
        let mut has_self = false;
        for env in envs {
            if env.get("userId").and_then(Value::as_str) != Some(author_uid) {
                continue;
            }
            has_self = true;
            if let Some(fp) = env.get("memberKeyFingerprint").and_then(Value::as_str)
                && caller.user_secret_keys_by_fingerprint.contains_key(fp)
            {
                return false;
            }
        }
        has_self
    }

    /// Returns whether `author_uid` appears in `currentProjection`.
    #[must_use]
    pub(in crate::sync) fn current_projection_includes_user(self, author_uid: &str) -> bool {
        extract_projection_user_ids(self.0.get("currentProjection"))
            .iter()
            .any(|uid| uid == author_uid)
    }

    /// Wraps an unverified policy bundle or policy history page JSON object.
    #[must_use]
    pub(in crate::sync) const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }
}

/// Borrowed view over a cryptographically verified principal policy bundle.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct VerifiedPolicyBundleRef<'a>(PolicyBundleWire<'a>);

impl<'a> VerifiedPolicyBundleRef<'a> {
    /// Marks a policy bundle as cryptographically verified against its signers and checkpoint.
    #[must_use]
    pub(in crate::sync) const fn from_verified(bundle: PolicyBundleWire<'a>) -> Self {
        Self(bundle)
    }

    /// Returns the underlying verified bundle JSON for downstream storage and staging helpers.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0.0
    }

    /// Converts this verified policy bundle into a SQLite [`PrincipalPolicyBundle`] row.
    #[must_use]
    pub(in crate::sync) fn to_storage_row(self, now_iso: &str) -> Option<PrincipalPolicyBundle> {
        let policy = self.as_value();
        let state = policy.get("currentState")?;
        let envelopes = policy.get("currentMemberEnvelopes")?.get("envelopes")?;
        Some(PrincipalPolicyBundle {
            principal_type: state.get("principalType")?.as_str()?.to_owned(),
            principal_id: state.get("principalId")?.as_str()?.to_owned(),
            state_hash: state.get("stateHash")?.as_str()?.to_owned(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: state.to_string(),
            current_payload_json: policy.get("currentPayload")?.to_string(),
            current_projection_json: policy.get("currentProjection")?.to_string(),
            current_grants_json: policy.get("currentGrants")?.to_string(),
            current_member_envelopes_json: envelopes.to_string(),
            previous_states_json: policy.get("previousStates")?.to_string(),
            updated_at: now_iso.to_owned(),
        })
    }

    /// Locates the historical `(memberEnvelopesRoot, encapsulationPublicKey)` for
    /// `state_hash` when `author_uid` was a member in that historical state's projection.
    #[must_use]
    pub(in crate::sync) fn find_historical_envelope_target(
        self,
        state_hash: &str,
        author_uid: &str,
    ) -> Option<(String, String)> {
        let entry = self
            .as_value()
            .get("previousStates")
            .and_then(Value::as_array)?
            .iter()
            .find(|e| {
                e.get("state")
                    .and_then(|s| s.get("stateHash"))
                    .and_then(Value::as_str)
                    == Some(state_hash)
            })?;
        if !extract_projection_user_ids(entry.get("projection"))
            .iter()
            .any(|u| u == author_uid)
        {
            return None;
        }
        let st = entry.get("state")?;
        let root = st.get("memberEnvelopesRoot").and_then(Value::as_str)?;
        let enc_pk = st.get("encapsulationPublicKey").and_then(Value::as_str)?;
        Some((root.to_owned(), enc_pk.to_owned()))
    }
}

/// Borrowed slice of verified-root historical member-envelope JSON objects
/// decoded from `/policy/member-envelopes`.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct MemberEnvelopesWire<'a>(pub(in crate::sync) &'a [Value]);

/// Reassembles a locally stored SQLite [`PrincipalPolicyBundle`] row into the
/// wire-JSON shape consumed by [`PolicyBundleWire`].
#[must_use]
pub(in crate::sync) fn assemble_stored_group_bundle(
    pid: &str,
    stored: &PrincipalPolicyBundle,
) -> Option<Value> {
    let mut map = serde_json::Map::with_capacity(8);
    let _ = map.insert(
        "principalType".to_owned(),
        Value::String("group".to_owned()),
    );
    let _ = map.insert("principalId".to_owned(), Value::String(pid.to_owned()));
    for (key, raw) in [
        ("currentState", stored.current_state_json.as_str()),
        ("currentPayload", stored.current_payload_json.as_str()),
        ("currentProjection", stored.current_projection_json.as_str()),
        ("currentGrants", stored.current_grants_json.as_str()),
        (
            "currentMemberEnvelopes",
            stored.current_member_envelopes_json.as_str(),
        ),
        ("previousStates", stored.previous_states_json.as_str()),
    ] {
        let _ = map.insert(key.to_owned(), serde_json::from_str(raw).ok()?);
    }
    Some(Value::Object(map))
}

#[cfg(test)]
#[path = "step_policy_warmup_parse_tests.rs"]
mod tests;
