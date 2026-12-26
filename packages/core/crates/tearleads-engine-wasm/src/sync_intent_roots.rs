//! Replay work that concerns root folders: verifying the root a sign-in named,
//! and folding what was made before that sign-in into it.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_client::repos::intents::LocalIntentRecord;
use tearleads_core::canonical::StringSet;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::local_root_reconcile::is_personal_root;
use tearleads_engine::sync::session_root::{
    PersonalRootProofBackfill, RootAuthority, backfill_personal_root_proof_from_stored_manifests,
    keep_known_organization_root, own_identity_is_pinned, record_refused_root,
};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::sync_intent_reconcile::listed_group_names_roots;
use crate::sync_runtime::WasmSyncRuntime;

/// Work item executed on the structural `LocalIntents` replay lane.
#[derive(Debug)]
pub(crate) enum ReplayWorkItem {
    VerifyOrganizationRoot {
        root_id: String,
        organization_id: String,
        /// Whether it has to be the session user's own root.
        own: bool,
        /// Whether this check is a one-time background proof backfill for an
        /// already-verified personal root.
        backfill: bool,
    },
    ReconcileLocalRoot {
        local_root_id: String,
        remote_root_id: String,
        remote_org_id: String,
    },
    ReconcileLocalSystemContainer {
        local_container_id: String,
        remote_container_id: String,
        remote_root_id: String,
        remote_org_id: String,
        system_slot: String,
    },
    Intent(Box<LocalIntentRecord>),
    CreateLocalDocument {
        local_id: String,
        container_id: String,
        frozen_seed: Option<tearleads_engine::sync::document_push::FrozenInitialSeed>,
    },
}

fn has_no_slot(ctr: &ContainerRecord) -> bool {
    ctr.system_slot.as_deref().is_none_or(str::is_empty)
}

pub(crate) fn is_local_only_root(ctr: &ContainerRecord) -> bool {
    ctr.parent_id.is_none()
        && has_no_slot(ctr)
        && ctr.server_created_at.is_none()
        && ctr.metadata_document_id.is_none()
        && ctr.organization_id.is_empty()
}

fn is_remote_root(ctr: &ContainerRecord) -> bool {
    ctr.parent_id.is_none()
        && has_no_slot(ctr)
        && ctr.server_created_at.is_some()
        && ctr.metadata_document_id.is_some()
        && !ctr.organization_id.is_empty()
}

/// Chooses the next root to verify or the next local folder to fold, if any.
pub(crate) fn select_root_work<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let Some(exec) = runtime.executor.as_ref() else {
        return Ok(None);
    };
    let user_id = exec.author().signer_user_id.as_str();
    // Both act on the user's own signature, so they wait for that pin.
    if !own_identity_is_pinned(storage, &runtime.engine.config().api_origin, user_id)? {
        return Ok(None);
    }
    let all = list_all_containers(storage)?;
    let names_roots = listed_group_names_roots(storage)?;
    if let Some(fold) = select_fold(
        runtime,
        &all,
        &names_roots,
        user_id,
        &exec.author().organization_id,
    ) {
        return Ok(Some(fold));
    }
    select_own_root(runtime, storage, user_id)
}

/// The root that the last sign-in named, until it is verified or refused.
fn select_own_root<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    user_id: &str,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let Some((organization_id, root_id)) = runtime.bound_root(user_id) else {
        return Ok(None);
    };
    select_unverified_root(runtime, storage, root_id, organization_id, Some(user_id))
}

/// The root of an organization the user can work in, as the folder list shows
/// it: first the one the page is in, then the others, so that a switch finds its
/// root verified. Waiting uploads go first: they do not depend on it. A check
/// that got no verdict waits for its own time, which lowers `retry_at_ms`.
pub(crate) fn select_listed_root<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    now_ms: u64,
    retry_at_ms: &mut Option<u64>,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let Some(exec) = runtime.executor.as_ref() else {
        return Ok(None);
    };
    let user_id = exec.author().signer_user_id.as_str();
    // Reading the folder pins whoever signed it, which may be the user. Their
    // identity comes from this install and never from the server.
    if !own_identity_is_pinned(storage, &runtime.engine.config().api_origin, user_id)? {
        return Ok(None);
    }
    let declared = exec.author().organization_id.as_str();
    let own = runtime
        .bound_root(user_id)
        .map(|(organization_id, _)| organization_id);
    let all = list_all_containers(storage)?;
    let names_roots = listed_group_names_roots(storage)?;
    let mut organizations = tearleads_core::canonical::StringSet::new();
    for c in &all {
        if is_remote_root(c)
            && !names_roots.contains(&c.id)
            && Some(c.organization_id.as_str()) != own
        {
            let prefix = if c.organization_id == declared {
                '0'
            } else {
                '1'
            };
            let mut key = String::with_capacity(1 + c.organization_id.len());
            key.push(prefix);
            key.push_str(&c.organization_id);
            let _ = organizations.insert(key);
        }
    }
    for entry in &organizations {
        let Some(organization_id) = entry.get(1..) else {
            continue;
        };
        let Some(root) = only_remote_root(&all, &names_roots, organization_id) else {
            continue;
        };
        let Some(work) = select_unverified_root(runtime, storage, &root.id, organization_id, None)?
        else {
            continue;
        };
        let waits_until = runtime
            .adoption_retry_until_ms(&root.id)
            .filter(|until| now_ms < *until);
        let Some(until) = waits_until else {
            return Ok(Some(work));
        };
        *retry_at_ms = Some(retry_at_ms.map_or(until, |earlier| earlier.min(until)));
    }
    select_personal_root_proof_backfill(
        runtime,
        storage,
        &all,
        &names_roots,
        user_id,
        now_ms,
        retry_at_ms,
    )
}

pub(crate) fn root_proof_backfill_key(organization_id: &str, root_id: &str) -> String {
    format!("{organization_id}\0{root_id}")
}

/// Backfills `personal_root_proofs` for an already-verified personal root on an
/// upgraded install, first locally from stored manifests (zero network) and
/// otherwise via one low-priority `VerifyOrganizationRoot` read.
fn select_personal_root_proof_backfill<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    all: &[ContainerRecord],
    names_roots: &StringSet,
    user_id: &str,
    now_ms: u64,
    retry_at_ms: &mut Option<u64>,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    let api_origin = &runtime.engine.config().api_origin;
    let now_iso = format_epoch_ms_iso(now_ms);
    for c in all {
        let key = root_proof_backfill_key(&c.organization_id, &c.id);
        if !is_remote_root(c)
            || names_roots.contains(&c.id)
            || !is_personal_root(&c.organization_id, &c.id)
            || runtime
                .engine
                .is_organization_sync_blocked(&c.organization_id)
            || runtime.is_refused_target(&c.organization_id, &c.id, true)
            || runtime
                .attempted_root_proof_backfills
                .borrow()
                .contains(&key)
        {
            continue;
        }
        let known = keep_known_organization_root(
            storage,
            api_origin,
            &c.organization_id,
            RootAuthority::Owner(user_id),
        )?;
        if known.as_deref() != Some(c.id.as_str()) {
            continue;
        }
        if backfill_personal_root_proof_from_stored_manifests(
            storage,
            api_origin,
            &c.organization_id,
            &c.id,
            user_id,
            &now_iso,
        )? != PersonalRootProofBackfill::BirthEventMissing
        {
            let _ = runtime
                .attempted_root_proof_backfills
                .borrow_mut()
                .insert(key);
            continue;
        }
        let waits_until = runtime
            .adoption_retry_until_ms(&c.id)
            .filter(|until| now_ms < *until);
        let Some(until) = waits_until else {
            return Ok(Some(ReplayWorkItem::VerifyOrganizationRoot {
                root_id: c.id.clone(),
                organization_id: c.organization_id.clone(),
                own: true,
                backfill: true,
            }));
        };
        *retry_at_ms = Some(retry_at_ms.map_or(until, |earlier| earlier.min(until)));
    }
    Ok(None)
}

fn only_remote_root<'a>(
    all: &'a [ContainerRecord],
    names_roots: &StringSet,
    organization_id: &str,
) -> Option<&'a ContainerRecord> {
    let mut roots = all.iter().filter(|c| {
        c.organization_id == organization_id && is_remote_root(c) && !names_roots.contains(&c.id)
    });
    roots.next().filter(|_| roots.next().is_none())
}

fn select_unverified_root<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    root_id: &str,
    organization_id: &str,
    owner: Option<&str>,
) -> Result<Option<ReplayWorkItem>, SyncError> {
    if runtime.is_refused_target(organization_id, root_id, owner.is_some())
        || runtime.engine.is_organization_sync_blocked(organization_id)
        || keep_known_organization_root(
            storage,
            &runtime.engine.config().api_origin,
            organization_id,
            owner.map_or(RootAuthority::FirstVerified, RootAuthority::Owner),
        )?
        .is_some()
    {
        return Ok(None);
    }
    Ok(Some(ReplayWorkItem::VerifyOrganizationRoot {
        root_id: root_id.to_owned(),
        organization_id: organization_id.to_owned(),
        own: owner.is_some(),
        backfill: false,
    }))
}

fn select_fold(
    runtime: &WasmSyncRuntime,
    all: &[ContainerRecord],
    names_roots: &StringSet,
    user_id: &str,
    declared_organization_id: &str,
) -> Option<ReplayWorkItem> {
    let has_local_root = all.iter().any(is_local_only_root);
    let has_local_system = all.iter().any(|c| {
        c.server_created_at.is_none() && c.metadata_document_id.is_none() && !has_no_slot(c)
    });
    if !has_local_root && !has_local_system {
        return None;
    }
    let remote_root = match runtime.bound_root(user_id) {
        Some((org_id, root_id)) => all
            .iter()
            .find(|c| c.id == root_id && c.organization_id == org_id && is_remote_root(c)),
        None => only_remote_root(all, names_roots, declared_organization_id),
    }
    .filter(|c| {
        !runtime
            .engine
            .is_organization_sync_blocked(&c.organization_id)
    })?;
    if !runtime.is_refused_target(&remote_root.organization_id, &remote_root.id, true)
        && let Some(local_root) = all
            .iter()
            .find(|c| c.id != remote_root.id && is_local_only_root(c))
    {
        return Some(ReplayWorkItem::ReconcileLocalRoot {
            local_root_id: local_root.id.clone(),
            remote_root_id: remote_root.id.clone(),
            remote_org_id: remote_root.organization_id.clone(),
        });
    }
    if has_local_system {
        return select_system_fold(runtime, all, remote_root);
    }
    None
}

fn select_system_fold(
    runtime: &WasmSyncRuntime,
    all: &[ContainerRecord],
    remote_root: &ContainerRecord,
) -> Option<ReplayWorkItem> {
    all.iter().find_map(|remote_sys| {
        let slot = remote_sys
            .system_slot
            .as_deref()
            .filter(|s| !s.is_empty())?;
        if remote_sys.server_created_at.is_none()
            || remote_sys.metadata_document_id.is_none()
            || remote_sys.parent_id.as_deref() != Some(remote_root.id.as_str())
            || remote_sys.organization_id != remote_root.organization_id
            || runtime.is_refused_target(&remote_sys.organization_id, &remote_sys.id, true)
        {
            return None;
        }
        let local_sys = all.iter().find(|c| {
            tearleads_engine::sync::adopt_decisions::is_foldable_local_system_copy(
                c,
                &remote_sys.id,
                &remote_root.id,
                &remote_root.organization_id,
                slot,
            )
        })?;
        Some(ReplayWorkItem::ReconcileLocalSystemContainer {
            local_container_id: local_sys.id.clone(),
            remote_container_id: remote_sys.id.clone(),
            remote_root_id: remote_root.id.clone(),
            remote_org_id: remote_root.organization_id.clone(),
            system_slot: slot.to_owned(),
        })
    })
}

impl WasmSyncRuntime {
    /// The organization and the root that the last sign-in of `user_id` named.
    fn bound_root(&self, user_id: &str) -> Option<(&str, &str)> {
        self.session_root_binding
            .as_ref()
            .filter(|(uid, _, _)| uid == user_id)
            .map(|(_, organization_id, root_id)| (organization_id.as_str(), root_id.as_str()))
    }

    /// Lets a root that was out of reach, or whose check waits for its time, be
    /// asked for at once when the page switches to its organization.
    pub(crate) fn forget_refusals_on_switch(&mut self, organization_id: &str) {
        let Some(previous) = self.executor.as_ref() else {
            return;
        };
        if previous.author().organization_id != organization_id {
            self.rejected_reconcile_targets
                .retain(|(refused_in, _, _)| refused_in != organization_id);
            let _ = self.clear_adoption_retry_backoff();
        }
    }

    /// A folder refused as the user's own can still be the root of an organization
    /// that somebody else founded, so each rule has refusals of its own.
    fn is_refused_target(&self, organization_id: &str, container_id: &str, own: bool) -> bool {
        self.rejected_reconcile_targets
            .iter()
            .any(|(organization, target, as_own)| {
                organization == organization_id && target == container_id && *as_own == own
            })
    }

    /// Puts off the check of a listed root that got no verdict, such as after a
    /// lost connection or a server fault, and returns `true`. It is repeated by
    /// itself, at most once a minute after the first two. A failure of the lane
    /// would delay the uploads that share it, and they may go to other folders. An
    /// expired session stays a failure, which renews it.
    pub(crate) fn put_off_listed_root(
        &mut self,
        work: &ReplayWorkItem,
        err: &SyncError,
        now_ms: u64,
    ) -> bool {
        let ReplayWorkItem::VerifyOrganizationRoot {
            root_id,
            own,
            backfill,
            ..
        } = work
        else {
            return false;
        };
        if *own && !*backfill {
            return false;
        }
        let without_verdict = match err {
            SyncError::HttpStatus { status, .. } => *status != 401,
            SyncError::Port(_)
            | SyncError::Protocol(_)
            | SyncError::MetadataDocumentMissing { .. } => true,
            _ => err.is_transient_failure(),
        };
        if !without_verdict {
            return false;
        }
        let _ = self.record_adoption_retry_backoff(root_id, now_ms);
        true
    }

    /// Remembers a root that replay refused, so that it is not asked for again
    /// before the next sign-in, and records a served one as an incident.
    pub(crate) fn note_refused_root<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        work: &ReplayWorkItem,
        payload: &Value,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        let text = |key| payload.get(key).and_then(Value::as_str);
        let Some(refused_id) = text("rejectedTargetId").filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let (organization_id, is_served_root) = match work {
            ReplayWorkItem::VerifyOrganizationRoot {
                organization_id, ..
            } => (organization_id, true),
            ReplayWorkItem::ReconcileLocalRoot { remote_org_id, .. } => {
                let bound = self.session_root_binding.as_ref();
                let is_bound = bound.is_some_and(|(_, organization_id, root_id)| {
                    organization_id == remote_org_id && root_id == refused_id
                });
                (remote_org_id, is_bound)
            }
            ReplayWorkItem::ReconcileLocalSystemContainer { remote_org_id, .. } => {
                (remote_org_id, false)
            }
            _ => return Ok(()),
        };
        let own = !matches!(
            work,
            ReplayWorkItem::VerifyOrganizationRoot { own: false, .. }
        );
        // The same folder may well be the root of another organization.
        let entry = (organization_id.to_owned(), refused_id.to_owned(), own);
        if !self.rejected_reconcile_targets.contains(&entry) {
            self.rejected_reconcile_targets.push(entry);
        }
        if !is_served_root {
            return Ok(());
        }
        // Without a code the folder was only out of reach, which proves nothing.
        let Some(code) = text("refusalCode") else {
            return Ok(());
        };
        record_refused_root(
            &mut HostStoragePort::new(host),
            &self.engine.config().api_origin,
            organization_id,
            refused_id,
            Some(code),
            now_iso,
        )
    }
}
