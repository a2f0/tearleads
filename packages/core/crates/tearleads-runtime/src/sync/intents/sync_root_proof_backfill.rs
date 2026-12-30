//! One-time `personal_root_proofs` backfill for upgraded installs that already
//! hold a verified personal root in `verified_session_roots`.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_core::canonical::StringSet;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::local_root_reconcile::is_personal_root;
use tearleads_engine::sync::session_root::{
    PersonalRootProofBackfill, RootAuthority, backfill_personal_root_proof_from_stored_manifests,
    keep_known_organization_root,
};

use super::{ReplayWorkItem, RootVerificationKind, is_remote_root, waits_retry_cooldown};
use crate::host_bridge::format_epoch_ms_iso;
use crate::sync::sync_runtime::WasmSyncRuntime;

pub(crate) fn root_proof_backfill_key(organization_id: &str, root_id: &str) -> String {
    format!("{organization_id}\0{root_id}")
}

impl WasmSyncRuntime {
    pub(crate) fn note_completed_root_check(
        &mut self,
        work: &ReplayWorkItem,
        payload: &serde_json::Value,
    ) {
        if let ReplayWorkItem::VerifyOrganizationRoot {
            organization_id,
            root_id,
            kind,
        } = work
        {
            self.clear_adoption_retry_for(root_id);
            if kind.is_own()
                && payload.get("outcome").and_then(serde_json::Value::as_str)
                    == Some("verified_root")
            {
                let _ = self
                    .attempted_root_proof_backfills
                    .get_mut()
                    .insert(root_proof_backfill_key(organization_id, root_id));
            }
        }
    }
}

/// Backfills `personal_root_proofs` for an already-verified personal root,
/// first locally from stored verified manifests (zero network) and otherwise
/// via one low-priority `VerifyOrganizationRoot` read.
pub(super) fn select_personal_root_proof_backfill<S: StoragePort + ?Sized>(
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
        if known.as_deref() != Some(c.id.as_str())
            || waits_retry_cooldown(runtime, &c.id, now_ms, retry_at_ms)
        {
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
        return Ok(Some(ReplayWorkItem::VerifyOrganizationRoot {
            root_id: c.id.clone(),
            organization_id: c.organization_id.clone(),
            kind: RootVerificationKind::OwnProofBackfill,
        }));
    }
    Ok(None)
}
