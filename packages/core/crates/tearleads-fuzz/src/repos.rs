#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::StringMap;

use tearleads_client::backup::anchors_terminal::validate_security_incident_identity;
use tearleads_client::backup::table::{BackupRow, BackupSqlValue};
use tearleads_client::repos::containers::TombstoneReason;
use tearleads_client::repos::history::SettledTailOrigin;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::{
    derive_security_incident_id, serialize_canonical_evidence_hashes,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::ContainerSyncLane;

#[test]
fn fuzz_security_incident_id_always_validates_against_backup_anchor_checker() {
    bolero::check!()
        .with_type::<(
            Option<String>,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
            Vec<(String, String)>,
        )>()
        .for_each(|(domain, code, op, kind, obj_id, org_id, raw_ev)| {
            let mut ev_map = StringMap::new();
            for (k, v) in raw_ev.iter().take(8) {
                if !k.is_empty() {
                    ev_map.insert(k.clone(), v.clone());
                }
            }
            let Ok(ev_json) = serialize_canonical_evidence_hashes(&ev_map) else {
                return;
            };
            let id = derive_security_incident_id(
                domain.as_deref(),
                code,
                op,
                kind,
                obj_id.as_deref(),
                org_id.as_deref(),
                &ev_json,
            );
            assert!(id.starts_with("incident_v1_"));
            assert_eq!(id.len(), "incident_v1_".len() + 64);

            let opt_val = |v: &Option<String>| {
                v.as_ref()
                    .map_or(BackupSqlValue::Null, |s| BackupSqlValue::String(s.clone()))
            };
            let mut row = BackupRow::default();
            row.set("id", BackupSqlValue::String(id));
            row.set("trust_domain", opt_val(domain));
            row.set("code", BackupSqlValue::String(code.clone()));
            row.set("operation", BackupSqlValue::String(op.clone()));
            row.set("object_kind", BackupSqlValue::String(kind.clone()));
            row.set("object_id", opt_val(obj_id));
            row.set("organization_id", opt_val(org_id));
            row.set("evidence_hashes", BackupSqlValue::String(ev_json));
            validate_security_incident_identity(&row).unwrap();
        });
}

#[test]
fn fuzz_repository_enum_parsers_and_lane_keys_round_trip() {
    for prov in [
        IdentityPinProvenance::Observed,
        IdentityPinProvenance::Link,
        IdentityPinProvenance::SelfPin,
    ] {
        assert_eq!(IdentityPinProvenance::parse(prov.as_str()), Some(prov));
    }
    assert!(IdentityPinProvenance::Observed < IdentityPinProvenance::Link);
    assert!(IdentityPinProvenance::Link < IdentityPinProvenance::SelfPin);

    for reason in [TombstoneReason::Deleted, TombstoneReason::AccessRevoked] {
        assert_eq!(TombstoneReason::parse(reason.as_str()), Some(reason));
    }
    for lane in [
        LocalIntentLane::ContainerCreate,
        LocalIntentLane::ContainerMove,
        LocalIntentLane::DocumentPlacement,
    ] {
        assert_eq!(LocalIntentLane::parse(lane.as_str()), Some(lane));
    }
    for status in [
        LocalIntentSyncStatus::Pending,
        LocalIntentSyncStatus::Synced,
        LocalIntentSyncStatus::Blocked,
        LocalIntentSyncStatus::Denied,
        LocalIntentSyncStatus::Unavailable,
    ] {
        assert_eq!(LocalIntentSyncStatus::parse(status.as_str()), Some(status));
    }
    for origin in [SettledTailOrigin::Local, SettledTailOrigin::Remote] {
        assert_eq!(SettledTailOrigin::parse(origin.as_str()), Some(origin));
    }

    bolero::check!().with_type::<String>().for_each(|raw| {
        if let Some(p) = IdentityPinProvenance::parse(raw) {
            assert_eq!(p.as_str(), raw);
        }
        if let Some(r) = TombstoneReason::parse(raw) {
            assert_eq!(r.as_str(), raw);
        }
        if let Some(l) = LocalIntentLane::parse(raw) {
            assert_eq!(l.as_str(), raw);
        }
        if let Some(s) = LocalIntentSyncStatus::parse(raw) {
            assert_eq!(s.as_str(), raw);
        }
        if let Some(o) = SettledTailOrigin::parse(raw) {
            assert_eq!(o.as_str(), raw);
        }
        assert_eq!(
            ContainerSyncLane::Parent(Some(raw.clone())).to_key_parts(),
            ("container_parent", format!("parent:{raw}"))
        );
    });
}
