#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_client::backup::anchors_terminal::validate_security_incident_identity;
use tearleads_client::backup::table::{BackupRow, BackupSqlValue};
use tearleads_client::repos::containers::TombstoneReason;
use tearleads_client::repos::history::HistoryUpdateOrigin;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::{
    derive_security_incident_id, serialize_canonical_evidence_hashes,
};
use tearleads_client::repos::intents::LocalIntentLane;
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
            let mut ev_map = BTreeMap::new();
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
    for origin in [
        HistoryUpdateOrigin::Local,
        HistoryUpdateOrigin::Remote,
        HistoryUpdateOrigin::Outbox,
    ] {
        assert_eq!(HistoryUpdateOrigin::parse(origin.as_str()), Some(origin));
    }

    bolero::check!().with_type::<String>().for_each(|id| {
        let _ = IdentityPinProvenance::parse(id);
        let _ = TombstoneReason::parse(id);
        let _ = LocalIntentLane::parse(id);
        let _ = HistoryUpdateOrigin::parse(id);
        assert_eq!(
            ContainerSyncLane::Parent(None).to_key_parts(),
            ("container_parent", "root".to_owned())
        );
        assert_eq!(
            ContainerSyncLane::Parent(Some(id.clone())).to_key_parts(),
            ("container_parent", format!("parent:{id}"))
        );
        assert_eq!(
            ContainerSyncLane::Documents(id.clone()).to_key_parts(),
            ("container_documents", id.clone())
        );
        assert_eq!(
            ContainerSyncLane::Restoration(id.clone()).to_key_parts(),
            ("container_restoration", id.clone())
        );
    });
}
