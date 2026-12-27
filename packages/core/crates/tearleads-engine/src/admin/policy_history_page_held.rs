//! Group versions that a page of an organization's history compares, and those of
//! them that this device already holds.

use std::collections::BTreeMap;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_client::repos::principal_history::{
    OrganizationPolicyDirectoryRow, read_organization_policy_directories_range,
    write_organization_policy_directories,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, collect_btree_map};
use tearleads_core::keying::principal::principal_state_payload_ciphertext_hash;

use super::policy_history::{
    VerifiedPrincipalHistorySummary, authority_states_of, principal_history_scope_id,
};
use super::policy_history_bundle::{
    extract_projection_member_user_ids, try_load_cached_principal_history,
};
use super::policy_history_catch_up::contains_head;
use super::policy_history_directory::directory_in;
use super::policy_history_org::{
    OrganizationDirectoryPayloadEvidence, OrganizationGroupHeadDiff,
    VerifiedOrganizationDirectoryPayload,
};
use super::policy_history_page::{EntriesByHash, PageDirectories, PageWindow};
use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_history_resume::{
    ResumeHistoryOutcome, ResumeHistoryRequest, try_resume_verified_history,
};
use super::policy_history_walk::parse_head_from_state;
use super::policy_types::PrincipalHeadRef;
use crate::sync::{SyncError, hex_lower};

/// Heads whose states the page compares, by group.
pub(super) fn needed_group_heads(
    directories: &PageDirectories,
) -> StringMap<Vec<PrincipalHeadRef>> {
    let mut needed: StringMap<Vec<PrincipalHeadRef>> = StringMap::new();
    let updated = |diff: &OrganizationGroupHeadDiff| {
        diff.updated
            .iter()
            .flat_map(|(previous, head)| [previous.clone(), head.clone()])
            .collect::<Vec<_>>()
    };
    for diff in &directories.changes {
        for head in diff.added.iter().cloned().chain(updated(diff)) {
            if let Some(heads) = needed.get_or_insert_default(&head.principal_id)
                && !heads.contains(&head)
            {
                heads.push(head);
            }
        }
    }
    needed
}

/// The newest verified history of a group that this device holds whole.
pub(super) fn held_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    group_id: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    match get_current_principal_policy_bundle(storage, "group", group_id)? {
        Some(held) => {
            try_load_cached_principal_history(storage, "group", group_id, &held.state_hash)
        }
        None => Ok(None),
    }
}

/// Entries of `heads` from the verified-history index, if this device holds
/// them all. A history read through a grant leaves only its index, which may be
/// partial or damaged: whatever it cannot prove is read again.
pub(super) fn held_index_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    heads: &[PrincipalHeadRef],
) -> Option<EntriesByHash> {
    let mut found = BTreeMap::new();
    for head in heads {
        let Ok(entry) = load_verified_principal_history_entry(storage, head, None, None) else {
            return None;
        };
        let _ = found.insert(head.state_hash.clone(), entry);
    }
    Some(found)
}

/// Entries of `heads` in `summary`, or `None` if it lacks one.
pub(super) fn entries_of(
    summary: VerifiedPrincipalHistorySummary,
    heads: &[PrincipalHeadRef],
) -> Option<EntriesByHash> {
    let mut entries: EntriesByHash =
        collect_btree_map(summary.entries.into_iter().filter_map(|entry| {
            let hash = entry.pointer("/state/stateHash")?.as_str()?.to_owned();
            Some((hash, entry))
        }));
    let mut found = BTreeMap::new();
    for head in heads {
        let (hash, entry) = entries.remove_entry(&head.state_hash)?;
        let _ = found.insert(hash, entry);
    }
    Some(found)
}

/// Persists bound, verified organization directory payloads into the local
/// `organization_policy_directories` cache inside a best-effort savepoint.
pub(super) fn persist_verified_organization_directories<S: StoragePort + ?Sized>(
    storage: &mut S,
    verified: &[VerifiedOrganizationDirectoryPayload],
) {
    let rows: Vec<OrganizationPolicyDirectoryRow> = verified
        .iter()
        .filter_map(|item| {
            let version = i64::try_from(item.reference.version).ok()?;
            Some(OrganizationPolicyDirectoryRow {
                organization_id: item.reference.principal_id.clone(),
                version,
                state_hash: item.reference.state_hash.clone(),
                payload_ciphertext_hash: item.ciphertext_hash.clone(),
                ciphertext: item.ciphertext.clone(),
            })
        })
        .collect();
    let _ = write_organization_policy_directories(storage, &rows);
}

fn cached_evidence_for_window<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    window: &PageWindow,
) -> Result<Option<Vec<OrganizationDirectoryPayloadEvidence>>, SyncError> {
    let (min_ver, max_ver) = window.directory_version_range();
    let (Ok(min_i64), Ok(max_i64)) = (i64::try_from(min_ver), i64::try_from(max_ver)) else {
        return Ok(None);
    };
    let rows = match read_organization_policy_directories_range(
        storage,
        organization_id,
        min_i64,
        max_i64,
    ) {
        Ok(rows) => rows,
        Err(tearleads_client::repos::RepoError::CorruptRow(_)) => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let mut by_key: BTreeMap<(u64, String), OrganizationPolicyDirectoryRow> = BTreeMap::new();
    for row in rows {
        if let Ok(ver) = u64::try_from(row.version) {
            let _ = by_key.insert((ver, row.state_hash.clone()), row);
        }
    }
    let mut evidence = Vec::new();
    for entry in window.signed_entries() {
        let Some(state) = entry.get("state") else {
            return Ok(None);
        };
        let Ok(reference) = parse_head_from_state(state) else {
            return Ok(None);
        };
        let Some(row) = by_key.get(&(reference.version, reference.state_hash.clone())) else {
            return Ok(None);
        };
        let digest = principal_state_payload_ciphertext_hash(&row.ciphertext);
        let ciphertext_hash = hex_lower(&digest);
        let Ok(descriptor) = directory_in(&row.ciphertext, organization_id) else {
            return Ok(None);
        };
        evidence.push(OrganizationDirectoryPayloadEvidence {
            reference,
            ciphertext: row.ciphertext.clone(),
            ciphertext_hash,
            descriptor,
        });
    }
    Ok(Some(evidence))
}

fn load_warm_org_summary<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    expected_org_state_hash: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    if let Some(summary) = try_load_cached_principal_history(
        storage,
        "organization",
        organization_id,
        expected_org_state_hash,
    )? {
        return Ok(Some(summary));
    }
    let req = ResumeHistoryRequest {
        organization_id,
        principal_type: "organization",
        principal_id: organization_id,
        checkpoint: &PrincipalPolicyPin::OwnerOnly,
        external_authority: None,
        check_external_authority: false,
        expected_references: &[],
    };
    let ResumeHistoryOutcome::Valid(resumed) = try_resume_verified_history(storage, &req)? else {
        return Ok(None);
    };
    if resumed.head.state_hash != expected_org_state_hash {
        return Ok(None);
    }
    let entries: Vec<serde_json::Value> = resumed
        .leaf_entries
        .into_iter()
        .map(|(_, entry)| entry)
        .collect();
    let Some(authority_states) = authority_states_of(&entries) else {
        return Ok(None);
    };
    let last_entry = entries.last();
    let member_user_ids = last_entry
        .and_then(|e| e.get("projection"))
        .map(extract_projection_member_user_ids)
        .unwrap_or_default();
    let encapsulation_public_key = last_entry
        .and_then(|e| e.pointer("/state/encapsulationPublicKey"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let tree_size = resumed.head.version;
    Ok(Some(VerifiedPrincipalHistorySummary {
        scope_id: principal_history_scope_id("organization", organization_id),
        head: resumed.head,
        encapsulation_public_key,
        member_user_ids,
        current_bundle: None,
        entries,
        authority_states,
        index_root_hash: String::new(),
        tree_size,
        pages_fetched: 0,
    }))
}

/// Returns `Ok(true)` iff local SQLite already holds the verified organization
/// history at `expected_org_state_hash`, every cryptographically bound
/// directory payload in the latest display window (up to 32 versions plus
/// predecessor), and every group head cited by that window. Performs zero HTTP.
///
/// # Errors
/// Returns [`SyncError::Repo`] on unexpected storage failure.
pub fn is_org_policy_window_warm<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    expected_org_state_hash: &str,
) -> Result<bool, SyncError> {
    let Some(summary) = load_warm_org_summary(storage, organization_id, expected_org_state_hash)?
    else {
        return Ok(false);
    };
    let Ok(window) = PageWindow::new(&summary, None) else {
        return Ok(false);
    };
    let Some(evidence) = cached_evidence_for_window(storage, organization_id, &window)? else {
        return Ok(false);
    };
    let Ok((directories, _)) = window.bind_directory_payloads(&evidence) else {
        return Ok(false);
    };
    let admins = &directories.admins;
    let held_admins = held_history(storage, &admins.principal_id)?;
    let admins_warm = held_admins
        .as_ref()
        .is_some_and(|held| contains_head(held, &admins.state_hash))
        || held_index_entries(storage, std::slice::from_ref(admins)).is_some();
    if !admins_warm {
        return Ok(false);
    }
    for (group_id, needed) in needed_group_heads(&directories) {
        let has_bundle = if group_id == admins.principal_id {
            held_admins
                .as_ref()
                .and_then(|held| entries_of(held.clone(), &needed))
                .is_some()
        } else {
            held_history(storage, &group_id)?
                .and_then(|held| entries_of(held, &needed))
                .is_some()
        };
        if !has_bundle && held_index_entries(storage, &needed).is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use tearleads_client::ports::{RngPort, SqlQuery, SqlValue};
    use tearleads_client::schema::ensure_all_client_tables;
    use tearleads_core::hash::sha256_bytes;
    use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
    use tearleads_sqlite::NativeSqliteConnection;

    use super::*;
    use crate::auth::register_policies::{
        RegistrationAuthorContext, build_founding_principal_policies,
        persist_founding_principal_policies,
    };

    struct FixedRng(u8);
    impl RngPort for FixedRng {
        fn fill_bytes(&mut self, buf: &mut [u8]) -> Result<(), tearleads_client::ports::PortError> {
            for b in buf {
                self.0 = self.0.wrapping_add(13);
                *b = self.0;
            }
            Ok(())
        }
    }

    fn seed_founding_org() -> (NativeSqliteConnection, String, String, String) {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_all_client_tables(&mut db, 1_765_000_000_000).unwrap();
        let mut rng = FixedRng(7);
        let mut sign_seed = [0_u8; 32];
        let mut rec_seed = [0_u8; 64];
        rng.fill_bytes(&mut sign_seed).unwrap();
        rng.fill_bytes(&mut rec_seed).unwrap();
        let (signing_public, signing_secret) = ml_dsa87_keygen(&sign_seed).unwrap();
        let (recovery_public, _) = ml_kem1024_keygen(&rec_seed).unwrap();
        let sign_fp = hex_lower(&sha256_bytes(&signing_public));
        let signer_device_id = format!("signing-key:{sign_fp}");
        let org_id = "11111111-1111-4111-8111-111111111111".to_owned();
        let user_id = "22222222-2222-4222-8222-222222222222".to_owned();
        let dev_hash = "d".repeat(64);
        let epoch1 = [3_u8; 32];
        let ctx = RegistrationAuthorContext {
            api_origin: "https://api.tearleads.test",
            user_id: &user_id,
            organization_id: &org_id,
            root_signing_public_key: &signing_public,
            root_recovery_public_key: &recovery_public,
            signer_signing_public_key: &signing_public,
            signer_signing_secret_key: &signing_secret,
            signer_key_fingerprint: &sign_fp,
            signer_device_id: &signer_device_id,
            user_device_state_hash: &dev_hash,
            user_key_epoch: 1,
            user_epoch_secret: &epoch1,
            signed_at: "2026-04-01T00:00:00.000Z",
        };
        let (admin, member, org) = build_founding_principal_policies(
            &mut rng,
            &ctx,
            "33333333-3333-4333-8333-333333333333",
            "44444444-4444-4444-8444-444444444444",
        )
        .unwrap();
        persist_founding_principal_policies(
            &mut db,
            &org_id,
            &[&admin, &member, &org],
            "2026-04-01T00:00:00.000Z",
        )
        .unwrap();
        (db, org_id, org.state_hash, admin.principal_id)
    }

    #[test]
    fn warmth_check_accepts_warm_and_projection_only_and_rejects_missing_or_tampered_directory() {
        let (mut db, org_id, org_hash, admin_id) = seed_founding_org();
        assert!(is_org_policy_window_warm(&mut db, &org_id, &org_hash).unwrap());

        // Non-admin / projection-warmed device: deleting principal_policy_bundles
        // still passes warmth when principal_history_* index and directories are intact.
        let _ = db
            .exec(&SqlQuery {
                sql: "DELETE FROM principal_policy_bundles WHERE principal_id IN (?1, ?2)"
                    .to_owned(),
                bindings: vec![SqlValue::Text(org_id.clone()), SqlValue::Text(admin_id)],
            })
            .unwrap();
        assert!(is_org_policy_window_warm(&mut db, &org_id, &org_hash).unwrap());

        // Tampering the cached directory ciphertext must fail binding even if
        // payload_ciphertext_hash column is untouched.
        let _ = db
            .exec(&SqlQuery {
                sql: "UPDATE organization_policy_directories SET ciphertext = 'e30=' WHERE organization_id = ?1".to_owned(),
                bindings: vec![SqlValue::Text(org_id.clone())],
            })
            .unwrap();
        assert!(!is_org_policy_window_warm(&mut db, &org_id, &org_hash).unwrap());

        // Deleting cached directory rows must also return false.
        let _ = db
            .exec(&SqlQuery {
                sql: "DELETE FROM organization_policy_directories WHERE organization_id = ?1"
                    .to_owned(),
                bindings: vec![SqlValue::Text(org_id.clone())],
            })
            .unwrap();
        assert!(!is_org_policy_window_warm(&mut db, &org_id, &org_hash).unwrap());
    }
}
